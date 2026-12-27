@preconcurrency import AVFoundation
import Foundation

public enum VoiceAudioEngineError: Error, Sendable, Equatable {
    case invalidInputFormat
    case converterCreationFailed
}

/// Injectable full-duplex audio interface for 16kHz PCM16 mic capture and 24kHz PCM16 barge-in playback.
public protocol VoiceAudioControlling: AnyObject, Sendable {
    var isEchoSuppressionActive: Bool { get }
    var isHardwareEchoCancellationActive: Bool { get }
    func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws
    func stopCapture()
    func enqueuePlaybackPCM24(_ pcm24Data: Data)
    func enqueuePlaybackPCM24(_ pcm24Data: Data, onPlayed: (@Sendable () -> Void)?)
    func noteExternalPlaybackActive(durationSeconds: TimeInterval)
    func flushPlaybackImmediately()
    func shutdown()
}

public extension VoiceAudioControlling {
    var isEchoSuppressionActive: Bool { false }
    var isHardwareEchoCancellationActive: Bool { false }
    func enqueuePlaybackPCM24(_ pcm24Data: Data, onPlayed: (@Sendable () -> Void)?) {
        enqueuePlaybackPCM24(pcm24Data)
    }
    func noteExternalPlaybackActive(durationSeconds: TimeInterval) {}
}

/// Production `AVAudioEngine` pipeline:
/// - Captures hardware microphone input, resamples to `16kHz` 16-bit little-endian mono PCM chunks
///   (`1600` samples = `3200` bytes = `100ms`), computes `SpeechEnvelopeFFT`, and emits `(pcmData, level)`.
/// - Plays `24kHz` 16-bit little-endian mono PCM (`Gemini 4 Live` output) via `AVAudioPlayerNode` attached
///   to `mainMixerNode`, supporting instant thread-safe queue flush on `voice.interrupted` or `Escape`.
public final class VoiceAudioEngine: VoiceAudioControlling, @unchecked Sendable {
    public static let captureSampleRate: Double = 16_000.0
    public static let captureChunkSamples: Int = 1_600 // 100ms @ 16kHz (3200 bytes)
    public static let playbackSampleRate: Double = 24_000.0
    /// Acoustic room-reverb + CoreAudio HAL output/input tap tail after the final TTS buffer plays out.
    public static let echoSuppressionTailSeconds: TimeInterval = 0.36
    /// Near-end speech envelope threshold on the hardware-AEC microphone stream for instant local barge-in.
    public static let localBargeInLevelThreshold: Float = 0.38
    public static let localBargeInRequiredChunks: Int = 2

    private static let playbackQueueKey = DispatchSpecificKey<Void>()

    private final class CaptureConverterInputState: @unchecked Sendable {
        var didProvideBuffer = false
        let buffer: AVAudioPCMBuffer

        init(buffer: AVAudioPCMBuffer) {
            self.buffer = buffer
        }
    }

    private let captureLock = NSLock()
    private let playbackGenerationLock = NSLock()
    private let playbackQueue = DispatchQueue(
        label: "dev.skypilot.mac.voice.playback",
        qos: .userInteractive
    )

    // Unified AVAudioEngine so Apple's VoiceProcessingIO hardware AEC cancels playerNode TTS output from inputNode in real time.
    private let audioEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let playbackFormat: AVAudioFormat
    private var playerNodeAttached = false
    private var captureTapInstalled = false
    private var hardwareEchoCancellationActive = false
    private var envelopeFFT = SpeechEnvelopeFFT()
    private var pendingCaptureSamples: [Int16] = []
    private var wasSuppressingCaptureForEcho = false
    private var bargeInConsecutiveSpeechChunks: Int = 0
    private var pendingPlaybackCarryByte: UInt8?
    private var playbackGeneration: UInt64 = 0
    private var pendingPlaybackEnqueues: Int = 0
    private var activePlaybackBuffers: Int = 0
    private var scheduledPlaybackEndUptime: TimeInterval = -.infinity
    private var echoTailDeadlineUptime: TimeInterval = -.infinity
    private var externalEchoTailDeadlineUptime: TimeInterval = -.infinity

