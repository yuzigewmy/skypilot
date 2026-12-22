@preconcurrency import AVFoundation
import CoreMedia
import Foundation

/// Thread-safe desktop system audio extractor, `48kHz -> 16kHz` resampler, saturating `Int16` mixer,
/// and `-50.0 dBFS` silence-gated chunk drainer for `ScreenCaptureKit` (`SCStreamOutputType.audio`).
///
/// Key invariants:
/// - Queries `CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(..., 0, nil, ...)` dynamically so
///   2-buffer planar non-interleaved (`kAudioFormatFlagIsNonInterleaved`, `mNumberBuffers = 2`) `Float32`
///   buffers from `ScreenCaptureKit` never fail with `-12737` (`kCMSampleBufferError_ArrayTooSmall`).
/// - Downmixes planar/interleaved `Float32`/`Float64`/`Int16`/`Int32` channels to mono and converts to
///   `16,000 Hz` 16-bit little-endian mono PCM (`1,600` samples = `3,200` bytes = `100ms` per chunk).
/// - Scales system audio by `systemAudioVolume` (default `0.65`, clamped `0.0...1.5`) and mixes with
///   `16,000 Hz` microphone `Int16` samples using saturating `Int16` arithmetic (zero wraparound).
/// - When draining system-only audio (`!isMicrophoneActive`), emits `3,200`-byte chunks only while RMS
///   energy `>= -50.0 dBFS` (plus a `1.2s` post-sound hangover), returning `nil` during sustained desktop
///   silence so `LiveSessionSupervisor`'s `115s` idle watchdog remains intact.
public enum SystemAudioDrainResult: Sendable, Equatable {
    case insufficientSamples
    case silentConsumed
    case audible(Data)
}

public final class ScreenAudioMixer: @unchecked Sendable {
    public static let targetSampleRate: Double = 16_000.0
    public static let chunkSamples: Int = 1_600
    public static let chunkByteCount: Int = 3_200
    public static let defaultSystemAudioVolume: Float = 0.65
    public static let minSystemAudioVolume: Float = 0.0
    public static let maxSystemAudioVolume: Float = 1.5
    public static let silenceGateThresholdDBFS: Float = -50.0
    public static let silenceHangoverSeconds: TimeInterval = 1.2
    public static let maxQueuedSamples: Int = 32_000 // 2.0s @ 16kHz ceiling

    private final class ConverterInputState: @unchecked Sendable {
        var didProvideBuffer = false
        let buffer: AVAudioPCMBuffer

        init(buffer: AVAudioPCMBuffer) {
            self.buffer = buffer
        }
    }

    private let converterLock = NSLock()
    private var cachedSourceSampleRate: Double = 0.0
    private var cachedSourceFormat: AVAudioFormat?
    private var cachedConverter: AVAudioConverter?
    private let targetFormat: AVAudioFormat

    private let queueLock = NSLock()
    private var _isEnabled: Bool
    private var _systemAudioVolume: Float
    private var flushGeneration: UInt64 = 0
    private var queuedSamples: [Int16] = []
    private var readOffset: Int = 0
    private var lastAudibleUptime: TimeInterval = -.infinity

    var flushGenerationForTesting: UInt64 {
        queueLock.lock()
        defer { queueLock.unlock() }
        return flushGeneration
    }

