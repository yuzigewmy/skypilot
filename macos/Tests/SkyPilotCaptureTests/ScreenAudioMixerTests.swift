import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import SkyPilotProtocol
import Testing
@testable import SkyPilotCapture

@Suite("SkyPilotCapture — ScreenAudioMixer & SCStreamConfiguration Audio Scoping Tests")
struct ScreenAudioMixerTests {

    // MARK: - Synthetic CMSampleBuffer Builders

    private enum SampleBufferConstructionError: Error {
        case formatCreationFailed
        case sampleBufferCreationFailed(OSStatus)
        case setDataBufferFailed(OSStatus)
        case setDataReadyFailed(OSStatus)
    }

    /// Builds a real `48,000 Hz`, 2-channel **non-interleaved (`kAudioFormatFlagIsNonInterleaved`, `mNumberBuffers = 2`)**
    /// `Float32` `CMSampleBuffer` matching `ScreenCaptureKit`'s `.audio` output layout.
    private static func makePlanarNonInterleavedFloat32SampleBuffer(
        sampleRate: Double = 48_000,
        frameCount: Int,
        leftSamples: [Float],
        rightSamples: [Float]
    ) throws -> CMSampleBuffer {
        precondition(leftSamples.count == frameCount && rightSamples.count == frameCount)

        var asbd = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 32,
            mReserved: 0
        )