    public init() {
        self.playbackFormat = AVAudioFormat(
            standardFormatWithSampleRate: Self.playbackSampleRate,
            channels: 1
        )!
        self.playbackQueue.setSpecific(key: Self.playbackQueueKey, value: ())
    }

    deinit {
        shutdown()
    }

    private func runOnPlaybackQueueSync<T>(_ body: () throws -> T) rethrows -> T {
        if DispatchQueue.getSpecific(key: Self.playbackQueueKey) != nil {
            return try body()
        }
        return try playbackQueue.sync(execute: body)
    }

    public var isHardwareEchoCancellationActive: Bool {
        captureLock.lock()
        defer { captureLock.unlock() }
        return hardwareEchoCancellationActive
    }

    // MARK: - 16kHz PCM16 Capture

    public func startCapture(
        onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void
    ) throws {
        stopCapture()

        try runOnPlaybackQueueSync {
            let inputNode = audioEngine.inputNode
            let wasRunning = audioEngine.isRunning
            let wasPlaying = playerNodeAttached && playerNode.isPlaying

            attachPlayerNodeIfNeededOnQueue()

            var aecEnabled = inputNode.isVoiceProcessingEnabled
            if !aecEnabled {
                if wasRunning {
                    audioEngine.stop()
                }
                do {
                    try inputNode.setVoiceProcessingEnabled(true)
                    if #available(macOS 14.0, *) {
                        inputNode.voiceProcessingOtherAudioDuckingConfiguration = .init(
                            enableAdvancedDucking: false,
                            duckingLevel: .min
                        )
                    }
                    aecEnabled = inputNode.isVoiceProcessingEnabled
                } catch {
                    aecEnabled = false
                }
                audioEngine.connect(
                    playerNode,
                    to: audioEngine.mainMixerNode,
                    format: playbackFormat
                )
            }

            let hwFormat = inputNode.outputFormat(forBus: 0)
            guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
                throw VoiceAudioEngineError.invalidInputFormat
            }

