import Accelerate
import Foundation

private final class SharedSpeechFFTSetup: @unchecked Sendable {
    static let shared = SharedSpeechFFTSetup()

    let log2n: vDSP_Length = 9
    let fftSize: Int = 512
    let halfSize: Int = 256
    let setup: FFTSetup?
    let hannWindow: [Float]

    private init() {
        self.setup = vDSP_create_fftsetup(9, FFTRadix(kFFTRadix2))
        var window = [Float](repeating: 0, count: 512)
        vDSP_hann_window(&window, vDSP_Length(512), Int32(vDSP_HANN_NORM))
        self.hannWindow = window
    }

    deinit {
        if let setup {
            vDSP_destroy_fftsetup(setup)
        }
    }
}

/// Real-time 16kHz PCM16 speech envelope extractor using `Accelerate/vDSP` RMS + 512-point real FFT
/// human-voice-band (`~94Hz...3.8kHz`) spectral weighting with fast attack and smooth release.
public struct SpeechEnvelopeFFT: Sendable {
    private static let sampleRate: Float = 16_000.0
    private static let silenceRMSGate: Float = 0.0015
    private static let minFloorDB: Float = -48.0
    private static let dynamicRangeDB: Float = 42.0
    private static let snapToZeroEpsilon: Float = 0.0008

    // At 16kHz with N=512 (31.25 Hz/bin): bin 3 = 93.75 Hz, bin 122 = 3812.5 Hz.
    private static let voiceMinBin: Int = 3
    private static let voiceMaxBin: Int = 122

    public let attackCoefficient: Float
    public let releaseCoefficient: Float
    public private(set) var currentLevel: Float = 0.0

    public init(
        attackCoefficient: Float = 0.82,
        releaseCoefficient: Float = 0.28
    ) {
        self.attackCoefficient = Self.clampUnit(attackCoefficient, fallback: 0.82)
        self.releaseCoefficient = Self.clampUnit(releaseCoefficient, fallback: 0.28)
    }

    public mutating func reset() {
        currentLevel = 0.0
    }

    /// Processes a chunk of 16-bit little-endian mono PCM bytes at 16kHz into a smoothed `0.0...1.0` level.
    public mutating func processPCM16(_ pcm16Data: Data) -> Float {
        let sampleCount = pcm16Data.count / 2
        guard sampleCount > 0 else {
            return processPCM16([Int16]())
        }

        var samples = [Int16](repeating: 0, count: sampleCount)
        pcm16Data.withUnsafeBytes { rawBuffer in
            guard let bytes = rawBuffer.bindMemory(to: UInt8.self).baseAddress else {
                return
            }
            for i in 0..<sampleCount {
                let low = UInt16(bytes[i * 2])
                let high = UInt16(bytes[i * 2 + 1]) << 8
                samples[i] = Int16(bitPattern: low | high)
            }
        }
        return processPCM16(samples)
    }

    /// Processes a buffer of 16kHz mono `Int16` PCM samples into a smoothed `0.0...1.0` speech level.
    public mutating func processPCM16(_ samples: [Int16]) -> Float {
        guard !samples.isEmpty else {
            currentLevel = applyEnvelope(target: 0.0)
            return currentLevel
        }

        let count = samples.count
        var floats = [Float](repeating: 0, count: count)
        vDSP.convertElements(of: samples, to: &floats)

        var invScale: Float = 1.0 / 32_768.0
        vDSP_vsmul(floats, 1, &invScale, &floats, 1, vDSP_Length(count))

        // Remove DC bias on multi-sample chunks so microphone DC offset reads as 0.0 silence.
        if count >= 2 {
            var mean: Float = 0.0
            vDSP_meanv(floats, 1, &mean, vDSP_Length(count))
            if mean.isFinite && abs(mean) > 1e-7 {
                var negMean = -mean
                vDSP_vsadd(floats, 1, &negMean, &floats, 1, vDSP_Length(count))
            }
        }

        var rms: Float = 0.0
        vDSP_rmsqv(floats, 1, &rms, vDSP_Length(count))

        guard rms.isFinite, rms >= Self.silenceRMSGate else {
            currentLevel = applyEnvelope(target: 0.0)
            return currentLevel
        }

        let voiceWeight = Self.computeVoiceBandWeight(floats)
        let weightedRMS = rms * voiceWeight

        guard weightedRMS.isFinite, weightedRMS >= Self.silenceRMSGate else {
            currentLevel = applyEnvelope(target: 0.0)
            return currentLevel
        }

        let db = 20.0 * log10f(weightedRMS)
        let rawNormalized = (db - Self.minFloorDB) / Self.dynamicRangeDB
        let target = Self.clampUnit(rawNormalized, fallback: 0.0)

        currentLevel = applyEnvelope(target: target)
        return currentLevel
    }

    // MARK: - Internal DSP Helpers