    public init(
        isEnabled: Bool = true,
        systemAudioVolume: Float = ScreenAudioMixer.defaultSystemAudioVolume
    ) {
        self._isEnabled = isEnabled
        self._systemAudioVolume = Self.clampVolume(systemAudioVolume)
        self.targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Self.targetSampleRate,
            channels: 1,
            interleaved: true
        )!
        self.queuedSamples.reserveCapacity(Self.chunkSamples * 8)
    }

    // MARK: - Configuration & State Properties

    public var isEnabled: Bool {
        get {
            queueLock.lock()
            defer { queueLock.unlock() }
            return _isEnabled
        }
        set {
            if !newValue {
                // Strict lock order: converterLock -> queueLock
                converterLock.lock()
                queueLock.lock()
                _isEnabled = false
                flushGeneration &+= 1
                queuedSamples.removeAll(keepingCapacity: true)
                readOffset = 0
                lastAudibleUptime = -.infinity
                queueLock.unlock()
                cachedConverter?.reset()
                converterLock.unlock()
            } else {
                queueLock.lock()
                _isEnabled = true
                queueLock.unlock()
            }
        }
    }

    public var systemAudioVolume: Float {
        get {
            queueLock.lock()
            defer { queueLock.unlock() }
            return _systemAudioVolume
        }
        set {
            queueLock.lock()
            _systemAudioVolume = Self.clampVolume(newValue, fallback: _systemAudioVolume)
            queueLock.unlock()
        }
    }

    public var queuedSampleCount: Int {
        queueLock.lock()
        defer { queueLock.unlock() }
        return max(0, queuedSamples.count - readOffset)
    }

    public static func clampVolume(
        _ raw: Float,
        fallback: Float = defaultSystemAudioVolume
    ) -> Float {
        guard raw.isFinite else {
            let safeFallback = fallback.isFinite ? fallback : defaultSystemAudioVolume
            return min(maxSystemAudioVolume, max(minSystemAudioVolume, safeFallback))
        }
        return min(maxSystemAudioVolume, max(minSystemAudioVolume, raw))
    }

    /// Flushes all queued resampled system audio samples, advances `flushGeneration`, resets the
    /// `AVAudioConverter` FIR delay line, and clears the post-sound silence hangover window so
    /// zero stale or in-flight pre-flush samples can dirty the converter or leak out.
    public func flush() {
        // Strict lock order: converterLock -> queueLock
        converterLock.lock()
        queueLock.lock()
        flushGeneration &+= 1
        queuedSamples.removeAll(keepingCapacity: true)
        readOffset = 0
        lastAudibleUptime = -.infinity
        queueLock.unlock()
        cachedConverter?.reset()
        converterLock.unlock()
    }

    /// Resets both queued samples/hangover (bumping `flushGeneration`) and any cached `AVAudioConverter` state.
    public func reset() {
        // Strict lock order: converterLock -> queueLock
        converterLock.lock()
        queueLock.lock()
        flushGeneration &+= 1
        queuedSamples.removeAll(keepingCapacity: true)
        readOffset = 0
        lastAudibleUptime = -.infinity
        queueLock.unlock()
        cachedSourceSampleRate = 0.0
        cachedSourceFormat = nil
        cachedConverter = nil
        converterLock.unlock()
    }

    // MARK: - Planar-Safe CMSampleBuffer Ingestion & 48kHz -> 16kHz Resampling

    @discardableResult
    public func ingestSystemAudioSampleBuffer(_ sampleBuffer: CMSampleBuffer) -> OSStatus {
        let (enabledAtStart, capturedGeneration): (Bool, UInt64) = {
            queueLock.lock()
            defer { queueLock.unlock() }
            return (_isEnabled, flushGeneration)
        }()
        guard enabledAtStart else {
            return noErr
        }
        guard CMSampleBufferIsValid(sampleBuffer),
              CMSampleBufferDataIsReady(sampleBuffer)
        else {
            return noErr
        }

        let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numSamples > 0 else {
            return noErr
        }

        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc)
        else {
            return kCMSampleBufferError_InvalidMediaFormat
        }

        let asbd = asbdPtr.pointee
        guard asbd.mFormatID == kAudioFormatLinearPCM,
              asbd.mSampleRate > 0,
              asbd.mChannelsPerFrame > 0
        else {
            return kCMSampleBufferError_InvalidMediaFormat
        }

        var bufferListSizeNeeded: Int = 0
        let sizeStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: &bufferListSizeNeeded,
            bufferListOut: nil,
            bufferListSize: 0,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: nil
        )
        guard sizeStatus == noErr, bufferListSizeNeeded > 0 else {
            return sizeStatus != noErr ? sizeStatus : kCMSampleBufferError_RequiredParameterMissing
        }

        let buffersOffset = MemoryLayout<AudioBufferList>.offset(of: \.mBuffers) ?? 8
        let bufferStride = max(1, MemoryLayout<AudioBuffer>.stride)
        let payloadBytes = max(bufferStride, bufferListSizeNeeded - buffersOffset)
        let maxBuffers = max(1, (payloadBytes + bufferStride - 1) / bufferStride)

        let ablWrapper = AudioBufferList.allocate(maximumBuffers: maxBuffers)
        defer { ablWrapper.unsafeMutablePointer.deallocate() }
        let allocSize = AudioBufferList.sizeInBytes(maximumBuffers: maxBuffers)
        _ = memset(ablWrapper.unsafeMutablePointer, 0, allocSize)

        var retainedBlockBuffer: CMBlockBuffer?
        let extractStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablWrapper.unsafeMutablePointer,
            bufferListSize: allocSize,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &retainedBlockBuffer
        )
        guard extractStatus == noErr else {
            return extractStatus
        }

        let monoFloats = withExtendedLifetime(retainedBlockBuffer) {
            Self.downmixToMonoFloats(
                asbd: asbd,
                numSamples: numSamples,
                audioBufferListPtr: ablWrapper.unsafeMutablePointer
            )
        }
        guard !monoFloats.isEmpty else {
            return noErr
        }

        resampleAndEnqueueIfGenerationCurrent(
            monoFloats,
            sourceSampleRate: asbd.mSampleRate,
            expectedGeneration: capturedGeneration
        )
        return noErr
    }

    // MARK: - 16kHz Microphone + System Audio Mixing (Saturating Int16)

    /// Mixes a `16,000 Hz` little-endian `Int16` mono microphone chunk with queued `16,000 Hz` system
    /// audio scaled by `systemAudioVolume`, clamping with `Int16` saturation.
    /// Returns `micPCM16Data` untouched when `isEnabled == false` or no system audio is queued.
    public func mixMicrophonePCM16(_ micPCM16Data: Data) -> Data {
        let micSampleCount = micPCM16Data.count / 2
        guard micSampleCount > 0 else {
            return micPCM16Data
        }

        let (sysSlice, volume): ([Int16], Float) = {
            queueLock.lock()
            defer { queueLock.unlock() }
            guard _isEnabled else {
                return ([], 0.0)
            }
            let available = queuedSamples.count - readOffset
            guard available > 0 else {
                return ([], _systemAudioVolume)
            }
            let takeCount = min(micSampleCount, available)
            let slice = dequeueSamplesLocked(count: takeCount)
            return (slice, _systemAudioVolume)
        }()

        guard !sysSlice.isEmpty, volume > 0.0 else {
            return micPCM16Data
        }

        var mixedData = Data(count: micPCM16Data.count)
        micPCM16Data.withUnsafeBytes { micRaw in
            mixedData.withUnsafeMutableBytes { outRaw in
                guard let micBytes = micRaw.bindMemory(to: UInt8.self).baseAddress,
                      let outBytes = outRaw.bindMemory(to: UInt8.self).baseAddress
                else {
                    return
                }

                for i in 0..<micSampleCount {
                    let lo = UInt16(micBytes[i * 2])
                    let hi = UInt16(micBytes[i * 2 + 1]) << 8
                    let micSample = Int16(bitPattern: lo | hi)

                    let mixedSample: Int16
                    if i < sysSlice.count {
                        let scaledSys = Int32((Float(sysSlice[i]) * volume).rounded())
                        let sum = Int32(micSample) + scaledSys
                        mixedSample = Self.saturateInt16(sum)
                    } else {
                        mixedSample = micSample
                    }

                    let outBits = UInt16(bitPattern: mixedSample)
                    outBytes[i * 2] = UInt8(truncatingIfNeeded: outBits & 0x00FF)
                    outBytes[i * 2 + 1] = UInt8(truncatingIfNeeded: (outBits >> 8) & 0x00FF)
                }

                if micPCM16Data.count > micSampleCount * 2 {
                    outBytes[micSampleCount * 2] = micBytes[micSampleCount * 2]
                }
            }
        }

        return mixedData
    }

    // MARK: - System-Only 100ms Drain with -50.0 dBFS Silence Gate & 1.2s Hangover

    /// Pops one `100ms` (`1,600`-sample, `3,200`-byte) `16,000 Hz` mono `Int16` chunk scaled by
    /// `systemAudioVolume`, distinguishing `.insufficientSamples` from `.silentConsumed` and `.audible(Data)`.
    public func drainSystemOnlyChunk(
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> SystemAudioDrainResult {
        queueLock.lock()
        guard _isEnabled, (queuedSamples.count - readOffset) >= Self.chunkSamples else {
            queueLock.unlock()
            return .insufficientSamples
        }

        let drainedGeneration = flushGeneration
        let rawChunk = dequeueSamplesLocked(count: Self.chunkSamples)
        let volume = _systemAudioVolume
        let previousAudibleUptime = lastAudibleUptime
        queueLock.unlock()

        var scaledChunk = [Int16](repeating: 0, count: Self.chunkSamples)
        if volume > 0.0 {
            if abs(volume - 1.0) < 1e-6 {
                scaledChunk = rawChunk
            } else {
                for i in 0..<Self.chunkSamples {
                    let scaled = Int32((Float(rawChunk[i]) * volume).rounded())
                    scaledChunk[i] = Self.saturateInt16(scaled)
                }
            }
        }

        let rmsDBFS = Self.computeRMSdBFS(scaledChunk)
        if rmsDBFS >= Self.silenceGateThresholdDBFS {
            queueLock.lock()
            let stillValid = _isEnabled && flushGeneration == drainedGeneration
            if stillValid {
                lastAudibleUptime = max(lastAudibleUptime, nowUptime)
            }
            queueLock.unlock()
            return stillValid ? .audible(Self.encodeLittleEndianPCM16(scaledChunk)) : .insufficientSamples
        }

        let withinHangover = previousAudibleUptime.isFinite
            && nowUptime >= previousAudibleUptime
            && (nowUptime - previousAudibleUptime) <= Self.silenceHangoverSeconds

        if withinHangover {
            queueLock.lock()
            let stillValid = _isEnabled && flushGeneration == drainedGeneration
            queueLock.unlock()
            return stillValid ? .audible(Self.encodeLittleEndianPCM16(scaledChunk)) : .insufficientSamples
        }

        return .silentConsumed
    }

    /// Pops one `100ms` (`1,600`-sample, `3,200`-byte) `16,000 Hz` mono `Int16` chunk scaled by
    /// `systemAudioVolume` when audible (`RMS >= -50.0 dBFS`) or within the `1.2s` post-sound hangover.
    /// During sustained silence (`< -50.0 dBFS` beyond `1.2s`), consumes the silent chunk and returns `nil`
    /// so upstream `media.audio` enters quiet sleep and preserves `LiveSessionSupervisor`'s `115s` idle watchdog.
    public func drainSystemOnlyPCM16ChunkIfAudible(
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Data? {
        switch drainSystemOnlyChunk(nowUptime: nowUptime) {
        case let .audible(data):
            return data
        case .insufficientSamples, .silentConsumed:
            return nil
        }
    }

    // MARK: - DSP & Conversion Helpers

    public static func computeRMSdBFS(_ samples: [Int16]) -> Float {
        guard !samples.isEmpty else {
            return -.infinity
        }
        var sumSquares: Double = 0.0
        let invFullScale: Double = 1.0 / 32_768.0
        for sample in samples {
            let normalized = Double(sample) * invFullScale
            sumSquares += normalized * normalized
        }
        let rms = (sumSquares / Double(samples.count)).squareRoot()
        guard rms > 0.0 else {
            return -.infinity
        }
        return Float(20.0 * log10(rms))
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

    @inline(__always)
    private static func saturateInt16(_ value: Int32) -> Int16 {
        if value >= Int32(Int16.max) {
            return Int16.max
        }
        if value <= Int32(Int16.min) {
            return Int16.min
        }
        return Int16(truncatingIfNeeded: value)
    }

    private func appendSamplesLocked(_ newSamples: [Int16]) {
        queuedSamples.append(contentsOf: newSamples)
        let available = queuedSamples.count - readOffset
        if available > Self.maxQueuedSamples {
            readOffset += (available - Self.maxQueuedSamples)
        }
        compactQueueIfNeededLocked()
    }

    private func dequeueSamplesLocked(count: Int) -> [Int16] {
        let end = min(queuedSamples.count, readOffset + count)
        guard end > readOffset else {
            return []
        }
        let slice = Array(queuedSamples[readOffset..<end])
        readOffset = end
        compactQueueIfNeededLocked()
        return slice
    }

    private func compactQueueIfNeededLocked() {
        if readOffset >= queuedSamples.count {
            queuedSamples.removeAll(keepingCapacity: true)
            readOffset = 0
        } else if readOffset >= 8_000 {
            queuedSamples.removeFirst(readOffset)
            readOffset = 0
        }
    }

    private func resampleAndEnqueueIfGenerationCurrent(
        _ monoFloats: [Float],
        sourceSampleRate: Double,
        expectedGeneration: UInt64
    ) {
        guard !monoFloats.isEmpty else {
            return
        }

        // Fast exact path when source is already 16,000 Hz.
        if abs(sourceSampleRate - Self.targetSampleRate) < 0.5 {
            var direct = [Int16](repeating: 0, count: monoFloats.count)
            for i in 0..<monoFloats.count {
                let scaled = (Double(monoFloats[i]) * 32_768.0).rounded()
                let clamped = min(Double(Int16.max), max(Double(Int16.min), scaled))
                direct[i] = Int16(clamped)
            }
            queueLock.lock()
            if _isEnabled && flushGeneration == expectedGeneration {
                appendSamplesLocked(direct)
            }
            queueLock.unlock()
            return
        }

        // Strict lock order: converterLock -> queueLock.
        // Holding converterLock across pre-check, convert, and enqueue ensures flush()/reset() cannot
        // interleave mid-convert and in-flight pre-flush samples never dirty cachedConverter's FIR state.
        converterLock.lock()
        defer { converterLock.unlock() }

        queueLock.lock()
        let isStillCurrentBeforeConvert = _isEnabled && flushGeneration == expectedGeneration
        queueLock.unlock()
        guard isStillCurrentBeforeConvert else {
            return
        }

        if cachedConverter == nil || cachedSourceFormat == nil || abs(cachedSourceSampleRate - sourceSampleRate) >= 0.5 {
            guard let srcFormat = AVAudioFormat(
                standardFormatWithSampleRate: sourceSampleRate,
                channels: 1
            ),
            let newConverter = AVAudioConverter(from: srcFormat, to: targetFormat)
            else {
                return
            }
            cachedSourceSampleRate = sourceSampleRate
            cachedSourceFormat = srcFormat
            cachedConverter = newConverter
        }

        guard let srcFormat = cachedSourceFormat,
              let converter = cachedConverter,
              let inputBuffer = AVAudioPCMBuffer(
                  pcmFormat: srcFormat,
                  frameCapacity: AVAudioFrameCount(monoFloats.count)
              ),
              let dstChannel = inputBuffer.floatChannelData?[0]
        else {
            return
        }

        inputBuffer.frameLength = AVAudioFrameCount(monoFloats.count)
        monoFloats.withUnsafeBufferPointer { srcPtr in
            if let base = srcPtr.baseAddress {
                dstChannel.update(from: base, count: monoFloats.count)
            }
        }

        let ratio = Self.targetSampleRate / max(1.0, sourceSampleRate)
        let estimatedOutFrames = AVAudioFrameCount(ceil(Double(monoFloats.count) * ratio) + 64)
        guard let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: targetFormat,
            frameCapacity: max(64, estimatedOutFrames)
        ) else {
            return
        }

        let inputState = ConverterInputState(buffer: inputBuffer)
        var conversionError: NSError?
        let status = converter.convert(to: outputBuffer, error: &conversionError) { _, outStatus in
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
              outputBuffer.frameLength > 0,
              let int16Ptr = outputBuffer.int16ChannelData?[0]
        else {
            return
        }

        let resampled = Array(UnsafeBufferPointer(start: int16Ptr, count: Int(outputBuffer.frameLength)))
        guard !resampled.isEmpty else {
            return
        }

        queueLock.lock()
        if _isEnabled && flushGeneration == expectedGeneration {
            appendSamplesLocked(resampled)
        }
        queueLock.unlock()
    }

    private static func downmixToMonoFloats(
        asbd: AudioStreamBasicDescription,
        numSamples: Int,
        audioBufferListPtr: UnsafeMutablePointer<AudioBufferList>
    ) -> [Float] {
        let abl = UnsafeMutableAudioBufferListPointer(audioBufferListPtr)
        let channels = Int(asbd.mChannelsPerFrame)
        let bitsPerChannel = Int(asbd.mBitsPerChannel)
        let bytesPerSample = bitsPerChannel / 8
        guard channels > 0,
              numSamples > 0,
              !abl.isEmpty,
              bytesPerSample == 2 || bytesPerSample == 4 || bytesPerSample == 8
        else {
            return []
        }

        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0
        let isBigEndian = (asbd.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        guard isFloat || isSignedInt else {
            return []
        }

        @inline(__always)
        func decodeNormalizedSample(_ base: UnsafeRawPointer, index: Int) -> Float {
            if isFloat && bitsPerChannel == 32 {
                let rawBits = base.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self)
                let hostBits = isBigEndian ? UInt32(bigEndian: rawBits) : UInt32(littleEndian: rawBits)
                let value = Float(bitPattern: hostBits)
                return value.isFinite ? min(1.0, max(-1.0, value)) : 0.0
            } else if isFloat && bitsPerChannel == 64 {
                let rawBits = base.loadUnaligned(fromByteOffset: index * 8, as: UInt64.self)
                let hostBits = isBigEndian ? UInt64(bigEndian: rawBits) : UInt64(littleEndian: rawBits)
                let value = Double(bitPattern: hostBits)
                return value.isFinite ? Float(min(1.0, max(-1.0, value))) : 0.0
            } else if isSignedInt && bitsPerChannel == 16 {
                let rawBits = base.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self)
                let hostBits = isBigEndian ? UInt16(bigEndian: rawBits) : UInt16(littleEndian: rawBits)
                let value = Int16(bitPattern: hostBits)
                return min(1.0, max(-1.0, Float(value) / 32_768.0))
            } else if isSignedInt && bitsPerChannel == 32 {
                let rawBits = base.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self)
                let hostBits = isBigEndian ? UInt32(bigEndian: rawBits) : UInt32(littleEndian: rawBits)
                let value = Int32(bitPattern: hostBits)
                return min(1.0, max(-1.0, Float(Double(value) / 2_147_483_648.0)))
            }
            return 0.0
        }

        if isNonInterleaved {
            let planeLimit = min(channels, abl.count)
            var planes: [(UnsafeRawPointer, Int)] = []
            planes.reserveCapacity(planeLimit)

            for planeIdx in 0..<planeLimit {
                let buf = abl[planeIdx]
                guard let mData = buf.mData else { continue }
                let planeFrames = Int(buf.mDataByteSize) / bytesPerSample
                if planeFrames > 0 {
                    planes.append((UnsafeRawPointer(mData), planeFrames))
                }
            }
            guard !planes.isEmpty else {
                return []
            }

            let minPlaneFrames = planes.map(\.1).min() ?? 0
            let frameCount = min(numSamples, minPlaneFrames)
            guard frameCount > 0 else {
                return []
            }

            var mono = [Float](repeating: 0.0, count: frameCount)
            for (planePtr, _) in planes {
                for i in 0..<frameCount {
                    mono[i] += decodeNormalizedSample(planePtr, index: i)
                }
            }
            if planes.count > 1 {
                let invPlanes = 1.0 / Float(planes.count)
                for i in 0..<frameCount {
                    mono[i] *= invPlanes
                }
            }
            return mono
        } else {
            let buf = abl[0]
            guard let mData = buf.mData else {
                return []
            }
            let rawBase = UnsafeRawPointer(mData)
            let bytesPerFrame = bytesPerSample * channels
            guard bytesPerFrame > 0 else {
                return []
            }
            let availFrames = Int(buf.mDataByteSize) / bytesPerFrame
            let frameCount = min(numSamples, availFrames)
            guard frameCount > 0 else {
                return []
            }

            var mono = [Float](repeating: 0.0, count: frameCount)
            if channels == 1 {
                for i in 0..<frameCount {
                    mono[i] = decodeNormalizedSample(rawBase, index: i)
                }
            } else {
                let invChannels = 1.0 / Float(channels)
                for i in 0..<frameCount {
                    var sum: Float = 0.0
                    let baseSample = i * channels
                    for c in 0..<channels {
                        sum += decodeNormalizedSample(rawBase, index: baseSample + c)
                    }
                    mono[i] = sum * invChannels
                }
            }
            return mono
        }
    }
}