            guard let monoInputFormat = AVAudioFormat(
                standardFormatWithSampleRate: hwFormat.sampleRate,
                channels: 1
            ),
            let targetFormat = AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: Self.captureSampleRate,
                channels: 1,
                interleaved: true
            ),
            let converter = AVAudioConverter(from: monoInputFormat, to: targetFormat)
            else {
                throw VoiceAudioEngineError.converterCreationFailed
            }

            captureLock.lock()
            envelopeFFT.reset()
            pendingCaptureSamples.removeAll(keepingCapacity: true)
            pendingCaptureSamples.reserveCapacity(Self.captureChunkSamples * 2)
            wasSuppressingCaptureForEcho = false
            bargeInConsecutiveSpeechChunks = 0
            hardwareEchoCancellationActive = aecEnabled
            captureTapInstalled = true
            captureLock.unlock()

            let tapBufferSize: AVAudioFrameCount = 2_048
            inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: nil) { [weak self] buffer, _ in
                self?.processCapturedHardwareBuffer(
                    buffer,
                    monoInputFormat: monoInputFormat,
                    converter: converter,
                    targetFormat: targetFormat,
                    onPCM16Chunk: onPCM16Chunk
                )
            }

            do {
                if !audioEngine.isRunning {
                    audioEngine.prepare()
                    try audioEngine.start()
                }
                if wasPlaying && !playerNode.isPlaying {
                    playerNode.play()
                }
            } catch {
                inputNode.removeTap(onBus: 0)
                captureLock.lock()
                captureTapInstalled = false
                hardwareEchoCancellationActive = false
                captureLock.unlock()
                throw error
            }
        }
    }

    public func stopCapture() {
        var hadTap = false
        captureLock.lock()
        hadTap = captureTapInstalled
        captureTapInstalled = false
        hardwareEchoCancellationActive = false
        pendingCaptureSamples.removeAll(keepingCapacity: false)
        envelopeFFT.reset()
        wasSuppressingCaptureForEcho = false
        bargeInConsecutiveSpeechChunks = 0
        captureLock.unlock()

        guard hadTap else { return }

        runOnPlaybackQueueSync {
            audioEngine.inputNode.removeTap(onBus: 0)
            let playbackBusy: Bool = {
                playbackGenerationLock.lock()
                defer { playbackGenerationLock.unlock() }
                return activePlaybackBuffers > 0 || pendingPlaybackEnqueues > 0
            }()
            if !playbackBusy && !(playerNodeAttached && playerNode.isPlaying) && audioEngine.isRunning {
                audioEngine.stop()
            }
        }
    }

    // MARK: - 24kHz PCM16 Playback & Instant Barge-In Flush

    /// Pure conversion helper: decodes `24kHz` 16-bit little-endian mono PCM `Data` into a `24kHz`
    /// `Float32` mono `AVAudioPCMBuffer` suitable for `AVAudioPlayerNode`.
    public static func decodePCM24Int16ToFloatBuffer(
        _ pcm24Data: Data,
        format: AVAudioFormat? = nil
    ) -> AVAudioPCMBuffer? {
        let sampleCount = pcm24Data.count / 2
        guard sampleCount > 0 else {
            return nil
        }

        guard let resolvedFormat = format ?? AVAudioFormat(
            standardFormatWithSampleRate: playbackSampleRate,
            channels: 1
        ),
        let pcmBuffer = AVAudioPCMBuffer(
            pcmFormat: resolvedFormat,
            frameCapacity: AVAudioFrameCount(sampleCount)
        ),
        let floatChannel = pcmBuffer.floatChannelData?[0]
        else {
            return nil
        }

        pcmBuffer.frameLength = AVAudioFrameCount(sampleCount)
        let invScale: Float = 1.0 / 32_768.0

        pcm24Data.withUnsafeBytes { rawBuffer in
            guard let bytes = rawBuffer.bindMemory(to: UInt8.self).baseAddress else {
                return
            }
            for i in 0..<sampleCount {
                let low = UInt16(bytes[i * 2])
                let high = UInt16(bytes[i * 2 + 1]) << 8
                let sample = Int16(bitPattern: low | high)
                floatChannel[i] = max(-1.0, min(1.0, Float(sample) * invScale))
            }
        }

        return pcmBuffer
    }

    /// Reassembles even-byte 16-bit PCM frames across arbitrarily split network chunks by carrying
    /// any trailing odd byte into the next invocation.
    public static func consumeEvenPCMBytes(
        incoming: Data,
        carryByte: inout UInt8?
    ) -> Data {
        if incoming.isEmpty {
            return Data()
        }

        var combined: Data
        if let carry = carryByte {
            combined = Data(capacity: 1 + incoming.count)
            combined.append(carry)
            combined.append(incoming)
            carryByte = nil
        } else {
            combined = incoming
        }

        if combined.count < 2 {
            carryByte = combined.first
            return Data()
        }

        if !combined.count.isMultiple(of: 2) {
            carryByte = combined.last
            return combined.subdata(in: 0..<(combined.count - 1))
        }

        return combined
    }

    public var isEchoSuppressionActive: Bool {
        isEchoSuppressionActive(nowUptime: ProcessInfo.processInfo.systemUptime)
    }

    public func isEchoSuppressionActive(
        nowUptime: TimeInterval
    ) -> Bool {
        playbackGenerationLock.lock()
        defer { playbackGenerationLock.unlock() }
        if nowUptime < externalEchoTailDeadlineUptime {
            return true
        }
        if (activePlaybackBuffers > 0 || pendingPlaybackEnqueues > 0) &&
            nowUptime < scheduledPlaybackEndUptime + Self.echoSuppressionTailSeconds + 0.5
        {
            return true
        }
        return nowUptime < echoTailDeadlineUptime
    }

    public func noteExternalPlaybackActive(durationSeconds: TimeInterval) {
        noteExternalPlaybackActive(
            durationSeconds: durationSeconds,
            nowUptime: ProcessInfo.processInfo.systemUptime
        )
    }

    public func noteExternalPlaybackActive(
        durationSeconds: TimeInterval,
        nowUptime: TimeInterval
    ) {
        guard durationSeconds.isFinite, durationSeconds >= 0 else { return }
        playbackGenerationLock.lock()
        defer { playbackGenerationLock.unlock() }
        let externalDeadline = nowUptime + durationSeconds + Self.echoSuppressionTailSeconds
        externalEchoTailDeadlineUptime = max(externalEchoTailDeadlineUptime, externalDeadline)
    }

    public func enqueuePlaybackPCM24(_ pcm24Data: Data) {
        enqueuePlaybackPCM24(pcm24Data, onPlayed: nil)
    }

    public func enqueuePlaybackPCM24(_ pcm24Data: Data, onPlayed: (@Sendable () -> Void)?) {
        guard !pcm24Data.isEmpty else { return }

        let expectedGeneration: UInt64 = {
            playbackGenerationLock.lock()
            defer { playbackGenerationLock.unlock() }
            let now = ProcessInfo.processInfo.systemUptime
            let estimatedSeconds = Double(pcm24Data.count / 2) / Self.playbackSampleRate
            scheduledPlaybackEndUptime = max(now, scheduledPlaybackEndUptime) + estimatedSeconds
            echoTailDeadlineUptime = max(
                echoTailDeadlineUptime,
                scheduledPlaybackEndUptime + Self.echoSuppressionTailSeconds
            )
            pendingPlaybackEnqueues += 1
            return playbackGeneration
        }()

        playbackQueue.async { [weak self] in
            guard let self else { return }
            var didAccountForPendingEnqueue = false
            defer {
                if !didAccountForPendingEnqueue {
                    self.playbackGenerationLock.lock()
                    if self.playbackGeneration == expectedGeneration {
                        self.pendingPlaybackEnqueues = max(0, self.pendingPlaybackEnqueues - 1)
                    }
                    self.playbackGenerationLock.unlock()
                }
            }

            let currentGen: UInt64 = {
                self.playbackGenerationLock.lock()
                defer { self.playbackGenerationLock.unlock() }
                return self.playbackGeneration
            }()
            guard currentGen == expectedGeneration else { return }

            let evenPCMData = Self.consumeEvenPCMBytes(
                incoming: pcm24Data,
                carryByte: &self.pendingPlaybackCarryByte
            )
            guard let buffer = Self.decodePCM24Int16ToFloatBuffer(
                evenPCMData,
                format: self.playbackFormat
            ) else {
                return
            }

            do {
                try self.ensurePlaybackEngineRunningOnQueue()
            } catch {
                return
            }

            let shouldSchedule: Bool = {
                self.playbackGenerationLock.lock()
                defer { self.playbackGenerationLock.unlock() }
                didAccountForPendingEnqueue = true
                guard self.playbackGeneration == expectedGeneration else {
                    return false
                }
                self.pendingPlaybackEnqueues = max(0, self.pendingPlaybackEnqueues - 1)
                self.activePlaybackBuffers += 1
                return true
            }()
            guard shouldSchedule else { return }

            self.playerNode.scheduleBuffer(
                buffer,
                completionCallbackType: .dataPlayedBack
            ) { [weak self] completionType in
                guard let self else { return }
                self.playbackGenerationLock.lock()
                guard self.playbackGeneration == expectedGeneration else {
                    self.playbackGenerationLock.unlock()
                    return
                }
                self.activePlaybackBuffers = max(0, self.activePlaybackBuffers - 1)
                if self.activePlaybackBuffers == 0 && self.pendingPlaybackEnqueues == 0 {
                    let now = ProcessInfo.processInfo.systemUptime
                    self.scheduledPlaybackEndUptime = -.infinity
                    self.echoTailDeadlineUptime = now + Self.echoSuppressionTailSeconds
                }
                self.playbackGenerationLock.unlock()
                if completionType == .dataPlayedBack { onPlayed?() }
            }
            if !self.playerNode.isPlaying {
                self.playerNode.play()
            }
        }
    }

    public func flushPlaybackImmediately() {
        playbackGenerationLock.lock()
        playbackGeneration &+= 1
        pendingPlaybackEnqueues = 0
        activePlaybackBuffers = 0
        scheduledPlaybackEndUptime = -.infinity
        echoTailDeadlineUptime = ProcessInfo.processInfo.systemUptime + 0.08
        playbackGenerationLock.unlock()

        playbackQueue.async { [weak self] in
            guard let self else { return }
            self.pendingPlaybackCarryByte = nil
            guard self.playerNodeAttached, self.audioEngine.isRunning else {
                return
            }
            self.playerNode.stop()
            self.playerNode.reset()
        }
    }

    public func shutdown() {
        stopCapture()

        playbackGenerationLock.lock()
        playbackGeneration &+= 1
        pendingPlaybackEnqueues = 0
        activePlaybackBuffers = 0
        scheduledPlaybackEndUptime = -.infinity
        echoTailDeadlineUptime = -.infinity
        externalEchoTailDeadlineUptime = -.infinity
        playbackGenerationLock.unlock()

        let engine = audioEngine
        let node = playerNode
        playbackQueue.async { [weak self] in
            self?.pendingPlaybackCarryByte = nil
            if engine.isRunning {
                node.stop()
                node.reset()
                engine.stop()
            }
        }
    }

    // MARK: - Private Helpers

    private func attachPlayerNodeIfNeededOnQueue() {
        if !playerNodeAttached {
            audioEngine.attach(playerNode)
            audioEngine.connect(
                playerNode,
                to: audioEngine.mainMixerNode,
                format: playbackFormat
            )
            playerNodeAttached = true
        }
    }

    private func ensurePlaybackEngineRunningOnQueue() throws {
        attachPlayerNodeIfNeededOnQueue()
        if !audioEngine.isRunning {
            audioEngine.prepare()
            try audioEngine.start()
        }
    }

    /// Extracts channel 0 (the hardware-AEC voice channel on multi-channel `VoiceProcessingIO` units)
    /// into a 1-channel Float32 `AVAudioPCMBuffer` matching `monoFormat`.
    public static func extractMonoFloatBuffer(
        _ inputBuffer: AVAudioPCMBuffer,
        monoFormat: AVAudioFormat
    ) -> AVAudioPCMBuffer? {
        let inFrames = inputBuffer.frameLength
        guard inFrames > 0 else { return nil }
        let fmt = inputBuffer.format
        if fmt.channelCount == 1,
           fmt.commonFormat == .pcmFormatFloat32,
           !fmt.isInterleaved,
           abs(fmt.sampleRate - monoFormat.sampleRate) < 1.0
        {
            return inputBuffer
        }

        guard let monoBuffer = AVAudioPCMBuffer(
            pcmFormat: monoFormat,
            frameCapacity: inFrames
        ),
        let dst = monoBuffer.floatChannelData?[0]
        else {
            return nil
        }
        monoBuffer.frameLength = inFrames
        let frameCount = Int(inFrames)
        let channels = max(1, Int(fmt.channelCount))

        if fmt.commonFormat == .pcmFormatFloat32, let floatChannels = inputBuffer.floatChannelData {
            let src = floatChannels[0]
            if fmt.isInterleaved && channels > 1 {
                for i in 0..<frameCount {
                    dst[i] = src[i * channels]
                }
            } else {
                dst.update(from: src, count: frameCount)
            }
            return monoBuffer
        }

        if fmt.commonFormat == .pcmFormatInt16, let int16Channels = inputBuffer.int16ChannelData {
            let src = int16Channels[0]
            let invScale: Float = 1.0 / 32_768.0
            let stride = fmt.isInterleaved ? channels : 1
            for i in 0..<frameCount {
                dst[i] = Float(src[i * stride]) * invScale
            }
            return monoBuffer
        }

        return nil
    }

    /// Converts an arbitrary hardware `AVAudioPCMBuffer` (e.g., 44.1kHz/48kHz mono or stereo Float32)
    /// into 16kHz mono `Int16` samples using the supplied `AVAudioConverter`.
    public static func convertHardwareBufferToPCM16Samples(
        _ inputBuffer: AVAudioPCMBuffer,
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat
    ) -> [Int16] {
        let inFrames = inputBuffer.frameLength
        guard inFrames > 0 else { return [] }

        let ratio = Self.captureSampleRate / max(1.0, inputBuffer.format.sampleRate)
        let estimatedOutFrames = AVAudioFrameCount(ceil(Double(inFrames) * ratio) + 32)
        guard let convertedBuffer = AVAudioPCMBuffer(
            pcmFormat: targetFormat,
            frameCapacity: max(64, estimatedOutFrames)
        ) else {
            return []
        }

        let inputState = CaptureConverterInputState(buffer: inputBuffer)
        var conversionError: NSError?
        let status = converter.convert(to: convertedBuffer, error: &conversionError) { _, outStatus in
            if inputState.didProvideBuffer {
                outStatus.pointee = .noDataNow
                return nil
            }
            inputState.didProvideBuffer = true
            outStatus.pointee = .haveData
            return inputState.buffer
        }

        guard conversionError == nil,
              status == .haveData || status == .inputRanDry,
              convertedBuffer.frameLength > 0,
              let int16Ptr = convertedBuffer.int16ChannelData?[0]
        else {
            return []
        }

        let count = Int(convertedBuffer.frameLength)
        return Array(UnsafeBufferPointer(start: int16Ptr, count: count))
    }

    private func processCapturedHardwareBuffer(
        _ inputBuffer: AVAudioPCMBuffer,
        monoInputFormat: AVAudioFormat,
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat,
        onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void
    ) {
        let suppressingEcho = isEchoSuppressionActive
        let hasHardwareAEC = isHardwareEchoCancellationActive

        if suppressingEcho && !hasHardwareAEC {
            var shouldEmitZeroLevel = false
            captureLock.lock()
            if captureTapInstalled {
                pendingCaptureSamples.removeAll(keepingCapacity: true)
                envelopeFFT.reset()
                bargeInConsecutiveSpeechChunks = 0
                if !wasSuppressingCaptureForEcho {
                    wasSuppressingCaptureForEcho = true
                    shouldEmitZeroLevel = true
                }
            }
            captureLock.unlock()
            if shouldEmitZeroLevel {
                onPCM16Chunk(Data(), 0.0)
            }
            return
        }

        guard let monoBuffer = Self.extractMonoFloatBuffer(
            inputBuffer,
            monoFormat: monoInputFormat
        ) else {
            return
        }

        let newSamples = Self.convertHardwareBufferToPCM16Samples(
            monoBuffer,
            converter: converter,
            targetFormat: targetFormat
        )
        guard !newSamples.isEmpty else { return }

        var emittedChunks: [(Data, Float)] = []
        var shouldFlushForLocalBargeIn = false

        captureLock.lock()
        guard captureTapInstalled else {
            captureLock.unlock()
            return
        }
        wasSuppressingCaptureForEcho = false
        if !suppressingEcho {
            bargeInConsecutiveSpeechChunks = 0
        }
        pendingCaptureSamples.append(contentsOf: newSamples)

        while pendingCaptureSamples.count >= Self.captureChunkSamples {
            let chunkSlice = Array(pendingCaptureSamples.prefix(Self.captureChunkSamples))
            pendingCaptureSamples.removeFirst(Self.captureChunkSamples)

            let level = envelopeFFT.processPCM16(chunkSlice)
            if hasHardwareAEC && suppressingEcho {
                if level >= Self.localBargeInLevelThreshold {
                    bargeInConsecutiveSpeechChunks += 1
                    if bargeInConsecutiveSpeechChunks >= Self.localBargeInRequiredChunks {
                        bargeInConsecutiveSpeechChunks = 0
                        shouldFlushForLocalBargeIn = true
                    }
                } else {
                    bargeInConsecutiveSpeechChunks = 0
                }
            }
            let pcmData = Self.encodeLittleEndianPCM16(chunkSlice)
            emittedChunks.append((pcmData, level))
        }
        captureLock.unlock()

        if shouldFlushForLocalBargeIn {
            flushPlaybackImmediately()
        }

        for (data, level) in emittedChunks {
            onPCM16Chunk(data, level)
        }
    }

    public static func encodeLittleEndianPCM16(_ samples: [Int16]) -> Data {
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            let bits = UInt16(bitPattern: sample)
            data.append(UInt8(truncatingIfNeeded: bits & 0x00FF))
            data.append(UInt8(truncatingIfNeeded: (bits >> 8) & 0x00FF))
        }
        return data
    }
}
