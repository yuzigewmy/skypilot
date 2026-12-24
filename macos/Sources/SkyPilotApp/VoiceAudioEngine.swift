@preconcurrency import AVFoundation
import Foundation

public enum VoiceAudioEngineError: Error, Sendable, Equatable {
    case invalidInputFormat
    case converterCreationFailed
}

/// Injectable full-duplex audio interface for 16kHz PCM16 mic capture and 24kHz PCM16 barge-in playback.
public protocol VoiceAudioControlling: AnyObject, Sendable {
    var isEchoSuppressionActive: Bool { get }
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

    // Dedicated capture engine so muting/unmuting mic never glitches assistant playback.
    private var captureEngine: AVAudioEngine?
    private var captureTapInstalled = false
    private var envelopeFFT = SpeechEnvelopeFFT()
    private var pendingCaptureSamples: [Int16] = []
    private var wasSuppressingCaptureForEcho = false

    // Dedicated playback engine owned exclusively by `playbackQueue` (never touches `captureLock` or `@MainActor`).
    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let playbackFormat: AVAudioFormat
    private var playerNodeAttached = false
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
    }

    deinit {
        shutdown()
    }

    // MARK: - 16kHz PCM16 Capture

    public func startCapture(
        onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void
    ) throws {
        stopCapture()

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            throw VoiceAudioEngineError.invalidInputFormat
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Self.captureSampleRate,
            channels: 1,
            interleaved: true
        ),
        let converter = AVAudioConverter(from: hwFormat, to: targetFormat)
        else {
            throw VoiceAudioEngineError.converterCreationFailed
        }

        captureLock.lock()
        envelopeFFT.reset()
        pendingCaptureSamples.removeAll(keepingCapacity: true)
        pendingCaptureSamples.reserveCapacity(Self.captureChunkSamples * 2)
        wasSuppressingCaptureForEcho = false
        captureLock.unlock()

        let tapBufferSize: AVAudioFrameCount = 2_048
        inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: hwFormat) { [weak self] buffer, _ in
            self?.processCapturedHardwareBuffer(
                buffer,
                converter: converter,
                targetFormat: targetFormat,
                onPCM16Chunk: onPCM16Chunk
            )
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            throw error
        }

        captureLock.lock()
        self.captureEngine = engine
        self.captureTapInstalled = true
        captureLock.unlock()
    }

    public func stopCapture() {
        captureLock.lock()
        let activeEngine = captureEngine
        let hadTap = captureTapInstalled
        captureEngine = nil
        captureTapInstalled = false
        pendingCaptureSamples.removeAll(keepingCapacity: false)
        envelopeFFT.reset()
        wasSuppressingCaptureForEcho = false
        captureLock.unlock()

        if let activeEngine {
            if hadTap {
                activeEngine.inputNode.removeTap(onBus: 0)
            }
            activeEngine.stop()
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
            guard self.playerNodeAttached, self.playbackEngine.isRunning else {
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

        let engine = playbackEngine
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

    private func ensurePlaybackEngineRunningOnQueue() throws {
        if !playerNodeAttached {
            playbackEngine.attach(playerNode)
            playbackEngine.connect(
                playerNode,
                to: playbackEngine.mainMixerNode,
                format: playbackFormat
            )
            playerNodeAttached = true
        }
        if !playbackEngine.isRunning {
            playbackEngine.prepare()
            try playbackEngine.start()
        }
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
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat,
        onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void
    ) {
        if isEchoSuppressionActive {
            var shouldEmitZeroLevel = false
            captureLock.lock()
            if captureTapInstalled {
                pendingCaptureSamples.removeAll(keepingCapacity: true)
                envelopeFFT.reset()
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

        let newSamples = Self.convertHardwareBufferToPCM16Samples(
            inputBuffer,
            converter: converter,
            targetFormat: targetFormat
        )
        guard !newSamples.isEmpty else { return }

        var emittedChunks: [(Data, Float)] = []

        captureLock.lock()
        guard captureTapInstalled else {
            captureLock.unlock()
            return
        }
        wasSuppressingCaptureForEcho = false
        pendingCaptureSamples.append(contentsOf: newSamples)

        while pendingCaptureSamples.count >= Self.captureChunkSamples {
            let chunkSlice = Array(pendingCaptureSamples.prefix(Self.captureChunkSamples))
            pendingCaptureSamples.removeFirst(Self.captureChunkSamples)

            let level = envelopeFFT.processPCM16(chunkSlice)
            let pcmData = Self.encodeLittleEndianPCM16(chunkSlice)
            emittedChunks.append((pcmData, level))
        }
        captureLock.unlock()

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