        var formatDesc: CMAudioFormatDescription?
        let fmtStatus = CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            asbd: &asbd,
            layoutSize: 0,
            layout: nil,
            magicCookieSize: 0,
            magicCookie: nil,
            extensions: nil,
            formatDescriptionOut: &formatDesc
        )
        guard fmtStatus == noErr, let formatDesc else {
            throw SampleBufferConstructionError.formatCreationFailed
        }

        var sampleBuffer: CMSampleBuffer?
        let createStatus = CMAudioSampleBufferCreateWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: nil,
            dataReady: false,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: formatDesc,
            sampleCount: CMItemCount(frameCount),
            presentationTimeStamp: CMTime(value: 0, timescale: CMTimeScale(sampleRate)),
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        guard createStatus == noErr, let sampleBuffer else {
            throw SampleBufferConstructionError.sampleBufferCreationFailed(createStatus)
        }

        let ablWrapper = AudioBufferList.allocate(maximumBuffers: 2)
        defer { ablWrapper.unsafeMutablePointer.deallocate() }
        let byteCountPerPlane = frameCount * MemoryLayout<Float>.size

        var leftCopy = leftSamples
        var rightCopy = rightSamples
        let setStatus: OSStatus = leftCopy.withUnsafeMutableBytes { leftRaw in
            rightCopy.withUnsafeMutableBytes { rightRaw in
                ablWrapper.count = 2
                ablWrapper[0] = AudioBuffer(
                    mNumberChannels: 1,
                    mDataByteSize: UInt32(byteCountPerPlane),
                    mData: leftRaw.baseAddress
                )
                ablWrapper[1] = AudioBuffer(
                    mNumberChannels: 1,
                    mDataByteSize: UInt32(byteCountPerPlane),
                    mData: rightRaw.baseAddress
                )
                return CMSampleBufferSetDataBufferFromAudioBufferList(
                    sampleBuffer,
                    blockBufferAllocator: kCFAllocatorDefault,
                    blockBufferMemoryAllocator: kCFAllocatorDefault,
                    flags: 0,
                    bufferList: ablWrapper.unsafeMutablePointer
                )
            }
        }
        guard setStatus == noErr else {
            throw SampleBufferConstructionError.setDataBufferFailed(setStatus)
        }

        let readyStatus = CMSampleBufferSetDataReady(sampleBuffer)
        guard readyStatus == noErr else {
            throw SampleBufferConstructionError.setDataReadyFailed(readyStatus)
        }
        return sampleBuffer
    }

    /// Builds an interleaved stereo `Float32` `CMSampleBuffer` (`mNumberBuffers = 1`, `mChannelsPerFrame = 2`).
    private static func makeInterleavedStereoFloat32SampleBuffer(
        sampleRate: Double = 48_000,
        frameCount: Int,
        interleavedSamples: [Float]
    ) throws -> CMSampleBuffer {
        precondition(interleavedSamples.count == frameCount * 2)

        var asbd = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 8,
            mFramesPerPacket: 1,
            mBytesPerFrame: 8,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 32,
            mReserved: 0
        )

        var formatDesc: CMAudioFormatDescription?
        guard CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            asbd: &asbd,
            layoutSize: 0,
            layout: nil,
            magicCookieSize: 0,
            magicCookie: nil,
            extensions: nil,
            formatDescriptionOut: &formatDesc
        ) == noErr, let formatDesc else {
            throw SampleBufferConstructionError.formatCreationFailed
        }

        var sampleBuffer: CMSampleBuffer?
        let createStatus = CMAudioSampleBufferCreateWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: nil,
            dataReady: false,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: formatDesc,
            sampleCount: CMItemCount(frameCount),
            presentationTimeStamp: CMTime(value: 0, timescale: CMTimeScale(sampleRate)),
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        guard createStatus == noErr, let sampleBuffer else {
            throw SampleBufferConstructionError.sampleBufferCreationFailed(createStatus)
        }

        var copy = interleavedSamples
        let setStatus: OSStatus = copy.withUnsafeMutableBytes { rawBuf in
            var abl = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: 2,
                    mDataByteSize: UInt32(rawBuf.count),
                    mData: rawBuf.baseAddress
                )
            )
            return CMSampleBufferSetDataBufferFromAudioBufferList(
                sampleBuffer,
                blockBufferAllocator: kCFAllocatorDefault,
                blockBufferMemoryAllocator: kCFAllocatorDefault,
                flags: 0,
                bufferList: &abl
            )
        }
        guard setStatus == noErr else {
            throw SampleBufferConstructionError.setDataBufferFailed(setStatus)
        }
        let readyStatus = CMSampleBufferSetDataReady(sampleBuffer)
        guard readyStatus == noErr else {
            throw SampleBufferConstructionError.setDataReadyFailed(readyStatus)
        }
        return sampleBuffer
    }

    /// Builds a mono `Int16` `CMSampleBuffer` (`mNumberBuffers = 1`, `mChannelsPerFrame = 1`).
    private static func makeMonoInt16SampleBuffer(
        sampleRate: Double,
        samples: [Int16]
    ) throws -> CMSampleBuffer {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )

        var formatDesc: CMAudioFormatDescription?
        guard CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            asbd: &asbd,
            layoutSize: 0,
            layout: nil,
            magicCookieSize: 0,
            magicCookie: nil,
            extensions: nil,
            formatDescriptionOut: &formatDesc
        ) == noErr, let formatDesc else {
            throw SampleBufferConstructionError.formatCreationFailed
        }

        var sampleBuffer: CMSampleBuffer?
        let createStatus = CMAudioSampleBufferCreateWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: nil,
            dataReady: false,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: formatDesc,
            sampleCount: CMItemCount(samples.count),
            presentationTimeStamp: CMTime(value: 0, timescale: CMTimeScale(sampleRate)),
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        guard createStatus == noErr, let sampleBuffer else {
            throw SampleBufferConstructionError.sampleBufferCreationFailed(createStatus)
        }

        var copy = samples
        let setStatus: OSStatus = copy.withUnsafeMutableBytes { rawBuf in
            var abl = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: 1,
                    mDataByteSize: UInt32(rawBuf.count),
                    mData: rawBuf.baseAddress
                )
            )
            return CMSampleBufferSetDataBufferFromAudioBufferList(
                sampleBuffer,
                blockBufferAllocator: kCFAllocatorDefault,
                blockBufferMemoryAllocator: kCFAllocatorDefault,
                flags: 0,
                bufferList: &abl
            )
        }
        guard setStatus == noErr else {
            throw SampleBufferConstructionError.setDataBufferFailed(setStatus)
        }
        let readyStatus = CMSampleBufferSetDataReady(sampleBuffer)
        guard readyStatus == noErr else {
            throw SampleBufferConstructionError.setDataReadyFailed(readyStatus)
        }
        return sampleBuffer
    }

    private static func decodePCM16LE(_ data: Data) -> [Int16] {
        let count = data.count / 2
        var out = [Int16](repeating: 0, count: count)
        data.withUnsafeBytes { raw in
            guard let ptr = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            for i in 0..<count {
                let lo = UInt16(ptr[i * 2])
                let hi = UInt16(ptr[i * 2 + 1]) << 8
                out[i] = Int16(bitPattern: lo | hi)
            }
        }
        return out
    }

    private static func encodePCM16LE(_ samples: [Int16]) -> Data {
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        return data
    }

    private static func countZeroCrossings(_ samples: [Int16]) -> Int {
        guard samples.count >= 2 else { return 0 }
        var crossings = 0
        var prev = samples[0]
        for s in samples.dropFirst() {
            if (prev < 0 && s >= 0) || (prev > 0 && s <= 0) {
                crossings += 1
            }
            if s != 0 {
                prev = s
            }
        }
        return crossings
    }

    // MARK: - 1. Planar 2-Buffer Non-Interleaved Float32 & Multi-Format Resampling

    @Test("Ingests 48kHz 2-buffer non-interleaved Float32 CMSampleBuffer without -12737 error and resamples 440Hz sine to 16kHz mono Int16 3200-byte chunks")
    func planarNonInterleavedFloat32SampleBufferExtractionAndResampling() throws {
        let sampleRate = 48_000.0
        let framesPerBuffer = 4_800 // 100ms @ 48kHz
        let mixer = ScreenAudioMixer(isEnabled: true, systemAudioVolume: 1.0)

        for hop in 0..<3 {
            let baseFrame = hop * framesPerBuffer
            var left = [Float](repeating: 0, count: framesPerBuffer)
            var right = [Float](repeating: 0, count: framesPerBuffer)
            for i in 0..<framesPerBuffer {
                let t = Double(baseFrame + i) / sampleRate
                let sine = Float(sin(2.0 * Double.pi * 440.0 * t))
                // Left = 0.6, Right = 0.4 -> stereo downmix mono amplitude = 0.5
                left[i] = sine * 0.60
                right[i] = sine * 0.40
            }

            let planarBuffer = try Self.makePlanarNonInterleavedFloat32SampleBuffer(
                sampleRate: sampleRate,
                frameCount: framesPerBuffer,
                leftSamples: left,
                rightSamples: right
            )

            // Prove our test fixture genuinely has 2 planar buffers and triggers -12737 if queried with a static 1-buffer AudioBufferList!
            if hop == 0 {
                var oneBufferABL = AudioBufferList()
                var retained: CMBlockBuffer?
                let naiveStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
                    planarBuffer,
                    bufferListSizeNeededOut: nil,
                    bufferListOut: &oneBufferABL,
                    bufferListSize: MemoryLayout<AudioBufferList>.size,
                    blockBufferAllocator: nil,
                    blockBufferMemoryAllocator: nil,
                    flags: 0,
                    blockBufferOut: &retained
                )
                #expect(naiveStatus == kCMSampleBufferError_ArrayTooSmall) // -12737
            }

            let status = mixer.ingestSystemAudioSampleBuffer(planarBuffer)
            #expect(status == noErr)
        }

        // Drain 100ms chunks (1,600 samples = 3,200 bytes @ 16kHz).
        var chunks: [Data] = []
        while let chunk = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 10.0) {
            #expect(chunk.count == 3_200)
            chunks.append(chunk)
        }
        // 300ms input yields at least 2 full 100ms chunks (with FIR lookahead holding a few samples of chunk 3).
        #expect(chunks.count >= 2)

        // Inspect steady-state chunk 2 (free of initial FIR ramp-up):
        let steadySamples = Self.decodePCM16LE(chunks[1])
        #expect(steadySamples.count == 1_600)

        let peak = steadySamples.map { abs(Int($0)) }.max() ?? 0
        // Expected downmixed peak ~ 0.5 * 32767 = 16,383.
        #expect(peak >= 14_000 && peak <= 18_500)

        // At 16kHz, 100ms of 440Hz has 44 full cycles -> ~88 zero-crossings.
        let crossings = Self.countZeroCrossings(steadySamples)
        #expect(crossings >= 82 && crossings <= 94)
    }

    @Test("Ingests interleaved stereo Float32 and mono Int16 CMSampleBuffers accurately into 16kHz mono Int16 chunks")
    func interleavedStereoFloat32AndMonoInt16SampleBuffers() throws {
        // 1. Interleaved stereo Float32 @ 48kHz (Left = 0.8 * 440Hz, Right = 0.0 -> mono = 0.4 * 440Hz)
        let interleavedMixer = ScreenAudioMixer(isEnabled: true, systemAudioVolume: 1.0)
        let frames48k = 4_800
        for hop in 0..<3 {
            var interleaved = [Float](repeating: 0, count: frames48k * 2)
            for i in 0..<frames48k {
                let t = Double(hop * frames48k + i) / 48_000.0
                interleaved[i * 2] = Float(sin(2.0 * Double.pi * 440.0 * t) * 0.80)
                interleaved[i * 2 + 1] = 0.0
            }
            let sbuf = try Self.makeInterleavedStereoFloat32SampleBuffer(
                sampleRate: 48_000,
                frameCount: frames48k,
                interleavedSamples: interleaved
            )
            #expect(interleavedMixer.ingestSystemAudioSampleBuffer(sbuf) == noErr)
        }

        _ = interleavedMixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 20.0)
        let interleavedChunk2 = try #require(interleavedMixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 20.1))
        #expect(interleavedChunk2.count == 3_200)
        let interleavedDecoded = Self.decodePCM16LE(interleavedChunk2)
        let interleavedPeak = interleavedDecoded.map { abs(Int($0)) }.max() ?? 0
        // Expected downmixed peak ~ 0.4 * 32767 = 13,107
        #expect(interleavedPeak >= 11_000 && interleavedPeak <= 15_000)
        #expect((82...94).contains(Self.countZeroCrossings(interleavedDecoded)))

        // 2. Mono Int16 @ 48kHz (amplitude 18,000 @ 440Hz)
        let monoMixer = ScreenAudioMixer(isEnabled: true, systemAudioVolume: 1.0)
        for hop in 0..<3 {
            let monoSamples: [Int16] = (0..<frames48k).map { i in
                let t = Double(hop * frames48k + i) / 48_000.0
                return Int16((sin(2.0 * Double.pi * 440.0 * t) * 18_000.0).rounded())
            }
            let sbuf = try Self.makeMonoInt16SampleBuffer(sampleRate: 48_000, samples: monoSamples)
            #expect(monoMixer.ingestSystemAudioSampleBuffer(sbuf) == noErr)
        }

        _ = monoMixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 30.0)
        let monoChunk2 = try #require(monoMixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 30.1))
        #expect(monoChunk2.count == 3_200)
        let monoDecoded = Self.decodePCM16LE(monoChunk2)
        let monoPeak = monoDecoded.map { abs(Int($0)) }.max() ?? 0
        #expect(monoPeak >= 15_500 && monoPeak <= 20_500)
        #expect((82...94).contains(Self.countZeroCrossings(monoDecoded)))
    }

    // MARK: - 2. SCStreamConfiguration Audio Scoping

    @Test("SCStreamConfiguration enables self-excluding 48kHz stereo audio ONLY on primary live stream when capturesSystemAudio is true, never on captureNow screenshots")
    func streamConfigurationAudioScoping() async {
        let display = DisplayGeometry(
            id: 1,
            originX: 0,
            originY: 0,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 2.0
        )

        let liveAudioConfig = ScreenStreamCapturer.makeStreamConfiguration(
            geometry: display,
            maxWidthPx: 1152,
            fps: 3.0,
            capturesSystemAudio: true
        )
        #expect(liveAudioConfig.capturesAudio == true)
        #expect(liveAudioConfig.excludesCurrentProcessAudio == true)
        #expect(liveAudioConfig.sampleRate == 48_000)
        #expect(liveAudioConfig.channelCount == 2)

        let defaultConfig = ScreenStreamCapturer.makeStreamConfiguration(
            geometry: display,
            maxWidthPx: 1152,
            fps: 3.0
        )
        #expect(defaultConfig.capturesAudio == false)
        #expect(defaultConfig.excludesCurrentProcessAudio == false)

        let explicitOffConfig = ScreenStreamCapturer.makeStreamConfiguration(
            geometry: display,
            maxWidthPx: 1152,
            fps: 3.0,
            capturesSystemAudio: false
        )
        #expect(explicitOffConfig.capturesAudio == false)
        #expect(explicitOffConfig.excludesCurrentProcessAudio == false)

        // Even when systemAudioEnabled == true on ScreenStreamCapturer, captureNow() screenshot configuration MUST always keep capturesAudio == false!
        let capturer = ScreenStreamCapturer()
        await capturer.setSystemAudioEnabled(true)
        #expect(capturer.systemAudioEnabledForTesting == true)

        let screenshotConfig = capturer.makeScreenshotConfiguration(
            geometry: display,
            maxWidthPx: 1152,
            fps: 3.0
        )
        #expect(screenshotConfig.capturesAudio == false)
        #expect(screenshotConfig.excludesCurrentProcessAudio == false)

        // Never enable capturesAudio on SCStream unless .audio SCStreamOutput is actually attached!
        #expect(
            ScreenStreamCapturer.effectiveCapturesSystemAudio(
                requested: true,
                audioOutputAttached: false
            ) == false
        )
        #expect(
            ScreenStreamCapturer.effectiveCapturesSystemAudio(
                requested: true,
                audioOutputAttached: true
            ) == true
        )
        #expect(
            ScreenStreamCapturer.effectiveCapturesSystemAudio(
                requested: false,
                audioOutputAttached: true
            ) == false
        )
    }

    // MARK: - 3. Mixing, Volume Clamping (0.0...1.5, default 0.65), Saturating Int16 Clamp & Clean Passthrough

    @Test("mixMicrophonePCM16 scales system audio by clamped systemAudioVolume (default 0.65, 0.0...1.5), saturates Int16 rails without wraparound, and passes clean mic PCM when empty or disabled")
    func mixMicrophonePCM16ScalingSaturationAndPassthrough() throws {
        let mixer = ScreenAudioMixer()
        #expect(abs(mixer.systemAudioVolume - 0.65) < 1e-6)
        #expect(mixer.isEnabled == true)

        // Volume clamping: 0.0...1.5
        mixer.systemAudioVolume = -0.4
        #expect(mixer.systemAudioVolume == 0.0)
        mixer.systemAudioVolume = 2.75
        #expect(mixer.systemAudioVolume == 1.5)
        mixer.systemAudioVolume = .nan
        #expect(mixer.systemAudioVolume >= 0.0 && mixer.systemAudioVolume <= 1.5)
        mixer.systemAudioVolume = 0.65

        let count = 1_600
        let micSamples = [Int16](repeating: 5_000, count: count)
        let micData = Self.encodePCM16LE(micSamples)

        // 1. No system audio queued -> returns clean mic-only PCM byte-for-byte.
        #expect(mixer.mixMicrophonePCM16(micData) == micData)

        // 2. Queue 16kHz system audio (+10,000) and mix at default 0.65 volume -> 5,000 + 6,500 = 11,500.
        let sys10k = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: [Int16](repeating: 10_000, count: count * 2)
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(sys10k) == noErr)

        let mixedDefault = Self.decodePCM16LE(mixer.mixMicrophonePCM16(micData))
        #expect(mixedDefault.count == count)
        // Check middle samples free of any converter startup edge
        for sample in mixedDefault[200..<1_400] {
            #expect(abs(Int(sample) - 11_500) <= 50)
        }

        // 3. When isEnabled == false, returns clean mic-only PCM untouched and flushes queued system audio.
        mixer.isEnabled = false
        #expect(mixer.mixMicrophonePCM16(micData) == micData)
        #expect(mixer.queuedSampleCount == 0)

        // 4. Re-enable at volume = 1.5 and test positive + negative Int16 saturation (NO integer wraparound!).
        mixer.isEnabled = true
        mixer.systemAudioVolume = 1.5

        let railSysSamples: [Int16] = (0..<(count * 2)).map { idx in
            idx < count ? 26_000 : -26_000
        }
        // Feed deterministic 16kHz samples directly via mono 16kHz sample buffer (first half +26,000, second half -26,000)
        let railPosBuf = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: [Int16](repeating: 26_000, count: count * 2)
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(railPosBuf) == noErr)
        let loudPosMic = Self.encodePCM16LE([Int16](repeating: 30_000, count: count))
        let posMixed = Self.decodePCM16LE(mixer.mixMicrophonePCM16(loudPosMic))
        // 30,000 + 26,000 * 1.5 = 69,000 -> MUST saturate to +32,767 (Int16.max), never wrap negative!
        for s in posMixed[200..<1_400] {
            #expect(s == Int16.max)
        }

        mixer.flush()
        _ = railSysSamples
        let railNegBuf = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: [Int16](repeating: -26_000, count: count * 2)
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(railNegBuf) == noErr)
        let loudNegMic = Self.encodePCM16LE([Int16](repeating: -30_000, count: count))
        let negMixed = Self.decodePCM16LE(mixer.mixMicrophonePCM16(loudNegMic))
        // -30,000 + (-26,000 * 1.5) = -69,000 -> MUST saturate to -32,768 (Int16.min), never wrap positive!
        for s in negMixed[200..<1_400] {
            #expect(s == Int16.min)
        }
    }

    // MARK: - 4. -50.0 dBFS Silence Energy Gate & 1.2s Hangover

    @Test("drainSystemOnlyPCM16ChunkIfAudible emits 3200B chunks >= -50 dBFS and across 1.2s hangover, then sleeps (nil) on sustained silence")
    func silenceEnergyGateAndHangover() throws {
        let mixer = ScreenAudioMixer(isEnabled: true, systemAudioVolume: 1.0)
        let chunkLen = 1_600

        // 1. Initial quiet noise floor (< -50 dBFS: amplitude 20 -> ~ -64.3 dBFS) before any audible sound -> returns nil!
        let quietSamples = (0..<(chunkLen * 2)).map { i in Int16(i.isMultiple(of: 2) ? 20 : -20) }
        let quietBuf = try Self.makeMonoInt16SampleBuffer(sampleRate: 16_000, samples: quietSamples)
        #expect(mixer.ingestSystemAudioSampleBuffer(quietBuf) == noErr)
        #expect(mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 100.0) == nil)

        // Flush and feed audible tone (>= -50 dBFS: amplitude 4,000 -> ~ -18.2 dBFS)
        mixer.flush()
        let audibleTone: [Int16] = (0..<(chunkLen * 2)).map { i in
            Int16((sin(2.0 * Double.pi * 440.0 * Double(i) / 16_000.0) * 4_000.0).rounded())
        }
        let audibleBuf = try Self.makeMonoInt16SampleBuffer(sampleRate: 16_000, samples: audibleTone)
        #expect(mixer.ingestSystemAudioSampleBuffer(audibleBuf) == noErr)

        let tAudible: TimeInterval = 200.0
        let emittedAudible = try #require(mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: tAudible))
        #expect(emittedAudible.count == 3_200)
        // Drain remaining buffered audible chunk at t = 200.1
        _ = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 200.1)

        // 2. Feed sustained silence (zeros, -inf dBFS) across hangover window (last audible at 200.1 -> hangover until 201.3)
        let zeroBuf = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: [Int16](repeating: 0, count: chunkLen * 5)
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(zeroBuf) == noErr)

        // Within 1.2s post-sound hangover -> MUST still emit 3200-byte chunks so server_vad finishes utterance cleanly!
        let hangover1 = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 200.5)
        #expect(hangover1?.count == 3_200)

        let hangover2 = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 201.25)
        #expect(hangover2?.count == 3_200)

        // Beyond 1.2s post-sound hangover (201.35 - 200.1 = 1.25s > 1.2s) -> MUST return nil to preserve 115s idle watchdog!
        let asleep1 = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 201.35)
        #expect(asleep1 == nil)

        let asleep2 = mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 205.0)
        #expect(asleep2 == nil)

        // 3. Regression: 48kHz loud audio followed by flush() MUST reset AVAudioConverter's polyphase FIR delay line
        //    so subsequent 48kHz silent buffers never leak pre-flush samples or falsely re-open the -50 dBFS gate,
        //    and unbounded ingestion caps cleanly at maxQueuedSamples (32,000).
        let loudPlanar48k = try Self.makePlanarNonInterleavedFloat32SampleBuffer(
            sampleRate: 48_000,
            frameCount: 9_600,
            leftSamples: (0..<9_600).map { Float(sin(2.0 * Double.pi * 440.0 * Double($0) / 48_000.0) * 0.9) },
            rightSamples: (0..<9_600).map { Float(sin(2.0 * Double.pi * 440.0 * Double($0) / 48_000.0) * 0.9) }
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(loudPlanar48k) == noErr)
        #expect(mixer.queuedSampleCount > 0)

        mixer.flush()
        #expect(mixer.queuedSampleCount == 0)

        let silentPlanar48k = try Self.makePlanarNonInterleavedFloat32SampleBuffer(
            sampleRate: 48_000,
            frameCount: 9_600,
            leftSamples: [Float](repeating: 0.0, count: 9_600),
            rightSamples: [Float](repeating: 0.0, count: 9_600)
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(silentPlanar48k) == noErr)
        #expect(mixer.drainSystemOnlyPCM16ChunkIfAudible(nowUptime: 300.0) == nil)

        // Bounded queue ceiling check (maxQueuedSamples == 32,000)
        for _ in 0..<15 {
            #expect(mixer.ingestSystemAudioSampleBuffer(loudPlanar48k) == noErr)
        }
        #expect(mixer.queuedSampleCount == ScreenAudioMixer.maxQueuedSamples)
    }

    @Test("drainSystemOnlyChunk distinguishes silentConsumed from insufficientSamples so 6400+ silent backlog drains cleanly ahead of audible audio, and flushGeneration increments monotonically")
    func silentBacklogFastForwardAndFlushGeneration() throws {
        let mixer = ScreenAudioMixer(isEnabled: true, systemAudioVolume: 1.0)
        let gen0 = mixer.flushGenerationForTesting

        // Queue 8,000 silent samples (5 chunks > 6,400) followed immediately by 2,400 audible 440Hz samples.
        let silent8000 = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: [Int16](repeating: 0, count: 8_000)
        )
        let audible2400 = try Self.makeMonoInt16SampleBuffer(
            sampleRate: 16_000,
            samples: (0..<2_400).map { i in
                Int16((sin(2.0 * Double.pi * 440.0 * Double(i) / 16_000.0) * 8_000.0).rounded())
            }
        )
        #expect(mixer.ingestSystemAudioSampleBuffer(silent8000) == noErr)
        #expect(mixer.ingestSystemAudioSampleBuffer(audible2400) == noErr)
        #expect(mixer.queuedSampleCount == 10_400)

        var silentDrainedCount = 0
        var audibleChunks: [Data] = []
        while true {
            switch mixer.drainSystemOnlyChunk(nowUptime: 500.0) {
            case .silentConsumed:
                silentDrainedCount += 1
            case let .audible(data):
                audibleChunks.append(data)
            case .insufficientSamples:
                break
            }
            if mixer.queuedSampleCount < ScreenAudioMixer.chunkSamples {
                break
            }
        }

        #expect(silentDrainedCount == 5)
        #expect(audibleChunks.count == 1)
        #expect(audibleChunks[0].count == 3_200)
        #expect(mixer.queuedSampleCount == 800) // < 1,600 remaining!
        #expect(mixer.drainSystemOnlyChunk(nowUptime: 500.0) == .insufficientSamples)

        // Verify monotonic flushGeneration across flush(), reset(), and isEnabled = false.
        mixer.flush()
        let gen1 = mixer.flushGenerationForTesting
        #expect(gen1 > gen0)

        mixer.reset()
        let gen2 = mixer.flushGenerationForTesting
        #expect(gen2 > gen1)

        mixer.isEnabled = false
        let gen3 = mixer.flushGenerationForTesting
        #expect(gen3 > gen2)
    }
}