    private mutating func applyEnvelope(target: Float) -> Float {
        let safeCurrent = Self.clampUnit(currentLevel, fallback: 0.0)
        let safeTarget = Self.clampUnit(target, fallback: 0.0)
        let coeff = safeTarget >= safeCurrent ? attackCoefficient : releaseCoefficient
        let updated = safeCurrent + coeff * (safeTarget - safeCurrent)
        guard updated.isFinite else {
            return 0.0
        }
        if safeTarget == 0.0 && updated < Self.snapToZeroEpsilon {
            return 0.0
        }
        return Self.clampUnit(updated, fallback: 0.0)
    }

    private static func computeVoiceBandWeight(_ samples: [Float]) -> Float {
        let sharedFFT = SharedSpeechFFTSetup.shared
        guard samples.count >= 32, let fftSetup = sharedFFT.setup else {
            return 1.0
        }

        let fftSize = sharedFFT.fftSize
        let halfSize = sharedFFT.halfSize
        let hopSize = halfSize

        var frame = [Float](repeating: 0, count: fftSize)
        var realPart = [Float](repeating: 0, count: halfSize)
        var imagPart = [Float](repeating: 0, count: halfSize)
        var magnitudesSq = [Float](repeating: 0, count: halfSize)

        var totalACPowerAccum: Float = 0.0
        var voiceBandPowerAccum: Float = 0.0

        var startIndex = 0
        while startIndex < samples.count {
            let available = min(fftSize, samples.count - startIndex)
            if startIndex > 0 && available < 64 {
                break
            }

            // Prepare windowed 512-sample frame (zero-padded when available < 512).
            for i in 0..<fftSize {
                frame[i] = 0.0
            }

            if available == fftSize {
                samples.withUnsafeBufferPointer { srcBuf in
                    let base = srcBuf.baseAddress! + startIndex
                    vDSP_vmul(
                        base,
                        1,
                        sharedFFT.hannWindow,
                        1,
                        &frame,
                        1,
                        vDSP_Length(fftSize)
                    )
                }
            } else {
                var shortWindow = [Float](repeating: 0, count: available)
                vDSP_hann_window(&shortWindow, vDSP_Length(available), Int32(vDSP_HANN_NORM))
                samples.withUnsafeBufferPointer { srcBuf in
                    let base = srcBuf.baseAddress! + startIndex
                    vDSP_vmul(
                        base,
                        1,
                        shortWindow,
                        1,
                        &frame,
                        1,
                        vDSP_Length(available)
                    )
                }
            }

            realPart.withUnsafeMutableBufferPointer { realBuf in
                imagPart.withUnsafeMutableBufferPointer { imagBuf in
                    var splitComplex = DSPSplitComplex(
                        realp: realBuf.baseAddress!,
                        imagp: imagBuf.baseAddress!
                    )
                    frame.withUnsafeBufferPointer { frameBuf in
                        frameBuf.baseAddress!.withMemoryRebound(
                            to: DSPComplex.self,
                            capacity: halfSize
                        ) { complexPtr in
                            vDSP_ctoz(complexPtr, 2, &splitComplex, 1, vDSP_Length(halfSize))
                        }
                    }

                    vDSP_fft_zrip(
                        fftSetup,
                        &splitComplex,
                        1,
                        sharedFFT.log2n,
                        FFTDirection(kFFTDirection_Forward)
                    )

                    // In vDSP packed real FFT, real[0] is DC and imag[0] is Nyquist (8kHz).
                    let nyquistPower = imagBuf[0] * imagBuf[0]
                    realBuf[0] = 0.0
                    imagBuf[0] = 0.0

                    vDSP_zvmags(&splitComplex, 1, &magnitudesSq, 1, vDSP_Length(halfSize))

                    var frameACPower: Float = 0.0
                    vDSP_sve(magnitudesSq, 1, &frameACPower, vDSP_Length(halfSize))
                    frameACPower += nyquistPower

                    var frameVoicePower: Float = 0.0
                    magnitudesSq.withUnsafeBufferPointer { magBuf in
                        let voiceLen = Self.voiceMaxBin - Self.voiceMinBin + 1
                        vDSP_sve(
                            magBuf.baseAddress! + Self.voiceMinBin,
                            1,
                            &frameVoicePower,
                            vDSP_Length(voiceLen)
                        )
                    }

                    if frameACPower.isFinite && frameVoicePower.isFinite {
                        totalACPowerAccum += max(0.0, frameACPower)
                        voiceBandPowerAccum += max(0.0, frameVoicePower)
                    }
                }
            }

            if samples.count <= fftSize {
                break
            }
            startIndex += hopSize
        }

        guard totalACPowerAccum > 1e-12 else {
            return 0.20
        }
        let ratio = clampUnit(voiceBandPowerAccum / totalACPowerAccum, fallback: 0.0)
        return 0.20 + 0.80 * sqrtf(ratio)
    }

    private static func clampUnit(_ value: Float, fallback: Float) -> Float {
        guard value.isFinite else {
            return fallback
        }
        return min(1.0, max(0.0, value))
    }
}
