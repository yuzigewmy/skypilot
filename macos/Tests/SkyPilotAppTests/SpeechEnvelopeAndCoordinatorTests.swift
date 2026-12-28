import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import Metal
import Testing
@testable import SkyPilotApp
@testable import SkyPilotCapture
import SkyPilotControl
import SkyPilotOverlay
import SkyPilotProtocol

// MARK: - Test Doubles

private extension ClientEnvelope {
    var submittedText: String? {
        guard case let .inputText(text, _) = self else { return nil }
        return text
    }
}

final class MockWebSocketTransport: SessionWebSocketTransport, @unchecked Sendable {
    private let lock = NSLock()
    var beforeConnect: (@Sendable () async throws -> Void)?
    var beforeDisconnect: (@Sendable () async -> Void)?
    var beforeSend: (@Sendable (ClientEnvelope) async throws -> Void)?
    var failInputText = false
    private var _connectedURL: URL?
    private var _sentEnvelopes: [ClientEnvelope] = []
    private var _isConnected = false
    private var onReceiveHandler: (@Sendable (ServerEnvelope) -> Void)?
    private var onDisconnectHandler: (@Sendable ((any Error)?) -> Void)?

    var connectedURL: URL? {
        lock.lock()
        defer { lock.unlock() }
        return _connectedURL
    }

    var isConnected: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _isConnected
    }

    var sentEnvelopes: [ClientEnvelope] {
        lock.lock()
        defer { lock.unlock() }
        return _sentEnvelopes
    }

    func connect(
        url: URL,
        onReceive: @escaping @Sendable (ServerEnvelope) -> Void,
        onDisconnect: @escaping @Sendable ((any Error)?) -> Void
    ) async throws {
        try await beforeConnect?()
        lock.withLock {
            _connectedURL = url
            _isConnected = true
            onReceiveHandler = onReceive
            onDisconnectHandler = onDisconnect
        }
    }

    func send(_ envelope: ClientEnvelope) async throws {
        try await beforeSend?(envelope)
        lock.withLock {
            _sentEnvelopes.append(envelope)
        }
        if failInputText, case .inputText = envelope { throw URLError(.networkConnectionLost) }
    }

    func disconnect() async {
        await beforeDisconnect?()
        lock.withLock {
            _isConnected = false
            onReceiveHandler = nil
            onDisconnectHandler = nil
        }
    }

    func simulateServerEnvelope(_ envelope: ServerEnvelope) {
        lock.lock()
        let handler = onReceiveHandler
        lock.unlock()
        handler?(envelope)
    }

    func simulateUnexpectedDisconnect(_ error: (any Error)? = nil) {
        lock.lock()
        _isConnected = false
        let handler = onDisconnectHandler
        lock.unlock()
        handler?(error)
    }

    func waitForSentCount(_ count: Int, timeoutMs: Int = 1500) async -> [ClientEnvelope] {
        let deadline = ContinuousClock.now + .milliseconds(timeoutMs)
        while ContinuousClock.now < deadline {
            let snapshot = sentEnvelopes
            if snapshot.count >= count {
                return snapshot
            }
            try? await Task.sleep(for: .milliseconds(10), clock: .continuous)
        }
        return sentEnvelopes
    }
}

final class MockVoiceAudioController: VoiceAudioControlling, @unchecked Sendable {
    private let lock = NSLock()
    var failCapture = false
    private var _isCapturing = false
    private var _enqueuedPlaybackChunks: [Data] = []
    private var playbackCompletions: [@Sendable () -> Void] = []
    private var _flushCount = 0
    private var _shutdownCount = 0
    private var chunkHandler: (@Sendable (Data, Float) -> Void)?

    var isCapturing: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _isCapturing
    }

    var enqueuedPlaybackChunks: [Data] {
        lock.lock()
        defer { lock.unlock() }
        return _enqueuedPlaybackChunks
    }

    var flushCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _flushCount
    }

    var shutdownCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _shutdownCount
    }

    func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws {
        if failCapture { throw URLError(.resourceUnavailable) }
        lock.lock()
        _isCapturing = true
        chunkHandler = onPCM16Chunk
        lock.unlock()
    }

    func stopCapture() {
        lock.lock()
        _isCapturing = false
        chunkHandler = nil
        lock.unlock()
    }

    func enqueuePlaybackPCM24(_ pcm24Data: Data) {
        lock.lock()
        _enqueuedPlaybackChunks.append(pcm24Data)
        lock.unlock()
    }

    func enqueuePlaybackPCM24(_ pcm24Data: Data, onPlayed: (@Sendable () -> Void)?) {
        lock.withLock {
            _enqueuedPlaybackChunks.append(pcm24Data)
            if let onPlayed { playbackCompletions.append(onPlayed) }
        }
    }

    func takeCompletion() -> (@Sendable () -> Void)? {
        lock.withLock { playbackCompletions.isEmpty ? nil : playbackCompletions.removeFirst() }
    }

    func flushPlaybackImmediately() {
        lock.lock()
        playbackCompletions.removeAll()
        _flushCount += 1
        _enqueuedPlaybackChunks.removeAll()
        lock.unlock()
    }

    func shutdown() {
        lock.lock()
        _isCapturing = false
        chunkHandler = nil
        _shutdownCount += 1
        lock.unlock()
    }

    func simulateCapturedChunk(_ data: Data, level: Float) {
        lock.lock()
        let handler = chunkHandler
        lock.unlock()
        handler?(data, level)
    }
}

final class MockDesktopActionExecutor: DesktopActionExecuting, @unchecked Sendable {
    private let lock = NSLock()
    private var _executedActions: [DesktopAction] = []
    private var _emergencyReleaseCount = 0
    var nextError: (any Error)?
    var artificialDelayMs: Int = 0
    var onExecute: (@Sendable () -> Void)?

    var executedActions: [DesktopAction] {
        lock.lock()
        defer { lock.unlock() }
        return _executedActions
    }

    var emergencyReleaseCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _emergencyReleaseCount
    }

    func execute(
        _ action: DesktopAction,
        in display: DisplayGeometry,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        let injectedError: (any Error)? = {
            lock.lock()
            defer { lock.unlock() }
            let err = nextError
            nextError = nil
            return err
        }()
        if let injectedError {
            throw injectedError
        }

        onExecute?()
        let delayMs = lock.withLock { artificialDelayMs }
        if delayMs > 0 {
            try await Task.sleep(for: .milliseconds(delayMs), clock: .continuous)
        }

        if let point = SafetyGuard.targetScreenPoints(for: action, in: display).first {
            await cursorUpdater(point, 12.0, true)
            await cursorUpdater(point, 0.0, false)
        }

        lock.withLock {
            _executedActions.append(action)
        }
    }

    func emergencyReleaseAllHeldInputs() {
        lock.lock()
        _emergencyReleaseCount += 1
        lock.unlock()
    }
}

final class MockScreenCapturer: ScreenCapturing, @unchecked Sendable {
    private let lock = NSLock()
    var beforeStart: (@Sendable () async -> Void)?
    var beforeAudioChange: (@Sendable (Bool) async -> Void)?
    var videoOnly = false
    private var requestsAudio = false
    private var sharing: (@Sendable (Bool, Bool) -> Void)?
    func setSharingHandler(_ handler: @escaping @Sendable (Bool, Bool) -> Void) {
        lock.withLock { sharing = handler }
    }
    func setSystemAudioEnabled(_ enabled: Bool) async {
        await beforeAudioChange?(enabled)
        lock.withLock {
            requestsAudio = enabled
            if _isStarted { sharing?(true, enabled && !videoOnly) }
        }
    }
    private var _isStarted = false
    private var _excludedWindowIDs: Set<CGWindowID> = []
    private var _excludedHistory: [Set<CGWindowID>] = []
    private var frameHandler: (@Sendable (CapturedScreenFrame) -> Void)?
    var stubbedCaptureNowFrame: CapturedScreenFrame?
    var reticle: (@Sendable (NormalizedPoint, DisplayGeometry, Int) -> Data?)?

    func captureReticle(at point: NormalizedPoint, in display: DisplayGeometry, generation: Int) async -> Data? {
        reticle?(point, display, generation)
    }

    var isStarted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _isStarted
    }

    var excludedWindowIDs: Set<CGWindowID> {
        lock.lock()
        defer { lock.unlock() }
        return _excludedWindowIDs
    }

    var excludedHistory: [Set<CGWindowID>] {
        lock.lock()
        defer { lock.unlock() }
        return _excludedHistory
    }

    func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int,
        fps: Double,
        jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        await beforeStart?()
        lock.withLock {
            _isStarted = true
            _excludedWindowIDs = excludedWindowIDs
            _excludedHistory.append(excludedWindowIDs)
            frameHandler = onFrame
            sharing?(true, requestsAudio && !videoOnly)
        }
    }

    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {
        lock.withLock {
            _excludedWindowIDs = windowIDs
            _excludedHistory.append(windowIDs)
        }
    }

    func captureNow() async -> CapturedScreenFrame? {
        lock.withLock {
            stubbedCaptureNowFrame
        }
    }

    func stop() async {
        lock.withLock {
            _isStarted = false
            frameHandler = nil
            sharing?(false, false)
        }
    }

    func emitFrame(_ frame: CapturedScreenFrame) {
        lock.lock()
        let handler = frameHandler
        lock.unlock()
        handler?(frame)
    }
}

// MARK: - 1. SpeechEnvelopeFFT & VoiceAudioEngine Buffer Tests

@Suite("SpeechEnvelopeFFT & Audio Conversion")
struct SpeechEnvelopeFFTTests {
    @Test("Returns 0.0 on silence and handles empty/short/extreme buffers safely")
    func silenceAndEdgeCaseSafety() {
        var fft = SpeechEnvelopeFFT()

        let emptyLevel = fft.processPCM16([Int16]())
        #expect(emptyLevel == 0.0)
        #expect(emptyLevel.isFinite)

        let emptyDataLevel = fft.processPCM16(Data())
        #expect(emptyDataLevel == 0.0)

        let silence = [Int16](repeating: 0, count: 1600)
        let silenceLevel = fft.processPCM16(silence)
        #expect(silenceLevel == 0.0)

        // Single-sample and odd-byte Data buffers must never trap or emit NaN/Inf.
        let singleSampleLevel = fft.processPCM16([Int16(12_000)])
        #expect(singleSampleLevel.isFinite)
        #expect(singleSampleLevel >= 0.0 && singleSampleLevel <= 1.0)

        let oddBytes = Data([0x00, 0x40, 0xFF])
        let oddDataLevel = fft.processPCM16(oddBytes)
        #expect(oddDataLevel.isFinite)
        #expect(oddDataLevel >= 0.0 && oddDataLevel <= 1.0)

        // Extreme Int16.min (-32768) alternating rail must clamp cleanly into 0.0...1.0.
        let extreme = (0..<1024).map { $0.isMultiple(of: 2) ? Int16.min : Int16.max }
        let extremeLevel = fft.processPCM16(extreme)
        #expect(extremeLevel.isFinite)
        #expect(extremeLevel >= 0.0 && extremeLevel <= 1.0)
    }

    @Test("Rises > 0.35 on 440Hz speech-band sine wave and decays smoothly across silent hops")
    func speechBandSineWaveAndSmoothDecay() {
        var fft = SpeechEnvelopeFFT()
        let sampleRate = 16_000.0
        let frequency = 440.0
        let count = 1600 // 100ms chunk at 16kHz

        let toneSamples: [Int16] = (0..<count).map { idx in
            let t = Double(idx) / sampleRate
            let value = sin(2.0 * Double.pi * frequency * t) * 12_000.0
            return Int16(value.rounded())
        }

        let activeLevel = fft.processPCM16(toneSamples)
        #expect(activeLevel.isFinite)
        #expect(activeLevel > 0.35)
        #expect(activeLevel <= 1.0)

        // Verify Data overload produces identical finite behavior on little-endian PCM16 bytes.
        var fftFromData = SpeechEnvelopeFFT()
        var pcmBytes = Data(capacity: count * 2)
        for sample in toneSamples {
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { pcmBytes.append(contentsOf: $0) }
        }
        let dataLevel = fftFromData.processPCM16(pcmBytes)
        #expect(abs(dataLevel - activeLevel) < 1e-4)

        // Subsequent silent hops must decay smoothly and monotonically toward 0.0.
        let silence = [Int16](repeating: 0, count: count)
        let decay1 = fft.processPCM16(silence)
        let decay2 = fft.processPCM16(silence)
        let decay3 = fft.processPCM16(silence)

        #expect(decay1 < activeLevel)
        #expect(decay1 > 0.0)
        #expect(decay2 < decay1)
        #expect(decay3 < decay2)

        var finalLevel = decay3
        for _ in 0..<30 {
            finalLevel = fft.processPCM16(silence)
        }
        #expect(finalLevel == 0.0)
    }

    @Test("VoiceAudioEngine decodes 24kHz Int16 PCM Data into Float32 AVAudioPCMBuffer")
    func decodePCM24ToFloatBuffer() throws {
        #expect(VoiceAudioEngine.decodePCM24Int16ToFloatBuffer(Data()) == nil)
        #expect(VoiceAudioEngine.decodePCM24Int16ToFloatBuffer(Data([0x12])) == nil)

        let rawSamples: [Int16] = [0, 16_384, -16_384, 32_767, -32_768]
        var data = Data(capacity: rawSamples.count * 2)
        for sample in rawSamples {
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }

        let buffer = try #require(VoiceAudioEngine.decodePCM24Int16ToFloatBuffer(data))
        #expect(buffer.format.sampleRate == 24_000)
        #expect(buffer.format.channelCount == 1)
        #expect(buffer.frameLength == AVAudioFrameCount(rawSamples.count))

        let channel = try #require(buffer.floatChannelData?[0])
        #expect(abs(channel[0] - 0.0) < 1e-5)
        #expect(abs(channel[1] - 0.5) < 1e-4)
        #expect(abs(channel[2] - (-0.5)) < 1e-4)
        #expect(channel[3] > 0.99 && channel[3] <= 1.0)
        #expect(abs(channel[4] - (-1.0)) < 1e-5)
    }

    @Test("VoiceAudioEngine resamples 48kHz stereo Float32 hardware buffers to 16kHz mono Int16")
    func resampleStereo48kToMono16kPCM16() throws {
        let hwFormat = try #require(
            AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)
        )
        let targetFormat = try #require(
            AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: 16_000,
                channels: 1,
                interleaved: true
            )
        )
        let converter = try #require(AVAudioConverter(from: hwFormat, to: targetFormat))

        let inFrameCount: AVAudioFrameCount = 4_800 // 100ms @ 48kHz
        let inputBuffer = try #require(
            AVAudioPCMBuffer(pcmFormat: hwFormat, frameCapacity: inFrameCount)
        )
        inputBuffer.frameLength = inFrameCount
        let left = try #require(inputBuffer.floatChannelData?[0])
        let right = try #require(inputBuffer.floatChannelData?[1])
        for i in 0..<Int(inFrameCount) {
            let sample = Float(sin(2.0 * Double.pi * 440.0 * Double(i) / 48_000.0) * 0.45)
            left[i] = sample
            right[i] = sample
        }

        // First hop primes AVAudioConverter's polyphase FIR group delay (~240 samples); subsequent hops yield full 1600 samples.
        let convertedSamples = VoiceAudioEngine.convertHardwareBufferToPCM16Samples(
            inputBuffer,
            converter: converter,
            targetFormat: targetFormat
        )
        #expect(convertedSamples.count >= 1_200)

        let secondHopSamples = VoiceAudioEngine.convertHardwareBufferToPCM16Samples(
            inputBuffer,
            converter: converter,
            targetFormat: targetFormat
        )
        #expect(secondHopSamples.count >= 1_600)
        #expect(convertedSamples.count + secondHopSamples.count >= 2_900)

        var fft = SpeechEnvelopeFFT()
        let level = fft.processPCM16(secondHopSamples)
        #expect(level > 0.35)
    }

    @Test("VoiceAudioEngine carries trailing odd byte across streamed PCM24 chunks without endianness corruption")
    func oddByteStreamingCarry() throws {
        let expectedSamples: [Int16] = [12_345, -23_456, 7_890]
        let fullBytes = VoiceAudioEngine.encodeLittleEndianPCM16(expectedSamples)
        #expect(fullBytes.count == 6)

        // Split 6 bytes into odd-boundary chunks: 3 bytes, 1 byte, 2 bytes.
        let chunk1 = fullBytes.subdata(in: 0..<3)
        let chunk2 = fullBytes.subdata(in: 3..<4)
        let chunk3 = fullBytes.subdata(in: 4..<6)

        var carry: UInt8?
        let out1 = VoiceAudioEngine.consumeEvenPCMBytes(incoming: chunk1, carryByte: &carry)
        #expect(out1.count == 2)
        #expect(carry != nil)

        let out2 = VoiceAudioEngine.consumeEvenPCMBytes(incoming: chunk2, carryByte: &carry)
        #expect(out2.count == 2)
        #expect(carry == nil)

        let out3 = VoiceAudioEngine.consumeEvenPCMBytes(incoming: chunk3, carryByte: &carry)
        #expect(out3.count == 2)
        #expect(carry == nil)

        var combined = Data()
        combined.append(out1)
        combined.append(out2)
        combined.append(out3)
        #expect(combined == fullBytes)
    }

    @Test("VoiceAudioEngine suppresses speaker echo across TTS playback duration + acoustic tail and releases promptly on flush")
    func echoSuppressionWindowDuringPlaybackAndFlush() {
        let engine = VoiceAudioEngine()
        let t0 = ProcessInfo.processInfo.systemUptime
        #expect(engine.isEchoSuppressionActive(nowUptime: t0) == false)

        // Enqueue 0.5s of 24kHz 16-bit mono PCM (12,000 samples = 24,000 bytes).
        let halfSecondPCM = Data(count: 24_000)
        engine.enqueuePlaybackPCM24(halfSecondPCM)

        let tStart = ProcessInfo.processInfo.systemUptime
        // Must suppress immediately across the 0.5s playback window + 0.36s room-reverb tail.
        #expect(engine.isEchoSuppressionActive(nowUptime: tStart + 0.10) == true)
        #expect(engine.isEchoSuppressionActive(nowUptime: tStart + 0.70) == true)
        // Must automatically reopen capture once playback + tail + safety bound elapses.
        #expect(engine.isEchoSuppressionActive(nowUptime: tStart + 1.50) == false)

        // Immediate stop/Escape flush shortens cooldown to 80ms instead of waiting out full queued TTS.
        engine.flushPlaybackImmediately()
        let tFlushed = ProcessInfo.processInfo.systemUptime
        #expect(engine.isEchoSuppressionActive(nowUptime: tFlushed + 0.20) == false)
        engine.shutdown()
    }
}

// MARK: - 2. BlossomOrbView Metal Shader & LauncherPanel UI Smoke Tests

@Suite("BlossomOrbView & LauncherPanel")
struct BlossomOrbAndLauncherTests {
    @Test("keepUnfinished separates reply cleanup, typed history and the current editor draft")
    @MainActor
    func keepUnfinishedTypedHistory() throws {
        let panel = LauncherPanel()
        defer { panel.close() }
        let menu = try #require(panel.orbView.menu)
        let clearHistory = try #require(menu.item(withTitle: LauncherPresentation.label("清除键入历史", "Clear typed history")))
        let clearReplies = try #require(menu.item(withTitle: "清空回复内容"))
        #expect(clearHistory.isHidden)
        panel.setPromptText("旧输入")
        panel.submitCurrentPrompt()
        panel.setPromptText("新草稿")
        panel.recordTranscript(role: .assistant, text: "旧回复", isFinal: true)
        menu.performActionForItem(at: menu.index(of: clearReplies))
        #expect(panel.transcriptEntries.isEmpty && panel.promptText == "新草稿")
        #expect(!clearHistory.isHidden)
        #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveUp(_:)), modifierFlags: [.option]))
        #expect(panel.promptText == "旧输入")
        panel.recordTranscript(role: .assistant, text: "保留回复", isFinal: true)
        menu.performActionForItem(at: menu.index(of: clearHistory))
        #expect(panel.promptText == "新草稿")
        #expect(clearHistory.isHidden && panel.replyTextView.string.contains("保留回复"))
        #expect(!panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveUp(_:)), modifierFlags: [.option]))
    }

    @Test("While the display link owns the layer, a burst of render requests cannot block the main actor")
    @MainActor
    func orbDrawableBackpressure() {
        guard MTLCreateSystemDefaultDevice() != nil else { return }
        let orb = BlossomOrbView(frame: NSRect(x: 0, y: 0, width: 40, height: 40))
        let window = NSWindow(contentRect: orb.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = orb
        #expect(!orb.isDisplayLinkPaused)
        let start = ContinuousClock.now
        for _ in 0..<60 { orb.renderFrame() }
        #expect(ContinuousClock.now - start < .milliseconds(250))
    }

    @Test("BlossomOrbView compiles embedded and Resources/BlossomOrb.metal shaders and pauses CAMetalDisplayLink off-window")
    @MainActor
    func blossomOrbShaderCompilationAndDisplayLinkLifecycle() throws {
        // Verify Metal <-> Swift uniform alignment parity (time@0, speechLevel@4, workingAmount@8, resolution@16, stride=24).
        #expect(MemoryLayout<BlossomOrbUniforms>.offset(of: \.time) == 0)
        #expect(MemoryLayout<BlossomOrbUniforms>.offset(of: \.speechLevel) == 4)
        #expect(MemoryLayout<BlossomOrbUniforms>.offset(of: \.workingAmount) == 8)
        #expect(MemoryLayout<BlossomOrbUniforms>.offset(of: \.resolution) == 16)
        #expect(MemoryLayout<BlossomOrbUniforms>.stride == 24)

        let orbView = BlossomOrbView(frame: NSRect(x: 0, y: 0, width: 40, height: 40))
        #expect(orbView.layer is CAMetalLayer)

        if let device = MTLCreateSystemDefaultDevice() {
            #expect(orbView.isShaderCompiled)

            // Also verify the standalone Resources/BlossomOrb.metal file compiles cleanly on Metal.
            let metalFileURL = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // SkyPilotAppTests
                .deletingLastPathComponent() // Tests
                .deletingLastPathComponent() // macos
                .appendingPathComponent("Resources/BlossomOrb.metal")
            let diskSource = try String(contentsOf: metalFileURL, encoding: .utf8)
            let library = try device.makeLibrary(source: diskSource, options: nil)
            #expect(library.makeFunction(name: "blossomOrbVertex") != nil)
            #expect(library.makeFunction(name: "blossomOrbFragment") != nil)
        }

        // Detached from window -> display link must be paused/inactive (zero 120Hz leak).
        #expect(orbView.isDisplayLinkPaused)

        orbView.speechLevel = 0.72
        orbView.interactionStatus = .inProgress
        orbView.renderFrame(at: 1.25)

        let hostWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 80, height: 80),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        hostWindow.contentView?.addSubview(orbView)
        #expect(!orbView.isDisplayLinkPaused)

        orbView.isHidden = true
        #expect(orbView.isDisplayLinkPaused)

        orbView.isHidden = false
        #expect(!orbView.isDisplayLinkPaused)

        orbView.removeFromSuperview()
        #expect(orbView.isDisplayLinkPaused)
    }

    @Test("LauncherPanel configures non-activating keyable glass capsule and excludes itself from capture")
    @MainActor
    func launcherPanelConfigurationAndTextSubmission() {
        let launcher = LauncherPanel()
        defer { launcher.close() }

        #expect(launcher.styleMask.contains(.nonactivatingPanel))
        #expect(launcher.sharingType == .none)
        #expect(launcher.canBecomeKey)
        #expect(!launcher.canBecomeMain)
        #expect(!launcher.isOpaque)
        #expect(launcher.appearance?.name == .darkAqua)
        #expect(launcher.glassView.effectiveScrimAlpha >= 0.75)

        // Verify WCAG contrast legibility over a pure-white (#FFFFFF) browser background:
        // primary & status text >= 7:1 (AAA), placeholder >= 4.5:1 (AA).
        func srgbChannelLinear(_ c: CGFloat) -> CGFloat {
            c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4)
        }
        func compositeOver(_ bg: (CGFloat, CGFloat, CGFloat), color: NSColor) -> (CGFloat, CGFloat, CGFloat) {
            let srgb = color.usingColorSpace(.sRGB) ?? color
            let a = srgb.alphaComponent
            return (
                srgb.redComponent * a + bg.0 * (1.0 - a),
                srgb.greenComponent * a + bg.1 * (1.0 - a),
                srgb.blueComponent * a + bg.2 * (1.0 - a)
            )
        }
        func relativeLuminance(_ rgb: (CGFloat, CGFloat, CGFloat)) -> CGFloat {
            0.2126 * srgbChannelLinear(rgb.0)
                + 0.7152 * srgbChannelLinear(rgb.1)
                + 0.0722 * srgbChannelLinear(rgb.2)
        }
        func contrastRatio(_ a: (CGFloat, CGFloat, CGFloat), _ b: (CGFloat, CGFloat, CGFloat)) -> CGFloat {
            let la = relativeLuminance(a)
            let lb = relativeLuminance(b)
            return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
        }

        let pureWhiteDesktop: (CGFloat, CGFloat, CGFloat) = (1.0, 1.0, 1.0)
        let scrimColor = NSColor(
            srgbRed: 0.055,
            green: 0.072,
            blue: 0.115,
            alpha: launcher.glassView.effectiveScrimAlpha
        )
        let glassSurfaceOverWhite = compositeOver(pureWhiteDesktop, color: scrimColor)

        let primaryRGB = compositeOver(glassSurfaceOverWhite, color: launcher.promptTextField.textColor ?? .white)
        let statusRGB = compositeOver(glassSurfaceOverWhite, color: launcher.statusLabel.textColor ?? .white)
        let placeholderColor = (launcher.promptTextField.placeholderAttributedString?
            .attribute(.foregroundColor, at: 0, effectiveRange: nil) as? NSColor) ?? .gray
        let placeholderRGB = compositeOver(glassSurfaceOverWhite, color: placeholderColor)

        #expect(contrastRatio(primaryRGB, glassSurfaceOverWhite) >= 7.0)
        #expect(contrastRatio(statusRGB, glassSurfaceOverWhite) >= 7.0)
        #expect(contrastRatio(placeholderRGB, glassSurfaceOverWhite) >= 4.5)

        // Verify responsive capsule resize layout (both horizontal stretch and vertical expansion):
        // controls must adapt proportionally, right buttons remain anchored to the right edge,
        // and the prompt editor always supports word wrapping inside its NSScrollView.
        #expect(launcher.styleMask.contains(.resizable))
        #expect(launcher.glassForm == .collapsed)
        #expect(launcher.statusLabel.isHidden)
        #expect(launcher.replyScrollView.isHidden)

        let initialFieldWidth = launcher.promptScrollView.frame.width
        let initialFieldHeight = launcher.promptScrollView.frame.height
        #expect(launcher.promptTextView.textContainer?.widthTracksTextView == true)

        launcher.setFrame(NSRect(x: 100, y: 200, width: 820, height: 148), display: false)
        #expect(launcher.promptScrollView.frame.width > initialFieldWidth + 220)
        #expect(launcher.promptScrollView.frame.height > initialFieldHeight + 55)
        #expect(abs(launcher.stopButton.frame.maxX - (820 - 11)) <= 1.5)
        #expect(launcher.microphoneButton.frame.maxX < launcher.stopButton.frame.minX)
        #expect(launcher.promptScrollView.frame.maxX < launcher.microphoneButton.frame.minX)
        #expect(launcher.orbView.frame.maxX < launcher.promptScrollView.frame.minX)

        // Shrinking back to compact height respects minimumPanelSize.
        launcher.setFrame(NSRect(x: 100, y: 200, width: 240, height: 32), display: false)
        #expect(launcher.frame.width == LauncherPanel.minimumPanelSize.width)
        #expect(launcher.frame.height == LauncherPanel.minimumPanelSize.height)

        var submittedPrompts: [String] = []
        launcher.onSubmitPrompt = { text in
            submittedPrompts.append(text)
        }

        // Verify showLauncher() unpauses BlossomOrbView display link and hideLauncher() pauses it (no 120Hz leak).
        launcher.showLauncher(focusPrompt: true)
        #expect(!launcher.orbView.isDisplayLinkPaused)
        #expect(launcher.firstResponder === launcher.promptTextView)

        launcher.promptTextField.stringValue = "   Circle the Export button   "
        launcher.submitCurrentPrompt()

        #expect(submittedPrompts == ["Circle the Export button"])
        #expect(launcher.promptTextField.stringValue.isEmpty)
        #expect(launcher.promptTextView.string.isEmpty)
        #expect(launcher.firstResponder !== launcher.promptTextView)

        // Regression check: after submitting the first prompt on an on-screen launcher (which clears
        // text, unhides "Ask SkyPilot…", clears firstResponder, and resigns key), clicking inside
        // the prompt area must pass through the placeholder label to LauncherPromptTextView and
        // restore key + firstResponder focus so subsequent prompts can be typed and submitted.
        let editorBoundsCenter = NSPoint(
            x: launcher.promptScrollView.bounds.midX,
            y: launcher.promptScrollView.bounds.midY
        )
        let windowClickPoint = launcher.promptScrollView.convert(editorBoundsCenter, to: nil)
        let contentClickPoint = launcher.contentView?.superview?.convert(windowClickPoint, from: nil) ?? windowClickPoint
        #expect(launcher.contentView?.hitTest(contentClickPoint) === launcher.promptTextView)

        if let downEvent = NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: windowClickPoint,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: launcher.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 1.0
        ), let upEvent = NSEvent.mouseEvent(
            with: .leftMouseUp,
            location: windowClickPoint,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: launcher.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 0.0
        ) {
            NSApp.postEvent(upEvent, atStart: true)
            launcher.sendEvent(downEvent)
            #expect(launcher.isKeyWindow)
            #expect(launcher.firstResponder === launcher.promptTextView)
            launcher.promptTextView.insertText("Second prompt", replacementRange: launcher.promptTextView.selectedRange())
            launcher.submitCurrentPrompt()
            #expect(submittedPrompts == ["Circle the Export button", "Second prompt"])
        }

        launcher.hideLauncher()
        #expect(launcher.orbView.isDisplayLinkPaused)

        launcher.showLauncher(focusPrompt: false)
        #expect(!launcher.orbView.isDisplayLinkPaused)
    }

    @Test("LauncherPanel supports Shift/Option+Return newlines, top-anchored auto-growth, vertical scroll, and IME marked-text protection")
    @MainActor
    func launcherMultilineAutoGrowScrollAndIMESafety() {
        let launcher = LauncherPanel()
        defer { launcher.close() }

        launcher.setFrame(NSRect(x: 200, y: 700, width: 480, height: 48), display: false)
        let anchoredTopY = launcher.frame.maxY

        var submitted: [String] = []
        launcher.onSubmitPrompt = { submitted.append($0) }

        // 1. Shift+Return and Option+Return insert newlines instead of submitting, growing downward from anchored maxY.
        launcher.setPromptText("Line 1: Inspect the Safari window")
        #expect(launcher.frame.height == 48)
        #expect(!launcher.sendButton.isHidden)

        #expect(launcher.promptTextView.handleCommand(
            selector: #selector(NSResponder.insertNewline(_:)),
            modifierFlags: [.shift]
        ))
        launcher.promptTextView.insertText("Line 2: Highlight the Checkout button", replacementRange: launcher.promptTextView.selectedRange())
        #expect(launcher.promptTextView.handleCommand(
            selector: #selector(NSResponder.insertNewline(_:)),
            modifierFlags: [.option]
        ))
        launcher.promptTextView.insertText("Line 3: Explain any error banner", replacementRange: launcher.promptTextView.selectedRange())

        #expect(submitted.isEmpty)
        #expect(launcher.promptText.contains("\n"))
        #expect(launcher.frame.height > 76)
        #expect(abs(launcher.frame.maxY - anchoredTopY) <= 1.0)

        // 2. Long wrapping paragraphs and 14+ lines cap auto-growth cleanly and activate vertical scrolling.
        let fourteenLines = (1...14).map {
            "Step \($0): Verify responsive wrapping so long trailing prompt text never disappears off the right edge."
        }.joined(separator: "\n")
        launcher.setPromptText(fourteenLines)
        launcher.promptTextView.setSelectedRange(NSRange(location: (fourteenLines as NSString).length, length: 0))
        launcher.promptTextView.scrollRangeToVisible(launcher.promptTextView.selectedRange())

        #expect(launcher.frame.height <= 150)
        #expect(launcher.promptTextView.frame.height > launcher.promptScrollView.contentSize.height + 60)
        #expect(launcher.promptScrollView.contentView.bounds.origin.y > 0)
        #expect(abs(launcher.frame.maxY - anchoredTopY) <= 1.0)

        // 3. CJK / Pinyin IME marked text must NOT prematurely submit when Return is pressed.
        launcher.setPromptText("帮我总结")
        launcher.promptTextView.setMarkedText(
            "zhegechuangkou",
            selectedRange: NSRange(location: 14, length: 0),
            replacementRange: NSRange(location: 4, length: 0)
        )
        #expect(launcher.promptTextView.hasMarkedText())
        #expect(!launcher.promptTextView.handleCommand(selector: #selector(NSResponder.insertNewline(_:))))
        #expect(submitted.isEmpty)

        launcher.promptTextView.unmarkText()
        #expect(!launcher.promptTextView.hasMarkedText())

        // 4. Unmodified Return submits the multi-line prompt and snaps the capsule back to single-line height (48pt).
        launcher.setPromptText("第一行指令\n第二行补充说明")
        #expect(launcher.frame.height > 60)
        #expect(launcher.promptTextView.handleCommand(selector: #selector(NSResponder.insertNewline(_:))))
        #expect(submitted == ["第一行指令\n第二行补充说明"])
        #expect(launcher.promptText.isEmpty)
        #expect(launcher.frame.height == LauncherPanel.defaultPanelSize.height)
        #expect(abs(launcher.frame.maxY - anchoredTopY) <= 1.0)

        // 5. Up / Down arrow recalls submitted prompt history and restores stashed draft.
        launcher.setPromptText("unsent draft")
        #expect(launcher.promptTextView.handleCommand(
            selector: #selector(NSResponder.moveUp(_:)),
            modifierFlags: [.option]
        ))
        #expect(launcher.promptText == "第一行指令\n第二行补充说明")
        #expect(launcher.promptTextView.handleCommand(
            selector: #selector(NSResponder.moveDown(_:)),
            modifierFlags: [.option]
        ))
        #expect(launcher.promptText == "unsent draft")
    }

    @Test("GlobalHotKeyMonitor routes Option+Space and Cmd+Shift+. hotkey IDs and unregisters cleanly")
    @MainActor
    func globalHotKeyMonitorRoutingAndCleanup() {
        let monitor = GlobalHotKeyMonitor(register: { _, _ in {} })
        final class CounterBox: @unchecked Sendable {
            private let lock = NSLock()
            var toggles = 0
            var stops = 0
        }
        let counts = CounterBox()

        _ = monitor.start(
            onToggleLauncher: {
                counts.toggles += 1
            },
            onEmergencyStop: {
                counts.stops += 1
            }
        )

        #expect(!monitor.dispatchHotKey(signature: 0x1111_2222, id: GlobalHotKeyMonitor.toggleLauncherHotKeyID))
        #expect(monitor.dispatchHotKey(signature: GlobalHotKeyMonitor.hotKeySignature, id: GlobalHotKeyMonitor.toggleLauncherHotKeyID))
        #expect(monitor.dispatchHotKey(signature: GlobalHotKeyMonitor.hotKeySignature, id: GlobalHotKeyMonitor.emergencyStopHotKeyID))
        #expect(!monitor.dispatchHotKey(signature: GlobalHotKeyMonitor.hotKeySignature, id: 999))
        #expect(counts.toggles == 1)
        #expect(counts.stops == 1)

        monitor.stop()
        #expect(!monitor.isRunning)
        #expect(!monitor.dispatchHotKey(signature: GlobalHotKeyMonitor.hotKeySignature, id: GlobalHotKeyMonitor.toggleLauncherHotKeyID))
    }
}

// MARK: - 3. SessionCoordinator Closed-Loop Integration Tests

@Suite("SessionCoordinator Closed-Loop", .serialized)
struct SessionCoordinatorClosedLoopTests {
    private static let sampleDisplay = DisplayGeometry(
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    @MainActor
    private func makeHarness(
        quietConfig: QuietPeriodConfiguration = QuietPeriodConfiguration(
            pointerSeconds: 0.05,
            keyboardSeconds: 0.05,
            clickSeconds: 0.05,
            escapeSeconds: 0.05
        ),
        safetyDecisionProvider: @escaping @Sendable (DesktopAction, DisplayGeometry) -> SafetyDecision = { _, _ in .allow },
        axInspector: @escaping @Sendable (String?) -> String = { prev in
            if prev == nil {
                return "TREE:\nAXWindow \"Finder\"\n  AXButton \"Export\""
            }
            return "DIFF:\n+   AXButton \"Done\""
        }
    ) -> (
        coordinator: SessionCoordinator,
        transport: MockWebSocketTransport,
        voice: MockVoiceAudioController,
        executor: MockDesktopActionExecutor,
        capturer: MockScreenCapturer,
        inputMonitor: PhysicalInputMonitor,
        expectConfirmation: @MainActor (String?) async throws -> Void
    ) {
        let transport = MockWebSocketTransport()
        let voice = MockVoiceAudioController()
        let executor = MockDesktopActionExecutor()
        let capturer = MockScreenCapturer()
        let inputMonitor = PhysicalInputMonitor(configuration: quietConfig)
        let suiteName = "dev.skypilot.tests.harness.\(UUID().uuidString)"
        let isolatedDefaults = UserDefaults(suiteName: suiteName) ?? .standard
        isolatedDefaults.removePersistentDomain(forName: suiteName)

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            userDefaults: isolatedDefaults,
            inputMonitor: inputMonitor,
            safetyEvaluator: ClosureSafetyEvaluator(safetyDecisionProvider),
            axInspector: axInspector,
            installHardwareEventTap: false
        )

        coordinator.frontmostBundleId = { nil }
        func expectConfirmation(_ id: String?) async throws {
            let deadline = ContinuousClock.now + .milliseconds(1500)
            while coordinator.cursorPanel.activeConfirmationID != id, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10), clock: .continuous)
            }
            #expect(coordinator.cursorPanel.activeConfirmationID == id)
        }

        return (coordinator, transport, voice, executor, capturer, inputMonitor, expectConfirmation)
    }

    @Test("stolenFocus keeps unpositioned keys with the observed window and editor")
    @MainActor
    func stolenFocus() async throws {
        let h = makeHarness()
        let notes = FrameFocus(pid: 11, windowID: 21, fieldID: 31)
        @MainActor final class Editor {
            var focus = FrameFocus(pid: 11, windowID: 21, fieldID: 31)
        }
        let editor = Editor()
        h.coordinator.foregroundPID = { editor.focus.pid }
        h.coordinator.frontmostBundleId = { editor.focus.pid == 11 ? "com.apple.Notes" : "com.apple.Safari" }
        h.coordinator.referenceWindow = { (editor.focus.pid, editor.focus.windowID!, .zero) }
        h.coordinator.focusedFieldID = { _ in editor.focus.fieldID }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func observe(_ id: Int, _ focus: FrameFocus) async {
            var frame = CapturedScreenFrame(frameId: id, captureNtpMs: Int64(id), displayGeneration: 1,
                                            geometry: Self.sampleDisplay, widthPx: 10, heightPx: 10, jpegData: Data([1]))
            frame.focus = focus
            let count = h.transport.sentEnvelopes.count
            h.capturer.emitFrame(frame)
            _ = await h.transport.waitForSentCount(count + 1)
        }
        func send(_ action: DesktopAction, basis: Int, op: DispatchOperation = .ready) async -> CommandResultStatus? {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "key-\(count)", basisFrameId: basis, basisCaptureNtpMs: Int64(basis), displayGeneration: 1,
                op: op, action: action
            )))
            return await h.transport.waitForSentCount(count + 1).last?.commandResultValue?.status
        }
        let write = DesktopAction.type(text: "上海")
        let paste = DesktopAction.hotkey(keys: ["Command", "v"])
        let safari = FrameFocus(pid: 12, windowID: 22, fieldID: 32)
        let otherWindow = FrameFocus(pid: 11, windowID: 22, fieldID: 31)
        let otherField = FrameFocus(pid: 11, windowID: 21, fieldID: 32)
        for (index, pair) in [(safari, write), (safari, paste), (otherWindow, paste), (otherField, write)].enumerated() {
            editor.focus = notes
            await observe(index + 1, notes)
            editor.focus = pair.0
            #expect(await send(pair.1, basis: index + 1) == .skippedStale)
        }
        editor.focus = notes
        await observe(5, notes)
        editor.focus = otherField
        #expect(await send(.type(text: ""), basis: 5, op: .begin) == .skippedStale)
        await observe(6, otherField)
        #expect(await send(write, basis: 5) == .skippedStale)
        #expect(h.executor.executedActions.isEmpty)
        await observe(7, otherField)
        #expect(await send(write, basis: 7) == .ok)
        #expect(await send(paste, basis: 7) == .ok)
        editor.focus = FrameFocus(pid: 11, windowID: 21, fieldID: nil)
        await observe(8, editor.focus)
        #expect(await send(write, basis: 8) == .ok)
        #expect(h.executor.executedActions == [write, paste, write])
    }

    @Test("Frames carry the foreground app and opening requires fresh, safe authorization without local execution")
    @MainActor
    func instantOpenAuthorization() async throws {
        let h = makeHarness(safetyDecisionProvider: { action, _ in
            action == .authorizeOpen(appName: "Blocked") ? .block(reason: "Blocked") : .allow
        })
        h.coordinator.frontmostBundleId = { "com.apple.Safari" }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 2, captureNtpMs: 2, displayGeneration: 1, geometry: Self.sampleDisplay,
            widthPx: 1440, heightPx: 900, jpegData: Data([1])
        ))
        let sent = await h.transport.waitForSentCount(2)
        #expect(sent.last?.mediaFrameValue?.frontmostBundleId == "com.apple.Safari")
        func authorize(_ name: String, frameId: Int) async -> CommandResultStatus? {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: name, basisFrameId: frameId, basisCaptureNtpMs: 2, displayGeneration: 1,
                op: .ready, action: .authorizeOpen(appName: name)
            )))
            return await h.transport.waitForSentCount(count + 1).last?.commandResultValue?.status
        }
        #expect(await authorize("Stale", frameId: 1) == .skippedStale)
        #expect(await authorize("Blocked", frameId: 2) == .blockedSafety)
        #expect(await authorize("Safari", frameId: 2) == .ok)
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("Only the last two distinct foreground applications contribute a browser and approved launches wake once")
    @MainActor
    func applicationOpenedRouting() async throws {
        let h = makeHarness()
        var attempts: [String] = []
        h.coordinator.raiseOpenedApplication = { name, scheme in
            attempts.append(name ?? scheme!)
            return attempts.count > 1
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func frame(_ id: Int) -> CapturedScreenFrame {
            CapturedScreenFrame(frameId: id, captureNtpMs: Int64(id), displayGeneration: 1,
                                geometry: Self.sampleDisplay, widthPx: 10, heightPx: 10, jpegData: Data([1]))
        }
        let chrome = "com.google.Chrome"
        for (index, app) in [chrome, "dev.test.Writer", "dev.test.Writer", "org.test.Other", "com.apple.Safari"].enumerated() {
            h.coordinator.frontmostBundleId = { app }
            h.capturer.emitFrame(frame(index + 1))
            let sent = await h.transport.waitForSentCount(index + 2)
            let payload = try #require(sent.last?.mediaFrameValue)
            #expect(payload.supportsApplicationOpened == true)
            #expect(payload.activeBrowser == [chrome, chrome, chrome, nil, "com.apple.Safari"][index])
        }
        h.transport.simulateServerEnvelope(.applicationOpened(appName: "Safari"))
        for (index, name) in ["Google Chrome", "Default Browser"].enumerated() {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: name, basisFrameId: 5 + index, basisCaptureNtpMs: 5, displayGeneration: 1,
                op: .ready, action: .authorizeOpen(appName: name)
            )))
            #expect(await h.transport.waitForSentCount(count + 1).last?.commandResultValue?.status == .ok)
            h.capturer.stubbedCaptureNowFrame = frame(6 + index)
            let notice = index == 0 ? ServerEnvelope.applicationOpened(appName: name) : .applicationOpened(urlScheme: "https")
            h.transport.simulateServerEnvelope(notice)
            h.transport.simulateServerEnvelope(notice)
            #expect(await h.transport.waitForSentCount(count + 2).last?.mediaFrameValue?.frameId == 6 + index)
        }
        #expect(attempts == ["Google Chrome", "Google Chrome", "https"])
    }

    @Test("openThenInspect stops waiting for the launched window after takeover", arguments: [false, true])
    @MainActor
    func openThenInspect(_ stop: Bool) async throws {
        let h = makeHarness()
        var attempts = 0
        h.coordinator.raiseOpenedApplication = { _, _ in
            attempts += 1
            return attempts == 2
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func frame(_ id: Int) -> CapturedScreenFrame {
            CapturedScreenFrame(frameId: id, captureNtpMs: Int64(id), displayGeneration: 1,
                                geometry: Self.sampleDisplay, widthPx: 10, heightPx: 10, jpegData: Data([1]))
        }
        h.capturer.emitFrame(frame(1))
        _ = await h.transport.waitForSentCount(2)
        h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "launch", basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1,
            op: .ready, action: .authorizeOpen(appName: "Maps")
        )))
        #expect(await h.transport.waitForSentCount(3).last?.commandResultValue?.status == .ok)
        #expect(attempts == 0)
        h.capturer.stubbedCaptureNowFrame = frame(2)
        h.transport.simulateServerEnvelope(.applicationOpened(appName: "Maps"))
        let deadline = ContinuousClock.now + .seconds(1)
        while attempts == 0 && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        #expect(attempts == 1)
        if stop {
            h.coordinator.emergencyStop()
            h.transport.simulateServerEnvelope(.applicationOpened(appName: "Maps"))
            try await Task.sleep(for: .milliseconds(130))
            #expect(attempts == 1)
        } else {
            #expect(await h.transport.waitForSentCount(4).last?.mediaFrameValue?.frameId == 2)
            #expect(attempts == 2)
        }
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("Concurrent launches consume matching authorizations once, in completion order, and ignore cancellations")
    @MainActor
    func applicationOpenedConcurrent() async throws {
        let h = makeHarness()
        var raised: [String] = []
        h.coordinator.raiseOpenedApplication = { name, _ in raised.append(name!); return true }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 1, captureNtpMs: 1, displayGeneration: 1, geometry: Self.sampleDisplay,
            widthPx: 10, heightPx: 10, jpegData: Data([1])
        ))
        _ = await h.transport.waitForSentCount(2)
        func authorize(_ name: String, _ op: DispatchOperation = .ready) {
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: name, basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1,
                op: op, action: .authorizeOpen(appName: name)
            )))
        }
        for name in ["Calendar", "Safari", "Notes"] { authorize(name) }
        let responses = await h.transport.waitForSentCount(5)
        #expect(responses.compactMap(\.commandResultValue).map(\.status) == [.ok, .ok, .ok])
        authorize("Calendar", .cancelled)
        for name in ["Calendar", "Notes", "Notes", "Safari"] {
            h.transport.simulateServerEnvelope(.applicationOpened(appName: name))
        }
        let deadline = ContinuousClock.now + .seconds(1)
        while raised.count < 2 && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(raised == ["Notes", "Safari"])
    }

    @Test("An occluded physical click returns stale, timestamps the raise, and requires a fresh image")
    @MainActor
    func clickStackRefresh() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func frame(_ id: Int) -> CapturedScreenFrame {
            CapturedScreenFrame(frameId: id, captureNtpMs: Int64(id), displayGeneration: 1,
                                geometry: Self.sampleDisplay, widthPx: 10, heightPx: 10, jpegData: Data([1]))
        }
        h.capturer.emitFrame(frame(1))
        _ = await h.transport.waitForSentCount(2)
        h.executor.nextError = DesktopActionExecutorError.targetOccluded
        h.capturer.stubbedCaptureNowFrame = frame(2)
        func click(_ id: String) {
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: id, basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1,
                op: .ready, action: .click(point: NormalizedPoint(x: 500, y: 500))
            )))
        }
        click("covered")
        let sent = await h.transport.waitForSentCount(4)
        let result = try #require(sent[2].commandResultValue)
        #expect(result.status == .skippedStale && result.detail == "target_occluded")
        #expect(result.actionCompletedAtNtpMs != nil)
        #expect(sent.last?.mediaFrameValue?.frameId == 2)
        click("retry")
        #expect(await h.transport.waitForSentCount(5).last?.commandResultValue?.status == .skippedStale)
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("keepUnfinished requires the capability, separate confirmation and never turns a deletion into a prompt")
    @MainActor
    func keepUnfinishedMemoryDrawer() async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        let menu = try #require(panel.orbView.menu)
        let manage = try #require(menu.item(withTitle: LauncherPresentation.label("管理本机记忆…", "Manage local memory…")))
        let path = "preferences/" + String(repeating: "一个很长的偏好名", count: 14) + "layout.md"
        func buttons() -> [NSButton] {
            panel.replyScrollView.documentView?.subviews.compactMap { $0 as? NSButton } ?? []
        }
        func press(_ name: String) throws {
            let button = try #require(buttons().first { $0.title == name })
            #expect(button.sendAction(button.action, to: button.target))
        }
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "old", modelLive: "live", modelCua: "cua"))
        try await Task.sleep(for: .milliseconds(20))
        #expect(manage.isHidden)
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "new", modelLive: "live", modelCua: "cua", features: ["memory-control"]))
        try await Task.sleep(for: .milliseconds(20))
        #expect(!manage.isHidden)
        #expect(h.transport.sentEnvelopes.count == 1)
        panel.recordTranscript(role: .assistant, text: "保留这条回复", isFinal: true)
        panel.setPromptText("草稿")
        menu.performActionForItem(at: menu.index(of: manage))
        #expect(await h.transport.waitForSentCount(2).last == .memoryControl(.init(action: .list)))
        h.transport.simulateServerEnvelope(.memoryResult(deleted: 0, notes: [path, "memory.md"]))
        try await Task.sleep(for: .milliseconds(20))
        #expect(panel.glassForm == .expanded && !panel.replyScrollView.isHidden)
        #expect(panel.dismissReplyButton.isHidden && panel.copyReplyButton.isHidden)
        let delete = try #require(buttons().first { $0.toolTip?.contains(path) == true })
        #expect(delete.sendAction(delete.action, to: delete.target))
        #expect(h.transport.sentEnvelopes.count == 2)
        let field = try #require(panel.replyScrollView.documentView?.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == path })
        let needed = try #require(field.cell?.cellSize(forBounds: CGRect(x: 0, y: 0, width: field.bounds.width, height: 800)))
        #expect(field.frame.height >= needed.height)
        try press(LauncherPresentation.label("确认删除", "Delete note"))
        #expect(await h.transport.waitForSentCount(3).last == .memoryControl(.init(action: .deleteNote, path: path)))
        panel.setGlassForm(.collapsed)
        menu.performActionForItem(at: menu.index(of: manage))
        #expect(buttons().map(\.title) == [LauncherPresentation.label("返回回复", "Back to replies")])
        h.transport.simulateServerEnvelope(.memoryResult(deleted: 1, notes: ["memory.md"]))
        try await Task.sleep(for: .milliseconds(20))
        #expect(!buttons().contains { $0.toolTip?.contains(path) == true })
        try press(LauncherPresentation.label("清理已结束任务", "Clear ended tasks"))
        #expect(h.transport.sentEnvelopes.count == 3)
        try press(LauncherPresentation.label("确认清理", "Confirm cleanup"))
        #expect(await h.transport.waitForSentCount(4).last == .memoryControl(.init(action: .clearCompleted)))
        h.transport.simulateServerEnvelope(.sessionError(code: "MEMORY_CONTROL_FAILED", message: "private detail"))
        try await Task.sleep(for: .milliseconds(20))
        #expect(h.coordinator.lastSessionErrorMessage == nil && h.coordinator.isConnected)
        try press(LauncherPresentation.label("返回回复", "Back to replies"))
        #expect(panel.replyScrollView.documentView === panel.replyTextView)
        #expect(panel.replyTextView.string.contains("保留这条回复") && panel.promptText == "草稿")
        #expect(h.transport.sentEnvelopes.count == 4)
        menu.performActionForItem(at: menu.index(of: manage))
        #expect(await h.transport.waitForSentCount(5).last == .memoryControl(.init(action: .list)))
        panel.setGlassForm(.orb)
        h.transport.simulateServerEnvelope(.memoryResult(deleted: 0, notes: [path]))
        try await Task.sleep(for: .milliseconds(20))
        #expect(panel.glassForm == .orb && panel.replyScrollView.documentView === panel.replyTextView)
        menu.performActionForItem(at: menu.index(of: manage))
        #expect(await h.transport.waitForSentCount(6).last == .memoryControl(.init(action: .list)))
        await h.coordinator.stopSession()
        #expect(manage.isHidden && panel.replyScrollView.documentView === panel.replyTextView)
    }

    @Test("practiceWithoutReset distinguishes gateway, Live and on-demand CUA without sending a practice turn")
    @MainActor
    func practiceWithoutResetLaunchStage() async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        var now = Duration.zero
        panel.presentationTime = { now }
        try await h.coordinator.startSession()
        #expect(!h.coordinator.isConnected)
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("网关已连接，等待实时模型", "Gateway connected · Waiting for Live"))
        now = .seconds(3)
        panel.setGlassForm(.orb)
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("仍在等待实时模型", "Still waiting for Live"))
        let guide = h.coordinator.permissionGuide
        guide.requestPractice(screen: true, accessibility: true)
        let skip = guide.practice.skip
        #expect(skip.sendAction(skip.action, to: skip.target))
        #expect(h.transport.sentEnvelopes.count == 1)
        #expect(!h.coordinator.isMicrophoneActive && h.executor.executedActions.isEmpty)
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "ready", modelLive: "live-one", modelCua: "cua-one"))
        try await Task.sleep(for: .milliseconds(25))
        let connected = LauncherPresentation.label("网关已连接 · 实时会话已建立", "Gateway connected · Live session established")
        #expect(h.coordinator.isConnected)
        #expect(panel.replyTextView.string.contains(connected))
        #expect(panel.replyTextView.string.contains(LauncherPresentation.label("执行模型按需调用", "CUA runs on demand")))
        #expect(panel.replyTextView.string.contains("live-one") && panel.replyTextView.string.contains("cua-one"))
        #expect(h.transport.sentEnvelopes.count == 1)
        guide.requestPractice(screen: true, accessibility: true)
        h.coordinator.submitTextPrompt("查看当前页面")
        #expect(!guide.practice.isVisible)
        #expect(await h.transport.waitForSentCount(2).last?.submittedText == "查看当前页面")
        await h.coordinator.stopSession()
        #expect(!panel.replyTextView.string.contains(connected))
    }

    @Test("practiceWithoutReset keeps a failed Live connection distinct from a gateway failure")
    @MainActor
    func practiceWithoutResetLiveFailure() async throws {
        let transport = MockWebSocketTransport()
        let coordinator = SessionCoordinator(
            companion: (URL(string: "ws://127.0.0.1:40001/v1/session")!, "fixture"),
            transportFactory: { transport }, voiceEngine: MockVoiceAudioController(),
            actionExecutor: MockDesktopActionExecutor(), screenCapturer: MockScreenCapturer(), installHardwareEventTap: false
        )
        try await coordinator.startSession()
        transport.simulateServerEnvelope(.sessionError(code: "LIVE_CONNECT_FAILED", message: "fixture detail"))
        transport.simulateUnexpectedDisconnect()
        try await Task.sleep(for: .milliseconds(40))
        #expect(!coordinator.isConnected)
        #expect(coordinator.launcherPanel.statusLabel.stringValue == LauncherPresentation.label(
            "实时模型连接失败，请在 AGH 测试连接", "Live connection failed. Test it in AGH."
        ))
        #expect(transport.sentEnvelopes.count == 1)
        await coordinator.shutdown()
    }

    @Test("Session handshake, frame forwarding, voice playback, and voice.interrupted flush")
    @MainActor
    func handshakeFrameForwardingAndVoiceInterruption() async throws {
        let h = makeHarness()
        defer { Task { @MainActor in await h.coordinator.stopSession() } }

        try await h.coordinator.startSession()
        #expect(h.transport.connectedURL?.absoluteString == "ws://127.0.0.1:8787/v1/session")
        #expect(h.capturer.isStarted)
        #expect(!h.coordinator.isConnected)
        #expect(h.coordinator.statusMessage == "Connecting…")

        let initialSent = await h.transport.waitForSentCount(1)
        #expect(initialSent.count == 1)
        guard case let .sessionStart(sessionId, display, _, _, singleWindow) = initialSent[0] else {
            Issue.record("Expected session.start as first client envelope")
            return
        }
        #expect(!sessionId.isEmpty)
        #expect(display == Self.sampleDisplay)
        #expect(singleWindow == false)

        // Emit a captured screen frame -> forwarded as media.frame.
        let jpegBytes = Data([0xFF, 0xD8, 0xFF, 0xD9])
        let frame1 = CapturedScreenFrame(
            frameId: 1,
            captureNtpMs: 1_700_000_000_100,
            displayGeneration: 1,
            geometry: Self.sampleDisplay,
            widthPx: 1440,
            heightPx: 900,
            jpegData: jpegBytes
        )
        h.capturer.emitFrame(frame1)

        let afterFrame = await h.transport.waitForSentCount(2)
        #expect(afterFrame.count >= 2)
        let sentAt = try #require(afterFrame[1].mediaFrameValue?.sentAtNtpMs)
        #expect(sentAt >= frame1.captureNtpMs)
        #expect(
            afterFrame[1].mediaFrameValue == MediaFramePayload(
                frameId: 1,
                captureNtpMs: 1_700_000_000_100,
                displayGeneration: 1,
                widthPx: 1440,
                heightPx: 900,
                jpegBase64: jpegBytes.base64EncodedString(),
                supportsApplicationOpened: true,
                sentAtNtpMs: sentAt
            )
        )

        // Server sends session.ready, voice.audio, then voice.interrupted.
        h.transport.simulateServerEnvelope(
            .sessionReady(sessionId: sessionId, modelLive: "gemini-4-live", modelCua: "gemini-4-hydrogen")
        )
        let samplePCM24 = Data([0x10, 0x20, 0x30, 0x40])
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: samplePCM24.base64EncodedString()))

        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        #expect(h.coordinator.isConnected)
        #expect(h.voice.enqueuedPlaybackChunks == [samplePCM24])

        h.transport.simulateServerEnvelope(.voiceInterrupted)
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        #expect(h.voice.flushCount == 1)
        #expect(h.voice.enqueuedPlaybackChunks.isEmpty)
    }

    @Test("Only played, marked audio acknowledges its original session")
    @MainActor
    func markedAudioPlaybackReceipts() async throws {
        let h = makeHarness()
        defer { Task { @MainActor in await h.coordinator.stopSession() } }
        try await h.coordinator.startSession()
        let pcm = "AQIDBA=="
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: pcm))
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: pcm, playbackId: "played"))
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: pcm, playbackId: "flushed"))
        let deadline = ContinuousClock.now + .seconds(2)
        while h.voice.enqueuedPlaybackChunks.count < 3 && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(h.transport.sentEnvelopes.count == 1)
        let played = try #require(h.voice.takeCompletion())
        played()
        #expect(await h.transport.waitForSentCount(2).last == .mediaPlayed(playbackId: "played"))
        h.transport.simulateServerEnvelope(.voiceInterrupted)
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: pcm, playbackId: "old-session"))
        while h.voice.flushCount == 0 && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        while h.voice.enqueuedPlaybackChunks.isEmpty && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let stale = try #require(h.voice.takeCompletion())
        #expect(h.voice.takeCompletion() == nil)
        await h.coordinator.stopSession()
        try await h.coordinator.startSession()
        stale()
        h.transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: pcm, playbackId: "current"))
        while h.voice.enqueuedPlaybackChunks.isEmpty && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let current = try #require(h.voice.takeCompletion())
        current()
        let sent = await h.transport.waitForSentCount(4)
        #expect(sent.compactMap { if case let .mediaPlayed(id) = $0 { id } else { nil } } == ["played", "current"])
    }

    @Test("Co-pilot platter + ink dispatches update DesktopAnnotationOverlay and emit command.result(.ok)")
    @MainActor
    func copilotPlatterAndInkAnnotations() async throws {
        let h = makeHarness()
        defer { Task { @MainActor in await h.coordinator.stopSession() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 5,
                captureNtpMs: 1_700_000_005_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        let platterDispatch = CommandDispatchPayload(
            commandId: "cmd_platter_1",
            basisFrameId: 5,
            basisCaptureNtpMs: 1_700_000_005_000,
            displayGeneration: 1,
            op: .ready,
            action: .platter(
                id: "plat_1",
                rect: NormalizedRect(x1: 100, y1: 100, x2: 380, y2: 240),
                title: "Export Guide",
                body: "Click [[sf:square.and.arrow.up]] in the top toolbar"
            )
        )
        let inkDispatch = CommandDispatchPayload(
            commandId: "cmd_ink_1",
            basisFrameId: 5,
            basisCaptureNtpMs: 1_700_000_005_000,
            displayGeneration: 1,
            op: .ready,
            action: .ink(
                id: "ink_1",
                tool: .pen,
                points: [
                    NormalizedPoint(x: 400, y: 120),
                    NormalizedPoint(x: 450, y: 140),
                    NormalizedPoint(x: 420, y: 180)
                ],
                colorHex: "#24A8FF",
                lineWidth: 4.0
            )
        )

        h.transport.simulateServerEnvelope(.commandDispatch(platterDispatch))
        h.transport.simulateServerEnvelope(.commandDispatch(inkDispatch))

        let sent = await h.transport.waitForSentCount(4)
        #expect(h.coordinator.annotationOverlay.activeAnnotationCount == 2)
        #expect(h.coordinator.annotationOverlay.activeAnnotationIDs == ["plat_1", "ink_1"])
        #expect(
            sent.contains(
                .commandResult(commandId: "cmd_platter_1", status: .ok, detail: nil, axSnapshot: nil)
            )
        )
        #expect(
            sent.contains(
                .commandResult(commandId: "cmd_ink_1", status: .ok, detail: nil, axSnapshot: nil)
            )
        )
    }

    @Test("Canvas dispatch uses board coordinates, sends listing details, and updates exclusion and focus snapshots")
    @MainActor
    func canvasDispatch() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        let display = DisplayGeometry(id: 2, originX: 16000, widthPoints: 1440, heightPoints: 900, scaleFactor: 2)
        let layout = MultiDisplayLayout(displays: [Self.sampleDisplay, display], activeDisplayID: display.id)
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 1, captureNtpMs: 1, displayGeneration: 1, geometry: display,
            widthPx: layout.compositeWidthPx, heightPx: layout.compositeHeightPx,
            jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9]), multiDisplayLayout: layout
        ))
        _ = await h.transport.waitForSentCount(2)
        func dispatch(_ id: String, _ action: DesktopAction) async throws -> CommandResultPayload {
            var count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: id, basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1, op: .ready, action: action
            )))
            var result: CommandResultPayload?
            repeat {
                let sent = await h.transport.waitForSentCount(count + 1)
                result = sent.compactMap(\.commandResultValue).first { $0.commandId == id }
                if sent.count == count { break }
                count = sent.count
            } while result == nil
            return try #require(result)
        }
        let rect = NormalizedRect(x1: 100, y1: 100, x2: 800, y2: 650)
        let opened = try await dispatch("open", .canvas(action: .open, canvasId: "a", title: "Board", rect: rect))
        #expect(opened.status == .ok)
        let panel = try #require(h.coordinator.canvasWindows.canvases["a"])
        let windowID = try #require(panel.excludedWindowID)
        #expect(h.coordinator.currentExcludedWindowIDs().contains(windowID))
        let point = NormalizedPoint(x: 500, y: 500)
        let local = DesktopAction.ink(id: "stroke", tool: .pen7, points: [point], speed: 2, canvasId: "a")
        _ = try await dispatch("ink", local)
        #expect(h.capturer.excludedWindowIDs.contains(windowID))
        #expect(panel.snapshotsByDisplayID[display.id]?.actionsByID["stroke"] == local)
        let dismiss = try #require(panel.dismissHitRectsInOverlay.first)
        let board = CoordinateMapper.toScreenRect(layout.projectCompositeRectToActiveDisplayLocal(rect), in: display)
        let content = panel.contentRect(forFrameRect: panel.frame)
        #expect(abs(content.minX - board.minX) <= 1)
        #expect(abs((NSScreen.screens.first!.frame.maxY - content.maxY) - board.minY) <= 1)
        let inside = CGPoint(x: board.minX + dismiss.midX, y: board.minY + dismiss.midY)
        #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        let result = try await dispatch("listed", .canvasList)
        #expect(result.detail?.contains("Board") == true && result.detail?.contains("stroke") == true)
        let conflict = try await dispatch("duplicate", .ink(id: "stroke", points: [point]))
        #expect(conflict.status == .error && conflict.detail?.contains("unique drawing IDs") == true)
        _ = try await dispatch("desktop", .ink(points: [point]))
        let expected = DesktopAction.ink(id: "desktop", points: [layout.projectCompositePointToActiveDisplayLocal(point)])
        #expect(h.coordinator.annotationOverlay.snapshotsByDisplayID[display.id]?.actionsByID["desktop"] == expected)
        _ = try await dispatch("close", .canvas(action: .close, canvasId: "a"))
        #expect(!h.capturer.excludedWindowIDs.contains(windowID))
        #expect(h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        let missing = try await dispatch("missing", local)
        #expect(missing.status == .error && h.coordinator.annotationOverlay.activeAnnotationIDs == ["desktop"])
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("Missing screen access keeps text connected across retries and skips one-off screenshots")
    @MainActor
    func missingScreenAccess() async throws {
        let transport = MockWebSocketTransport()
        let capturer = ScreenStreamCapturer(preflightScreenCapture: { false })
        let coordinator = SessionCoordinator(
            initialDisplayGeometry: Self.sampleDisplay, transportFactory: { transport },
            voiceEngine: MockVoiceAudioController(), actionExecutor: MockDesktopActionExecutor(),
            screenCapturer: capturer, installHardwareEventTap: false
        )
        for attempt in 1...2 {
            try await coordinator.startSession()
            #expect(coordinator.isScreenRecordingPermissionRequired == true)
            #expect(coordinator.statusMessage == "Screen Recording permission required")
            transport.simulateServerEnvelope(
                .sessionReady(sessionId: "s_\(attempt)", modelLive: "qwen3.8-omni-flash-realtime", modelCua: "deepseek-flash")
            )
            try await Task.sleep(for: .milliseconds(20), clock: .continuous)
            #expect(coordinator.statusMessage == "Screen Recording permission required")
            try coordinator.startMicrophoneCapture()
            #expect(coordinator.launcherPanel.statusLabel.stringValue == "Screen Recording permission required")
            coordinator.stopMicrophoneCapture(sendAudioEnd: false)
            #expect(coordinator.launcherPanel.statusLabel.stringValue == "Screen Recording permission required")
            #expect(await capturer.captureNow() == nil)
            coordinator.submitTextPrompt("Hello")
            let sent = await transport.waitForSentCount(attempt * 2)
            #expect(sent.last?.submittedText == "Hello")
            #expect(coordinator.launcherPanel.statusLabel.stringValue == "Screen Recording permission required")
            transport.simulateServerEnvelope(.sessionError(code: "LIVE_UPSTREAM_ERROR", message: "暂时断开"))
            transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "恢复", final: true))
            try await Task.sleep(for: .milliseconds(20))
            #expect(coordinator.launcherPanel.statusLabel.stringValue == "Screen Recording permission required")
        }
        await coordinator.shutdown()
    }

    @Test("An Accessibility grant retries only a missing input tap while screen capture is already active")
    @MainActor
    func accessibilityRecovery() async throws {
        let transport = MockWebSocketTransport()
        let capturer = MockScreenCapturer()
        let coordinator = SessionCoordinator(
            initialDisplayGeometry: Self.sampleDisplay, transportFactory: { transport },
            voiceEngine: MockVoiceAudioController(), actionExecutor: MockDesktopActionExecutor(),
            screenCapturer: capturer, installHardwareEventTap: true
        )
        var attempts = 0
        coordinator.startInputTap = { _ in
            attempts += 1
            return attempts == 2
        }
        try await coordinator.startSession()
        #expect(capturer.isStarted)
        #expect(attempts == 1)
        coordinator.permissionGuide.observePermissions(screen: true, accessibility: false)
        #expect(attempts == 1)
        coordinator.permissionGuide.observePermissions(screen: true, accessibility: true)
        coordinator.permissionGuide.observePermissions(screen: true, accessibility: true)
        #expect(attempts == 2)
        await coordinator.stopSession()
        try await coordinator.startSession()
        #expect(attempts == 3)
        await coordinator.shutdown()
        coordinator.permissionGuide.observePermissions(screen: true, accessibility: true)
        #expect(attempts == 3)
    }

    @Test("Clicks through a summoning or reversing launcher interrupt until its flight finishes")
    @MainActor
    func clickThroughDuringFlight() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let launcher = h.coordinator.launcherPanel
        let height = try #require(NSScreen.screens.first?.frame.maxY)
        launcher.alphaValue = 0
        launcher.ignoresMouseEvents = true
        launcher.showLauncher(focusPrompt: false)
        let inside = CGPoint(x: launcher.frame.midX, y: height - launcher.frame.midY)
        #expect(h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        launcher.hideLauncher()
        launcher.showLauncher(focusPrompt: false)
        #expect(h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        h.coordinator.composerFlight.finish()
        #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        launcher.hideLauncher()
        await h.coordinator.shutdown()
    }

    @Test("Visible launcher and overlay dismiss rects track movement and removal on the main actor")
    @MainActor
    func launcherAndDismissHitTesting() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        let launcher = h.coordinator.launcherPanel
        launcher.showLauncher(focusPrompt: false)
        let height = try #require(NSScreen.screens.first?.frame.maxY)
        let inside = CGPoint(x: launcher.frame.midX, y: height - launcher.frame.midY)
        #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: inside))
        launcher.setFrameOrigin(CGPoint(x: launcher.frame.minX, y: launcher.frame.minY - 140))
        let moved = CGPoint(x: launcher.frame.midX, y: height - launcher.frame.midY)
        #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: moved))
        launcher.hideLauncher()

        let overlay = h.coordinator.annotationOverlay
        overlay.orderFrontRegardless()
        overlay.apply(.label(id: "tip", point: NormalizedPoint(x: 300, y: 300), text: "Hi"), in: Self.sampleDisplay)
        let dismiss = try #require(overlay.dismissHitRectsInOverlay.first)
        let center = CGPoint(x: dismiss.midX, y: dismiss.midY)
        #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: center))
        #expect(!h.inputMonitor.isInQuietPeriod())
        overlay.dismissAnnotation(id: "tip")
        #expect(h.inputMonitor.recordMouseClickEvent(userData: 0, location: center))
        #expect(h.inputMonitor.recordMouseClickEvent(userData: 0, location: moved))
    }

    @MainActor
    @Test("moveExplanationCard ignores only the left drag that started on this handle", arguments: ["receipt", "platter", "cancel", "escape", "modified", "right"])
    func moveExplanationCard(_ scenario: String) async throws {
        let h = makeHarness()
        let c = h.coordinator
        let monitor = h.inputMonitor
        try await c.startSession()
        let overlay = c.annotationOverlay
        overlay.orderFrontRegardless()
        if scenario == "receipt" {
            overlay.showTaskReceipt(.init(kind: .info, text: "已选中"), anchor: CGRect(x: 150, y: 110, width: 200, height: 44))
        } else {
            overlay.apply(.platter(id: "tip", rect: .init(x1: 200, y1: 200, x2: 500, y2: 460),
                                   title: "下一步", body: "在这里输入"), in: Self.sampleDisplay)
        }
        let canvas = try #require(overlay.contentView)
        func buttons(in view: NSView) -> [NSButton] {
            if let button = view as? NSButton { return [button] }
            return view.subviews.flatMap(buttons)
        }
        let handle = buttons(in: canvas).first { $0.accessibilityLabel()?.contains("拖动") == true }
        #expect(handle != nil)
        if let handle {
            let bounds = canvas.convert(handle.bounds, from: handle)
            let point = CGPoint(x: bounds.midX, y: bounds.midY)
            overlay.updatePointerHover(atOverlayPoint: point)
            if scenario == "modified" || scenario == "right" {
                let button: MouseButton = scenario == "right" ? .right : .left
                #expect(monitor.recordMouseClickEvent(userData: 0, button: button, location: point, flags: scenario == "modified" ? .maskCommand : []))
                #expect(monitor.recordMouseDragEvent(userData: 0, button: button, location: point, deltaPoints: 3))
                await c.shutdown()
                return
            }
            #expect(!monitor.recordMouseClickEvent(userData: 0, location: point))
            var dragInterruptions = 0
            let outside = CGPoint(x: point.x + 140, y: point.y)
            for delta in [2.5, 3.5, 4, 140] {
                if monitor.recordMouseDragEvent(userData: 0, location: CGPoint(x: point.x + delta, y: point.y), deltaPoints: delta) {
                    dragInterruptions += 1
                }
            }
            #expect(dragInterruptions == 0)
            #expect(!monitor.isInQuietPeriod())
            if scenario == "cancel" { overlay.dismissAnnotation(id: "tip") }
            else if scenario == "escape" { #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: 53)) }
            else { _ = monitor.recordMouseClickEvent(userData: 0, isDown: false, location: outside) }
            let outsideInterruptions = monitor.recordMouseDragEvent(userData: 0, location: outside, deltaPoints: 4) ? 1 : 0
            #expect(outsideInterruptions == 1)
            #expect(monitor.isInQuietPeriod())
        }
        await c.shutdown()
    }

    @MainActor
    @Test("An old ink label cannot play into the next task, and completed drawings survive",
          arguments: ["current", "other display", "replace"])
    func switchDuringInkPlayback(_ scenario: String) async throws {
        let h = makeHarness()
        let c = h.coordinator
        let panel = c.annotationOverlay
        panel.reduceMotion = { false }
        try await c.startSession()
        func start(_ id: Int) async {
            let task = TaskView(runId: id, revision: 1, phase: .acting, activity: .edit)
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "讲解", task: task))
            let deadline = ContinuousClock.now + .seconds(1)
            while c.taskView?.runId != id && ContinuousClock.now < deadline { await Task.yield() }
            #expect(c.taskView?.runId == id)
        }
        await start(1)
        let display = Self.sampleDisplay
        let point = NormalizedPoint(x: 300, y: 300)
        panel.orderFrontRegardless()
        panel.apply(.label(id: "saved", point: point, text: "已完成"), in: display)
        if scenario == "replace" { panel.apply(.label(id: "explanation", point: point, text: "旧标题"), in: display) }
        panel.apply(.ink(id: "stroke", points: [point, .init(x: 400, y: 400)], speed: 1), in: display)
        panel.apply(.ink(id: "old", tool: .text1, points: [point], text: "上个任务"), in: display)
        panel.apply(.label(id: "explanation", point: point, text: "旧说明"), in: display)
        panel.apply(.ink(id: "later", points: [point]), in: display)
        #expect(panel.activeAnnotationIDs.contains("old"))
        if scenario == "other display" {
            panel.attachToDisplay(.init(id: 3, originX: -1700, widthPoints: 1400, heightPoints: 900, scaleFactor: 1))
        }
        await start(2)
        if scenario == "other display" { panel.attachToDisplay(display) }
        #expect(panel.activeAnnotationIDs == ["saved", "stroke"])
        #expect(panel.snapshotsByDisplayID[display.id]?.actionsByID["old"] == nil)
        await c.shutdown()
    }

    @Test("Human interruption synchronously releases held inputs, sends input.nack, and rejects pre-interruption click as skipped_stale")
    @MainActor
    func humanInterruptionAndStaleCommandRejection() async throws {
        let h = makeHarness(
            quietConfig: QuietPeriodConfiguration(
                pointerSeconds: 0.01,
                keyboardSeconds: 0.01,
                clickSeconds: 0.01,
                escapeSeconds: 0.01
            )
        )
        defer { Task { @MainActor in await h.coordinator.stopSession() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 10,
                captureNtpMs: 1_700_000_010_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // Simulate genuine physical pointer move (userData == 0).
        let triggered = h.inputMonitor.recordObservedEvent(
            userData: 0,
            scope: .pointer,
            deltaPoints: 32.0
        )
        #expect(triggered)
        // Emergency release MUST happen synchronously inside the callback.
        #expect(h.executor.emergencyReleaseCount == 1)

        // Immediately dispatch a pre-interruption click stamped with basisFrameId = 10.
        let staleClick = CommandDispatchPayload(
            commandId: "cmd_stale_click",
            basisFrameId: 10,
            basisCaptureNtpMs: 1_700_000_010_000,
            displayGeneration: 1,
            op: .ready,
            action: .click(point: NormalizedPoint(x: 500, y: 500), button: .left)
        )
        h.transport.simulateServerEnvelope(.commandDispatch(staleClick))

        let sent = await h.transport.waitForSentCount(4)
        #expect(h.executor.executedActions.isEmpty)

        // Verify input.nack(revision: 1, scope: .pointer, latestValidFrameId: 11) was sent.
        let hasExpectedNack = sent.contains { env in
            if case let .inputNack(revision, scope, _, latestValidFrameId) = env {
                return revision == 1 && scope == .pointer && latestValidFrameId == 11
            }
            return false
        }
        #expect(hasExpectedNack)

        // Verify stale click was rejected with skipped_stale.
        let hasSkippedStale = sent.contains { env in
            if case let .commandResult(commandId, status, _, _) = env {
                return commandId == "cmd_stale_click" && status == .skippedStale
            }
            return false
        }
        #expect(hasSkippedStale)

        // Wait past the 10ms quiet period, emit fresh post-NACK frame 11, and verify fresh click executes.
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 11,
                captureNtpMs: 1_700_000_011_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(5)

        let freshClick = CommandDispatchPayload(
            commandId: "cmd_fresh_click",
            basisFrameId: 11,
            basisCaptureNtpMs: 1_700_000_011_000,
            displayGeneration: 1,
            op: .ready,
            action: .click(point: NormalizedPoint(x: 500, y: 500), button: .left)
        )
        h.transport.simulateServerEnvelope(.commandDispatch(freshClick))

        let afterFresh = await h.transport.waitForSentCount(6)
        #expect(h.executor.executedActions == [.click(point: NormalizedPoint(x: 500, y: 500), button: .left)])
        let result = try #require(afterFresh.compactMap(\.commandResultValue).first { $0.commandId == "cmd_fresh_click" })
        #expect(result.status == .ok && result.detail == nil && result.axSnapshot == nil && result.actionCompletedAtNtpMs != nil)
    }

    @Test("Confirm dispatch presents pill, emits confirm.decision on approval/Escape, and dismisses silently on op: .cancelled")
    @MainActor
    func confirmDispatchApprovalEscapeAndServerCancellation() async throws {
        let h = makeHarness()
        defer { Task { @MainActor in await h.coordinator.stopSession() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 20,
                captureNtpMs: 1_700_000_020_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // 1. Confirm dispatch -> Approve -> confirm.decision(approved: true)
        let confirm1 = CommandDispatchPayload(
            commandId: "cmd_confirm_1",
            basisFrameId: 20,
            basisCaptureNtpMs: 1_700_000_020_000,
            displayGeneration: 1,
            op: .ready,
            action: .confirm(
                confirmId: "cfm_approve",
                point: NormalizedPoint(x: 600, y: 400),
                title: "Send email?",
                timeoutMs: 10_000
            )
        )
        h.transport.simulateServerEnvelope(.commandDispatch(confirm1))
        try await h.expectConfirmation("cfm_approve")

        h.coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        let afterApprove = await h.transport.waitForSentCount(3)
        #expect(afterApprove.contains(.confirmDecision(confirmId: "cfm_approve", approved: true)))
        #expect(h.coordinator.cursorPanel.activeConfirmationID == nil)

        // 2. Confirm dispatch -> op: .cancelled from gateway -> dismisses pill without duplicate confirm.decision
        let confirm2Ready = CommandDispatchPayload(
            commandId: "cmd_confirm_2",
            basisFrameId: 20,
            basisCaptureNtpMs: 1_700_000_020_000,
            displayGeneration: 1,
            op: .ready,
            action: .confirm(
                confirmId: "cfm_cancel_by_server",
                point: NormalizedPoint(x: 600, y: 400),
                title: "Delete file?",
                timeoutMs: 10_000
            )
        )
        h.transport.simulateServerEnvelope(.commandDispatch(confirm2Ready))
        try await h.expectConfirmation("cfm_cancel_by_server")

        let confirm2Cancelled = CommandDispatchPayload(
            commandId: "cmd_confirm_2",
            basisFrameId: 20,
            basisCaptureNtpMs: 1_700_000_020_000,
            displayGeneration: 1,
            op: .cancelled,
            action: confirm2Ready.action
        )
        h.transport.simulateServerEnvelope(.commandDispatch(confirm2Cancelled))
        try await h.expectConfirmation(nil)
        let decisionsForCancelled = h.transport.sentEnvelopes.filter {
            if case let .confirmDecision(cid, _) = $0 { return cid == "cfm_cancel_by_server" }
            return false
        }
        #expect(decisionsForCancelled.isEmpty)

        // 3. Confirm dispatch -> Physical Escape key -> flushes audio, resolves confirm false, and sends input.nack(.escape)
        let confirm3 = CommandDispatchPayload(
            commandId: "cmd_confirm_3",
            basisFrameId: 20,
            basisCaptureNtpMs: 1_700_000_020_000,
            displayGeneration: 1,
            op: .ready,
            action: .confirm(
                confirmId: "cfm_escape",
                point: NormalizedPoint(x: 600, y: 400),
                title: "Format disk?",
                timeoutMs: 10_000
            )
        )
        h.transport.simulateServerEnvelope(.commandDispatch(confirm3))
        try await h.expectConfirmation("cfm_escape")

        _ = h.inputMonitor.recordKeyDownEvent(
            userData: 0,
            keyCode: PhysicalInputMonitor.escapeKeyCode
        )
        let afterEscape = await h.transport.waitForSentCount(5)
        #expect(h.voice.flushCount >= 1)
        #expect(h.coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(afterEscape.contains(.confirmDecision(confirmId: "cfm_escape", approved: false)))
        let hasEscapeNack = afterEscape.contains {
            if case let .inputNack(_, scope, _, _) = $0 { return scope == .escape }
            return false
        }
        #expect(hasEscapeNack)
    }

    @Test("Click errors and inspect reticles are projected against the active large view")
    @MainActor
    func clickPreflightAndReticle() async throws {
        let h = makeHarness()
        let second = DisplayGeometry(id: 2, originX: -1001, originY: 0, widthPoints: 1001, heightPoints: 1001, scaleFactor: 1)
        let layout = MultiDisplayLayout(displays: [Self.sampleDisplay, second], activeDisplayID: 2, isPeekingDisplay: true)
        let center = CGPoint(x: -501, y: 500)
        let point = layout.activeDisplayCGPointToCompositeNormalized(center)
        h.capturer.reticle = { local, display, generation in
            #expect(layout.classifyNormalizedPoint(point) == .largeView(localNormalized: local))
            #expect(display == second && generation == 3)
            return Data([1, 2, 3])
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 10, captureNtpMs: 1, displayGeneration: 3, geometry: second,
            widthPx: 1000, heightPx: 1132, jpegData: Data([1]), multiDisplayLayout: layout
        ))
        _ = await h.transport.waitForSentCount(2)
        func run(_ action: DesktopAction) async throws -> CommandResultPayload {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "preflight-\(count)", basisFrameId: 10, basisCaptureNtpMs: 1, displayGeneration: 3,
                op: .ready, action: action
            )))
            let sent = await h.transport.waitForSentCount(count + 1)
            return try #require(sent.last?.commandResultValue)
        }
        h.executor.nextError = AXWindowInspector.ClickIssue.disabled
        let disabled = try await run(.click(point: point))
        #expect(disabled.status == .error && disabled.detail == "target_disabled")
        h.executor.nextError = AXWindowInspector.ClickIssue.nearby(center)
        let suggestion = try await run(.click(point: point))
        #expect(suggestion.status == .error && suggestion.detail == "target_nearby \(point.x) \(point.y)")
        #expect(h.executor.executedActions.isEmpty)
        let crop = try await run(.inspect(point: point))
        #expect(crop.status == .ok && crop.reticleJpegBase64 == "AQID" && crop.axSnapshot != nil)
        let tile = try await run(.inspect(point: layout.thumbnails[0].normalizedCenter))
        #expect(tile.reticleJpegBase64 == nil)
        #expect(try await run(.inspect).reticleJpegBase64 == nil)
    }

    @Test("An inspect cannot disclose a selection from another app or a private window")
    @MainActor
    func secureSelectionNeverReturned() async throws {
        let h = makeHarness()
        h.coordinator.frontmostBundleId = { "dev.test.Editor" }
        h.coordinator.referenceWindow = { (42, 77, CGRect(x: 0, y: 0, width: 1440, height: 900)) }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 42, captureNtpMs: 42, displayGeneration: 3, geometry: Self.sampleDisplay,
            widthPx: 1440, heightPx: 900, jpegData: Data([1])
        ))
        _ = await h.transport.waitForSentCount(2)
        let action = try JSONDecoder().decode(
            DesktopAction.self, from: Data(#"{"kind":"inspect","includeUserReference":true}"#.utf8)
        )
        for (owner, name, selected) in [
            ("other.app", "Report", "private"), ("dev.test.Editor", "Incognito", "private"),
            ("dev.test.Editor", "Report", "first"), ("dev.test.Editor", "Report", "second")
        ] {
            h.coordinator.axInspectorWithBaseline = { _, _, _, _ in
                #expect(AXWindowInspector.userReference?.kind == "selection")
                return ("[unchanged]\nSelected text: ```\n\(selected)\n```", "TREE:\nAXWindow", name, owner, [])
            }
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "解释我选中的这段", final: true))
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "ref-\(count)", basisFrameId: 42, basisCaptureNtpMs: 42, displayGeneration: 3,
                op: .ready, intent: "selection", action: action
            )))
            let sent = await h.transport.waitForSentCount(count + 1)
            let result = try #require(sent.last?.commandResultValue)
            if selected == "private" {
                #expect(result.axSnapshot == nil && result.axControls == nil)
            } else {
                #expect(result.axSnapshot == "[unchanged]\nSelected text: ```\n\(selected)\n```")
            }
            #expect(result.userPoint == nil)
        }
    }

    @Test("The first voice sample and pre-editor point are distinct from the AI cursor and launcher")
    @MainActor
    func ignorePointerOverLauncher() async throws {
        let h = makeHarness()
        let display = DisplayGeometry(id: 2, originX: -1000, originY: 0, widthPoints: 1000, heightPoints: 800, scaleFactor: 1)
        let layout = MultiDisplayLayout(displays: [Self.sampleDisplay, display], activeDisplayID: 2, mouseDisplayID: 2)
        let desktop = CGPoint(x: -715, y: 400)
        let expected = layout.activeDisplayCGPointToCompositeNormalized(desktop)
        let window = CGRect(x: -1000, y: 0, width: 1000, height: 800)
        var samples = 0
        h.coordinator.frontmostBundleId = { "dev.test.Editor" }
        h.coordinator.referenceWindow = { (42, 77, window) }
        h.coordinator.isTopmost = { pid, point, id in pid == 42 && point == desktop && id == 77 }
        h.coordinator.userPointer = { samples += 1; return desktop }
        h.coordinator.axInspectorWithBaseline = { _, _, _, _ in
            ("[unchanged]", "TREE:\nAXWindow", "report", "dev.test.Editor", [])
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 42, captureNtpMs: 42, displayGeneration: 3, geometry: display,
            widthPx: 1000, heightPx: 932, jpegData: Data([1]), multiDisplayLayout: layout
        ))
        _ = await h.transport.waitForSentCount(2)
        func inspect(_ include: Bool = true) async throws -> CommandResultPayload {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "pointer-\(count)", basisFrameId: 42, basisCaptureNtpMs: 42, displayGeneration: 3,
                op: .ready, intent: include ? "pointer" : nil, action: .inspect(includeUserReference: include)
            )))
            let sent = await h.transport.waitForSentCount(count + 1)
            return try #require(sent.last?.commandResultValue)
        }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标", final: false))
        #expect(try await inspect(false).userPoint == nil)
        h.coordinator.userPointer = { samples += 1; return .zero }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的这个是什么", final: true))
        #expect(try await inspect().userPoint == expected)
        #expect(samples == 1)
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的这个是什么", final: true))
        #expect(try await inspect().userPoint == nil)
        #expect(samples == 2)
        h.coordinator.userPointer = { desktop }
        h.coordinator.launcherPanel.onPromptFocus?()
        h.coordinator.userPointer = { .zero }
        h.coordinator.submitTextPrompt("我鼠标指的这个是什么")
        _ = await h.transport.waitForSentCount(6)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle))
        h.transport.simulateServerEnvelope(.voiceInterrupted)
        #expect(try await inspect().userPoint == expected)
        h.coordinator.referenceWindow = { (42, 78, window) }
        #expect(try await inspect().userPoint == nil)
        h.coordinator.referenceWindow = { (42, 77, window) }
        h.coordinator.userPointer = { desktop }
        h.coordinator.isTopmost = { _, _, _ in false }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标", final: false))
        #expect(try await inspect(false).userPoint == nil)
        h.coordinator.isTopmost = { _, _, _ in true }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的这个是什么", final: true))
        #expect(try await inspect().userPoint == nil)
        h.coordinator.userPointer = { CGPoint(x: -200, y: 400) }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的", final: false))
        #expect(try await inspect(false).userPoint == nil)
        h.transport.simulateServerEnvelope(.voiceInterrupted)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle))
        #expect(try await inspect().userPoint == nil)
        h.coordinator.userPointer = { desktop }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的这个是什么", final: true))
        #expect(try await inspect().userPoint == expected)
        h.transport.simulateServerEnvelope(.voiceInterrupted)
        #expect(try await inspect().userPoint == nil)
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标", final: false))
        #expect(try await inspect(false).userPoint == nil)
        h.coordinator.applicationActivated(pid: 43)
        h.coordinator.referenceWindow = { (43, 78, window) }
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "我鼠标指的这个是什么", final: true))
        #expect(try await inspect().userPoint == nil)
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("referenceAfterSwitch keeps each speech-time point and drops late finals across A to B to A")
    @MainActor
    func referenceAfterSwitch() async throws {
        let h = makeHarness()
        let a = DisplayGeometry(id: 1, originX: -2200, originY: 0, widthPoints: 1200, heightPoints: 900, scaleFactor: 2)
        let b = DisplayGeometry(id: 2, originX: -1000, originY: 0, widthPoints: 1000, heightPoints: 800, scaleFactor: 1)
        let window = CGRect(x: -2200, y: 0, width: 2200, height: 800)
        let first = CGPoint(x: -1970, y: 220)
        let second = CGPoint(x: -345, y: 456)
        let last = CGPoint(x: -1400, y: 550)
        var samples: [CGPoint] = []
        h.coordinator.frontmostBundleId = { "dev.test.Editor" }
        h.coordinator.referenceWindow = { (42, 77, window) }
        h.coordinator.isTopmost = { _, _, _ in true }
        func point(at location: CGPoint) {
            h.coordinator.userPointer = { samples.append(location); return location }
        }
        point(at: first)
        h.coordinator.axInspectorWithBaseline = { _, _, _, _ in
            ("[unchanged]", "TREE:\nAXWindow", "same-window", "dev.test.Editor", [])
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func show(_ display: DisplayGeometry, _ id: Int) async -> MultiDisplayLayout {
            let layout = MultiDisplayLayout(displays: [a, b], activeDisplayID: display.id, mouseDisplayID: display.id)
            let count = h.transport.sentEnvelopes.count
            h.capturer.emitFrame(CapturedScreenFrame(frameId: id, captureNtpMs: Int64(id), displayGeneration: id,
                geometry: display, widthPx: 1200, heightPx: 1000, jpegData: Data([1]), multiDisplayLayout: layout))
            #expect(await h.transport.waitForSentCount(count + 1).last?.mediaFrameValue?.frameId == id)
            return layout
        }
        func say(_ final: Bool) {
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: final ? "这里是什么" : "这里", final: final))
        }
        func inspect(_ id: Int) async throws -> CommandResultPayload {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "here-\(count)", basisFrameId: id, basisCaptureNtpMs: Int64(id), displayGeneration: id,
                op: .ready, intent: "here", action: .inspect(includeUserReference: true)
            )))
            return try #require(await h.transport.waitForSentCount(count + 1).last?.commandResultValue)
        }
        let left = await show(a, 1)
        say(false)
        #expect(try await inspect(1).userPoint == left.activeDisplayCGPointToCompositeNormalized(first))
        point(at: second)
        let right = await show(b, 2)
        say(true)
        #expect(try await inspect(2).status == .skippedStale)
        say(false)
        #expect(try await inspect(2).userPoint == right.activeDisplayCGPointToCompositeNormalized(second))
        point(at: last)
        say(true)
        #expect(try await inspect(2).userPoint == right.activeDisplayCGPointToCompositeNormalized(second))
        _ = await show(a, 3)
        #expect(try await inspect(3).status == .skippedStale)
        say(true)
        #expect(try await inspect(3).userPoint == left.activeDisplayCGPointToCompositeNormalized(last))
        #expect(samples == [first, second, last])
        #expect(h.executor.executedActions.isEmpty)
    }

    @Test("Every inspect carries a fresh local AX control list independent of the incremental text")
    @MainActor
    func inspectAXControlsWire() async throws {
        let h = makeHarness()
        h.coordinator.frontmostBundleId = { "dev.test.Editor" }
        h.coordinator.axInspectorWithBaseline = { previous, _, display, layout in
            var buttons = (0..<10).map { RawAXNode(role: "AXButton", title: "Save \($0)", identifier: "\($0)") }
            if previous != nil { buttons.removeLast() }
            let tree = AXWindowInspector.projectRawWindowTree(
                RawAXNode(role: "AXWindow", children: buttons),
                elementFramesByIdentifier: Dictionary(uniqueKeysWithValues: (0..<10).map {
                    ("\($0)", CGRect(x: 100, y: 50 * $0, width: 90, height: 32))
                }),
                targetDisplay: display, multiDisplayLayout: layout, previousSnapshot: previous
            )
            return (tree.wireOutput, tree.newTreeBaseline, "42:Private window", "dev.test.Editor", tree.controls)
        }
        try await h.coordinator.startSession()
        defer { Task { @MainActor in await h.coordinator.shutdown() } }
        func inspect(_ action: DesktopAction = .inspect) async throws -> CommandResultPayload {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "inspect-\(count)", basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 3,
                op: .ready, action: action
            )))
            let sent = await h.transport.waitForSentCount(count + 1)
            let envelope = try #require(sent.last)
            let data = try JSONEncoder().encode(envelope)
            let decoded = try JSONDecoder().decode(ClientEnvelope.self, from: data)
            #expect(decoded == envelope)
            return try #require(decoded.commandResultValue)
        }

        _ = await h.transport.waitForSentCount(1)
        #expect(try await inspect().axControls == nil)
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 42, captureNtpMs: 42, displayGeneration: 3, geometry: Self.sampleDisplay,
            widthPx: 1440, heightPx: 900, jpegData: Data([1])
        ))
        _ = await h.transport.waitForSentCount(3)
        let local = try JSONDecoder().decode(DesktopAction.self, from: Data(#"{"kind":"inspect","localOnly":true}"#.utf8))
        #expect(try JSONDecoder().decode(DesktopAction.self, from: JSONEncoder().encode(local)) == local)
        let automatic = try await inspect(local)
        let first = try await inspect()
        #expect(automatic.axSnapshot == first.axSnapshot && automatic.axControls == first.axControls)
        let diff = try await inspect()
        let latest = try await inspect(local)
        #expect(latest.axSnapshot?.hasPrefix("TREE:\n") == true)
        #expect(latest.axSnapshot?.contains("Save 9") == false)
        let unchanged = try await inspect()
        #expect(first.axSnapshot?.hasPrefix("TREE:\n") == true)
        #expect(diff.axSnapshot?.hasPrefix("DIFF:\n") == true)
        #expect(unchanged.axSnapshot == "[unchanged]")
        #expect(first.axControls?.controls.count == 10)
        let current = try #require(diff.axControls)
        #expect(current.frameId == 42 && current.displayGeneration == 3 && current.activeDisplayId == 1)
        #expect(current.bundleId == "dev.test.Editor")
        #expect(current.lineageId == first.axControls?.lineageId && !current.lineageId.contains("Private"))
        #expect(current.controls.map(\.title) == (0..<9).map { "Save \($0)" })
        #expect(unchanged.axControls == current)

        h.coordinator.frontmostBundleId = { "dev.test.Other" }
        #expect(try await inspect().axControls == nil)
        h.coordinator.frontmostBundleId = { nil }
        h.coordinator.axInspectorWithBaseline = { _, _, _, _ in
            ("TREE:\nAXWindow", "TREE:\nAXWindow", "new", nil, [])
        }
        let empty = try await inspect()
        #expect(empty.axControls?.controls == [] && empty.axControls?.lineageId != current.lineageId)
        h.coordinator.axInspectorWithBaseline = { previous, lineage, _, _ in
            ("[no_window_on_display]", previous ?? "", lineage, nil, nil)
        }
        #expect(try await inspect().axControls == nil)

        let release = DispatchSemaphore(value: 0)
        h.coordinator.axInspectorWithBaseline = { [capturer = h.capturer] _, _, display, _ in
            capturer.emitFrame(CapturedScreenFrame(
                frameId: 43, captureNtpMs: 43, displayGeneration: 3, geometry: display,
                widthPx: 1440, heightPx: 900, jpegData: Data([1])
            ))
            _ = release.wait(timeout: .now() + 3)
            return ("[unchanged]", "TREE:\nAXWindow", "new", nil, current.controls)
        }
        let count = h.transport.sentEnvelopes.count
        h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "slow", basisFrameId: 42, basisCaptureNtpMs: 42, displayGeneration: 3,
            op: .ready, action: .inspect
        )))
        let frame = await h.transport.waitForSentCount(count + 1)
        release.signal()
        #expect(frame.last?.mediaFrameValue?.frameId == 43)
        let sent = await h.transport.waitForSentCount(count + 2)
        let stale = try #require(sent.last?.commandResultValue)
        #expect(stale.axSnapshot == "[unchanged]" && stale.axControls == nil)
    }

    @Test("Inspect advances baseline across DIFF: turns so subsequent unchanged inspect yields [unchanged], and SafetyGuard blocks sensitive context")
    @MainActor
    func inspectBaselineAndSafetyBlock() async throws {
        let rootTurn1 = RawAXNode(
            role: "AXWindow",
            title: "Safari",
            children: [
                RawAXNode(role: "AXButton", title: "Share", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "Reload", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "Back", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "Forward", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "Sidebar", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "Bookmarks", actions: ["AXPress"]),
                RawAXNode(role: "AXButton", title: "History", actions: ["AXPress"])
            ]
        )
        var rootTurn2 = rootTurn1
        rootTurn2.children.append(RawAXNode(role: "AXStaticText", title: "Copied"))

        final class BaselineRecorder: @unchecked Sendable {
            private let lock = NSLock()
            var seenBaselines: [String?] = []
            let turn1: RawAXNode
            let turn2: RawAXNode

            init(turn1: RawAXNode, turn2: RawAXNode) {
                self.turn1 = turn1
                self.turn2 = turn2
            }

            func inspectWithBaseline(_ previous: String?) -> (wireOutput: String, newTreeBaseline: String) {
                lock.lock()
                seenBaselines.append(previous)
                let callIndex = seenBaselines.count
                lock.unlock()

                let node = (callIndex == 1) ? turn1 : turn2
                return AXTreePruner.pruneAndRenderWithBaseline(node, previousSnapshot: previous)
            }
        }

        let recorder = BaselineRecorder(turn1: rootTurn1, turn2: rootTurn2)
        let transport = MockWebSocketTransport()
        let voice = MockVoiceAudioController()
        let executor = MockDesktopActionExecutor()
        let capturer = MockScreenCapturer()
        let inputMonitor = PhysicalInputMonitor()
        let inspectSuiteName = "dev.skypilot.tests.inspect.\(UUID().uuidString)"
        let isolatedInspectDefaults = UserDefaults(suiteName: inspectSuiteName) ?? .standard
        defer { isolatedInspectDefaults.removePersistentDomain(forName: inspectSuiteName) }

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            userDefaults: isolatedInspectDefaults,
            inputMonitor: inputMonitor,
            safetyEvaluator: ClosureSafetyEvaluator { action, _ in
                if case .type = action {
                    return .block(reason: "macOS Secure Input is active")
                }
                return .allow
            },
            axInspectorWithBaseline: { recorder.inspectWithBaseline($0) },
            installHardwareEventTap: false
        )
        defer { Task { @MainActor in await coordinator.shutdown() } }

        try await coordinator.startSession()
        capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 3,
                captureNtpMs: 1_700_000_003_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await transport.waitForSentCount(2)

        // Turn 1: nil baseline -> wireOutput is TREE:...
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_inspect_1",
                    basisFrameId: 3,
                    basisCaptureNtpMs: 1_700_000_003_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .inspect
                )
            )
        )
        _ = await transport.waitForSentCount(3)

        // Turn 2: small addition -> wireOutput is DIFF:..., AND baseline advances to Turn 2's full TREE:!
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_inspect_2",
                    basisFrameId: 3,
                    basisCaptureNtpMs: 1_700_000_003_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .inspect
                )
            )
        )
        _ = await transport.waitForSentCount(4)

        // Turn 3: no UI change since Turn 2 -> wireOutput MUST be "[unchanged]" instead of repeating DIFF:!
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_inspect_3",
                    basisFrameId: 3,
                    basisCaptureNtpMs: 1_700_000_003_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .inspect
                )
            )
        )
        let sentAfterInspects = await transport.waitForSentCount(5)

        #expect(recorder.seenBaselines.count == 3)
        #expect(recorder.seenBaselines[0] == nil)
        #expect(recorder.seenBaselines[1]?.hasPrefix("TREE:\n") == true)
        #expect(recorder.seenBaselines[2]?.contains("Copied") == true)

        let turn2DiffSent = sentAfterInspects.contains {
            if case let .commandResult(cid, .ok, _, snap) = $0 {
                return cid == "cmd_inspect_2" && snap?.hasPrefix("DIFF:\n") == true
            }
            return false
        }
        let turn3UnchangedSent = sentAfterInspects.contains {
            if case let .commandResult(cid, .ok, _, snap) = $0 {
                return cid == "cmd_inspect_3" && snap == "[unchanged]"
            }
            return false
        }
        #expect(turn2DiffSent)
        #expect(turn3UnchangedSent)

        // Blocked safety action -> replies blocked_safety without calling actionExecutor.
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_blocked_type",
                    basisFrameId: 3,
                    basisCaptureNtpMs: 1_700_000_003_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .type(text: "hunter2", point: nil, pressEnter: true, clearFirst: false)
                )
            )
        )
        let afterBlock = await transport.waitForSentCount(6)
        #expect(executor.executedActions.isEmpty)
        #expect(
            afterBlock.contains(
                .commandResult(
                    commandId: "cmd_blocked_type",
                    status: .blockedSafety,
                    detail: "macOS Secure Input is active",
                    axSnapshot: nil
                )
            )
        )
    }

    @Test("Local requireConfirm gate, microphone PCM16 streaming, text prompt input, and dynamic excludedWindowIDs sync")
    @MainActor
    func localSafetyConfirmVoiceStreamingAndExcludedWindowsSync() async throws {
        let h = makeHarness(
            safetyDecisionProvider: { action, _ in
                if case .hotkey = action {
                    return .requireConfirm(reason: "Destructive hotkey: Cmd+Q")
                }
                return .allow
            }
        )
        defer { Task { @MainActor in await h.coordinator.shutdown() } }

        try await h.coordinator.startSession()
        h.coordinator.showLauncher()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 30,
                captureNtpMs: 1_700_000_030_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // Prompt submission from LauncherPanel emits input.text while session is live.
        h.coordinator.launcherPanel.promptTextField.stringValue = "Summarize this window"
        h.coordinator.launcherPanel.submitCurrentPrompt()
        let afterPrompt = await h.transport.waitForSentCount(3)
        #expect(afterPrompt.contains { $0.submittedText == "Summarize this window" })

        // Microphone capture forwards 16kHz PCM16 chunks -> media.audio, and mute sends media.audio_end.
        try h.coordinator.startMicrophoneCapture()
        #expect(h.coordinator.isMicrophoneActive)
        let micChunk = Data(repeating: 0x2A, count: 3_200)
        h.voice.simulateCapturedChunk(micChunk, level: 0.64)
        let afterAudio = await h.transport.waitForSentCount(4)
        #expect(
            afterAudio.contains(
                .mediaAudio(pcm16Base64: micChunk.base64EncodedString(), sampleRate: 16_000)
            )
        )
        #expect(abs(h.coordinator.launcherPanel.orbView.speechLevel - 0.64) < 1e-4)

        h.coordinator.stopMicrophoneCapture(sendAudioEnd: true)
        let afterAudioEnd = await h.transport.waitForSentCount(5)
        #expect(afterAudioEnd.contains(.mediaAudioEnd))

        // Local requireConfirm declined -> cancelled_by_user without executing action.
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_hotkey_decline",
                    basisFrameId: 30,
                    basisCaptureNtpMs: 1_700_000_030_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .hotkey(keys: ["Command", "Q"])
                )
            )
        )
        try await h.expectConfirmation("local_cmd_hotkey_decline")
        h.coordinator.cursorPanel.resolveActiveConfirmation(approved: false)

        let afterDecline = await h.transport.waitForSentCount(6)
        #expect(h.executor.executedActions.isEmpty)
        let hasDeclineResult = afterDecline.contains {
            if case let .commandResult(cid, status, _, _) = $0 {
                return cid == "cmd_hotkey_decline" && status == .cancelledByUser
            }
            return false
        }
        #expect(hasDeclineResult)

        // Local requireConfirm approved -> executes action and sends command.result(.ok).
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_hotkey_approve",
                    basisFrameId: 30,
                    basisCaptureNtpMs: 1_700_000_030_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .hotkey(keys: ["Command", "Q"])
                )
            )
        )
        try await h.expectConfirmation("local_cmd_hotkey_approve")
        h.coordinator.cursorPanel.resolveActiveConfirmation(approved: true)

        let afterLocalApprove = await h.transport.waitForSentCount(7)
        #expect(h.executor.executedActions == [.hotkey(keys: ["Command", "Q"])])
        let result = try #require(afterLocalApprove.compactMap(\.commandResultValue).first { $0.commandId == "cmd_hotkey_approve" })
        #expect(result.status == .ok && result.detail == nil && result.axSnapshot == nil && result.actionCompletedAtNtpMs != nil)

        // Excluded window IDs include any visible SkyPilot panel window numbers.
        let expectedExcluded = h.coordinator.currentExcludedWindowIDs()
        if !expectedExcluded.isEmpty {
            try await Task.sleep(for: .milliseconds(20), clock: .continuous)
            #expect(h.capturer.excludedWindowIDs == expectedExcluded)
        }
    }

    @Test("ConfirmPill gates PhysicalInputMonitor so pointer movement, pill clicks, and unmodified Tab do not self-sabotage")
    @MainActor
    func confirmPillPhysicalInputGatePreventsSelfSabotage() async throws {
        let h = makeHarness(
            quietConfig: QuietPeriodConfiguration(
                pointerSeconds: 5.0,
                keyboardSeconds: 5.0,
                clickSeconds: 5.0,
                escapeSeconds: 5.0
            ),
            safetyDecisionProvider: { action, _ in
                if case .hotkey = action {
                    return .requireConfirm(reason: "Destructive hotkey: Cmd+Q")
                }
                return .allow
            }
        )
        defer { Task { @MainActor in await h.coordinator.shutdown() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 40,
                captureNtpMs: 1_700_000_040_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // Dispatch a requireConfirm action -> presents local ConfirmPill and activates confirmationGate.
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_confirm_gate",
                    basisFrameId: 40,
                    basisCaptureNtpMs: 1_700_000_040_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .hotkey(keys: ["Command", "Q"])
                )
            )
        )
        try await h.expectConfirmation("local_cmd_confirm_gate")
        let pillRect = try #require(h.coordinator.cursorPanel.activeConfirmPillScreenFrame)
        let pillCenter = CGPoint(x: pillRect.midX, y: pillRect.midY)

        // 1. User moves physical mouse across screen toward the ConfirmPill -> suppressed!
        let moveTriggered = h.inputMonitor.recordPointerMoveEvent(
            userData: 0,
            location: pillCenter,
            deltaPoints: 80.0
        )
        #expect(!moveTriggered)
        #expect(!h.inputMonitor.isInQuietPeriod())

        // 2. User clicks left mouse inside ConfirmPill (including 3pt edge tolerance) -> suppressed!
        let nearEdgePoint = CGPoint(x: pillRect.maxX + 3.0, y: pillRect.midY)
        let pillClickTriggered = h.inputMonitor.recordMouseClickEvent(
            userData: 0,
            button: .left,
            isDown: true,
            location: nearEdgePoint
        )
        #expect(!pillClickTriggered)
        #expect(!h.inputMonitor.isInQuietPeriod())

        // 3. User presses unmodified Tab (keyCode 48) -> suppressed!
        let tabTriggered = h.inputMonitor.recordKeyDownEvent(
            userData: 0,
            keyCode: 48,
            flags: []
        )
        #expect(!tabTriggered)
        #expect(!h.inputMonitor.isInQuietPeriod())

        // Approve confirmation -> action executes immediately (no quiet period, no input.nack)!
        h.coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        let sentAfterApprove = await h.transport.waitForSentCount(3)

        let anyNacks = sentAfterApprove.contains {
            if case .inputNack = $0 { return true }
            return false
        }
        #expect(!anyNacks)
        #expect(h.executor.executedActions == [.hotkey(keys: ["Command", "Q"])])
        let result = try #require(sentAfterApprove.compactMap(\.commandResultValue).first { $0.commandId == "cmd_confirm_gate" })
        #expect(result.status == .ok && result.detail == nil && result.axSnapshot == nil && result.actionCompletedAtNtpMs != nil)

        // 4. Verify negative gate boundaries directly: while gate is active, modified Cmd+Tab,
        //    clicks outside pillScreenFrame (+4pt), and Esc MUST still fire human interruption!
        final class ScopeRecorder: @unchecked Sendable {
            var scopes: [InterruptionScope] = []
        }
        let isolatedMonitor = PhysicalInputMonitor()
        let recorded = ScopeRecorder()
        isolatedMonitor.setInterruptionHandler { scope in
            recorded.scopes.append(scope)
        }
        isolatedMonitor.setConfirmationGate(isActive: true, pillScreenFrame: pillRect)
        #expect(!isolatedMonitor.recordKeyDownEvent(userData: 0, keyCode: 48, flags: []))
        #expect(isolatedMonitor.recordKeyDownEvent(userData: 0, keyCode: 48, flags: .maskCommand))
        #expect(
            isolatedMonitor.recordMouseClickEvent(
                userData: 0,
                button: .left,
                isDown: true,
                location: CGPoint(x: pillRect.maxX + 20.0, y: pillRect.midY)
            )
        )
        #expect(isolatedMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode))
        #expect(recorded.scopes == [.keyboard, .click, .escape])

        // 5. After confirmation resolves on coordinator, gate is cleared: moving pointer triggers NACK again.
        let postGateMove = h.inputMonitor.recordPointerMoveEvent(
            userData: 0,
            location: CGPoint(x: 100, y: 100),
            deltaPoints: 50.0
        )
        #expect(postGateMove)
        let sentAfterMove = await h.transport.waitForSentCount(4)
        let hasPostGateNack = sentAfterMove.contains {
            if case .inputNack = $0 { return true }
            return false
        }
        #expect(hasPostGateNack)
    }

    @Test("Cancelling local requireConfirm resolves CheckedContinuation cleanly, double-Esc clears annotations, mid-flight pointer interruption yields skipped_stale, and reconnect resets ClientFrameFence")
    @MainActor
    func cancellationContinuationSafetyDoubleEscAndReconnectReset() async throws {
        let h = makeHarness(
            quietConfig: QuietPeriodConfiguration(
                pointerSeconds: 0.01,
                keyboardSeconds: 0.01,
                clickSeconds: 0.01,
                escapeSeconds: 0.01
            ),
            safetyDecisionProvider: { action, _ in
                if case .hotkey = action {
                    return .requireConfirm(reason: "Destructive hotkey: Cmd+Q")
                }
                return .allow
            }
        )
        defer { Task { @MainActor in await h.coordinator.shutdown() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 50,
                captureNtpMs: 1_700_000_050_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // 1. Present local requireConfirm then cancel via op: .cancelled -> resolves CheckedContinuation cleanly.
        let localConfirmCmd = CommandDispatchPayload(
            commandId: "cmd_local_cancel",
            basisFrameId: 50,
            basisCaptureNtpMs: 1_700_000_050_000,
            displayGeneration: 1,
            op: .ready,
            action: .hotkey(keys: ["Command", "Q"])
        )
        h.transport.simulateServerEnvelope(.commandDispatch(localConfirmCmd))
        try await h.expectConfirmation("local_cmd_local_cancel")

        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_local_cancel",
                    basisFrameId: 50,
                    basisCaptureNtpMs: 1_700_000_050_000,
                    displayGeneration: 1,
                    op: .cancelled,
                    action: localConfirmCmd.action
                )
            )
        )
        try await h.expectConfirmation(nil)

        // 2. Draw an annotation, then trigger double-Escape within 500ms -> clears DesktopAnnotationOverlay!
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_box_1",
                    basisFrameId: 50,
                    basisCaptureNtpMs: 1_700_000_050_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .shape(
                        id: "box_1",
                        shape: .box,
                        rect: NormalizedRect(x1: 200, y1: 200, x2: 400, y2: 400)
                    )
                )
            )
        )
        _ = await h.transport.waitForSentCount(3)
        #expect(h.coordinator.annotationOverlay.activeAnnotationCount == 1)

        _ = h.inputMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode)
        _ = h.inputMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode)
        _ = await h.transport.waitForSentCount(5)
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(h.coordinator.annotationOverlay.activeAnnotationCount == 0)

        // 3. Mid-flight pointer interruption on an executing action reports .skippedStale (not .cancelledByUser).
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 51,
                captureNtpMs: 1_700_000_051_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(6)

        h.executor.artificialDelayMs = 150
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_midflight_drag",
                    basisFrameId: 51,
                    basisCaptureNtpMs: 1_700_000_051_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .click(point: NormalizedPoint(x: 300, y: 300), button: .left)
                )
            )
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        _ = h.inputMonitor.recordObservedEvent(userData: 0, scope: .pointer, deltaPoints: 40.0)
        h.executor.artificialDelayMs = 0

        let afterMidFlight = await h.transport.waitForSentCount(8)
        let midFlightSkippedStale = afterMidFlight.contains {
            if case let .commandResult(cid, status, _, _) = $0 {
                return cid == "cmd_midflight_drag" && status == .skippedStale
            }
            return false
        }
        #expect(midFlightSkippedStale)

        // 4. Unexpected WebSocket disconnect tears down capture/inputs while keeping "Disconnected: ..." status,
        //    and subsequent startSession() resets ClientFrameFence so frameId = 1 works cleanly!
        struct DummyDisconnectError: LocalizedError {
            var errorDescription: String? { "Socket closed by peer" }
        }
        let releasesBeforeDisconnect = h.executor.emergencyReleaseCount
        h.transport.simulateUnexpectedDisconnect(DummyDisconnectError())
        try await Task.sleep(for: .milliseconds(40), clock: .continuous)

        #expect(!h.coordinator.isConnected)
        #expect(!h.capturer.isStarted)
        #expect(h.executor.emergencyReleaseCount > releasesBeforeDisconnect)
        #expect(h.coordinator.statusMessage.hasPrefix("Disconnected:"))

        // Reconnect and emit frameId = 1 on the new session -> must be accepted and allow click(basisFrameId: 1).
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        try await h.coordinator.startSession()
        let countBeforeFrame1 = h.transport.sentEnvelopes.count
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 1,
                captureNtpMs: 1_700_000_100_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(countBeforeFrame1 + 1)

        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_reconnected_click",
                    basisFrameId: 1,
                    basisCaptureNtpMs: 1_700_000_100_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .click(point: NormalizedPoint(x: 250, y: 250), button: .left)
                )
            )
        )
        let afterReconnectClick = await h.transport.waitForSentCount(countBeforeFrame1 + 2)
        let result = try #require(afterReconnectClick.compactMap(\.commandResultValue).first { $0.commandId == "cmd_reconnected_click" })
        #expect(result.status == .ok && result.detail == nil && result.axSnapshot == nil && result.actionCompletedAtNtpMs != nil)
    }

    @Test("Cross-subsystem alignment: clickCount 1..3, userConfirmed no-double-pill, server confirm timeout/block/quiet-period/micro-drag, MISSING_API_KEY persistence, empty transcript guard, streaming annotation fallback ID + cancel, scroll warp, and UTF-16 clamping")
    @MainActor
    func crossSubsystemAlignmentAndUXHardening() async throws {
        // 1. Wire schema: clickCount (1...3) & userConfirmed round-trip + UTF-16 input.text limit.
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let tripleClickDispatch = CommandDispatchPayload(
            commandId: "cmd_triple",
            basisFrameId: 7,
            basisCaptureNtpMs: 1_700_000_007_000,
            displayGeneration: 1,
            op: .ready,
            userConfirmed: true,
            action: .click(point: NormalizedPoint(x: 320, y: 480), button: .left, clickCount: 3)
        )
        let encodedDispatch = try encoder.encode(ServerEnvelope.commandDispatch(tripleClickDispatch))
        let decodedDispatch = try decoder.decode(ServerEnvelope.self, from: encodedDispatch)
        #expect(decodedDispatch == .commandDispatch(tripleClickDispatch))

        let invalidClickCountJSON = Data(
            #"{"kind":"click","point":{"x":100,"y":200},"button":"left","clickCount":4}"#.utf8
        )
        #expect(throws: (any Error).self) {
            _ = try decoder.decode(DesktopAction.self, from: invalidClickCountJSON)
        }

        // Astral emojis (🚀 = 2 UTF-16 units): 5000 rockets = 5000 Swift Characters but 10,000 UTF-16 units.
        let fiveThousandRockets = String(repeating: "🚀", count: 5_000)
        #expect(fiveThousandRockets.count == 5_000)
        #expect(fiveThousandRockets.utf16.count == 10_000)
        let clampedUTF16 = ClientEnvelope.truncateInputTextToUTF16Limit(fiveThousandRockets)
        #expect(clampedUTF16.utf16.count == 8_192)
        #expect(clampedUTF16.count == 4_096)

        let overLimitTextJSON = try JSONSerialization.data(withJSONObject: [
            "type": "input.text",
            "text": fiveThousandRockets
        ])
        #expect(throws: (any Error).self) {
            _ = try decoder.decode(ClientEnvelope.self, from: overLimitTextJSON)
        }

        // 2. Scroll warp-to-target & triple-click on DesktopActionExecutor without self-NACKing PhysicalInputMonitor!
        final class ScrollSpyBackend: EventPostingBackend, @unchecked Sendable {
            private let lock = NSLock()
            var cursor: CGPoint? = CGPoint(x: 80, y: 90)
            var cursorAtScrollPost: CGPoint?
            var recordedClickStates: [Int64] = []
            weak var monitor: PhysicalInputMonitor?

            func currentPhysicalCursorLocation() -> CGPoint? {
                lock.withLock { cursor }
            }

            func warpPhysicalCursor(to point: CGPoint, reassociate: Bool) {
                lock.withLock { cursor = point }
                _ = monitor?.recordPointerMoveEvent(userData: 0, location: point, deltaPoints: 250.0)
            }

            func postMouseEvent(
                kind: SyntheticMouseEventKind,
                button: MouseButton,
                at point: CGPoint,
                clickState: Int64,
                userData: Int64,
                targetPID: pid_t?,
                flags: CGEventFlags
            ) {
                lock.withLock {
                    cursor = point
                    if kind == .down {
                        recordedClickStates.append(clickState)
                    }
                }
            }

            func postScrollEvent(at point: CGPoint, deltaX: Int32, deltaY: Int32, userData: Int64) {
                lock.withLock {
                    cursorAtScrollPost = cursor
                }
            }

            func postKeyEvent(
                keyCode: CGKeyCode,
                isDown: Bool,
                flags: CGEventFlags,
                unicodeText: String?,
                userData: Int64,
                targetPID: pid_t?
            ) {}
        }

        let scrollMonitor = PhysicalInputMonitor()
        final class FlagBox: @unchecked Sendable { var interrupted = false }
        let scrollInterrupted = FlagBox()
        scrollMonitor.setInterruptionHandler { _ in scrollInterrupted.interrupted = true }
        let spyBackend = ScrollSpyBackend()
        spyBackend.monitor = scrollMonitor

        let realExecutor = DesktopActionExecutor(
            backend: spyBackend,
            inputMonitor: scrollMonitor,
            preserveUserCursor: true,
            sleepBetweenFrames: false
        )
        try await realExecutor.execute(
            .scroll(point: NormalizedPoint(x: 500, y: 500), deltaX: 0, deltaY: -120),
            in: Self.sampleDisplay
        ) { _, _, _ in }
        let expectedScrollTarget = CoordinateMapper.toScreenPoint(
            NormalizedPoint(x: 500, y: 500),
            in: Self.sampleDisplay
        )
        #expect(spyBackend.cursorAtScrollPost == expectedScrollTarget)
        #expect(spyBackend.currentPhysicalCursorLocation() == CGPoint(x: 80, y: 90))
        #expect(!scrollInterrupted.interrupted)

        try await realExecutor.execute(
            .click(point: NormalizedPoint(x: 400, y: 400), button: .left, clickCount: 3),
            in: Self.sampleDisplay
        ) { _, _, _ in }
        #expect(spyBackend.recordedClickStates == [1, 2, 3])

        // 3. Coordinator: MISSING_API_KEY session.error before session.ready stops capture and persists across disconnect;
        //    submitTextPrompt auto-connects when disconnected!
        let hErr = makeHarness()
        try await hErr.coordinator.startSession()
        #expect(hErr.capturer.isStarted)
        hErr.transport.simulateServerEnvelope(
            .sessionError(code: "MISSING_API_KEY", message: "GEMINI_API_KEY environment variable is not set.")
        )
        try await Task.sleep(for: .milliseconds(35), clock: .continuous)
        #expect(!hErr.capturer.isStarted)
        #expect(hErr.coordinator.statusMessage == "Error [MISSING_API_KEY]: GEMINI_API_KEY environment variable is not set.")

        struct ClosedAfterError: LocalizedError {
            var errorDescription: String? { "Connection closed" }
        }
        hErr.transport.simulateUnexpectedDisconnect(ClosedAfterError())
        try await Task.sleep(for: .milliseconds(35), clock: .continuous)
        // Error banner MUST NOT be overwritten by "Disconnected: Connection closed"!
        #expect(hErr.coordinator.statusMessage == "Error [MISSING_API_KEY]: GEMINI_API_KEY environment variable is not set.")

        // Auto-connect on submitTextPrompt when session is inactive:
        hErr.coordinator.submitTextPrompt("Reconnect and help me")
        let autoConnectedSent = await hErr.transport.waitForSentCount(3)
        #expect(autoConnectedSent.contains { $0.submittedText == "Reconnect and help me" })
        await hErr.coordinator.shutdown()

        // 4. Coordinator: 3A (userConfirmed skips second confirm pill while enforcing .block),
        //    3B (server confirm local timeout emits NO confirm.decision),
        //    3C (micro-drag inside pill suppressed),
        //    3D (server confirm blocked over sensitive point),
        //    4 (empty voice.transcript does not wipe status),
        //    5 (streaming annotation nil-ID defaults to commandId & op: .cancelled dismisses it).
        let h = makeHarness(
            safetyDecisionProvider: { action, _ in
                switch action {
                case let .click(pt, _, _) where pt.x > 900:
                    return .block(reason: "Blocked sensitive application: com.1password.1password")
                case .hotkey:
                    return .requireConfirm(reason: "Destructive hotkey: Cmd+Q")
                default:
                    return .allow
                }
            }
        )
        defer { Task { @MainActor in await h.coordinator.shutdown() } }

        try await h.coordinator.startSession()
        h.capturer.emitFrame(
            CapturedScreenFrame(
                frameId: 60,
                captureNtpMs: 1_700_000_060_000,
                displayGeneration: 1,
                geometry: Self.sampleDisplay,
                widthPx: 1440,
                heightPx: 900,
                jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
            )
        )
        _ = await h.transport.waitForSentCount(2)

        // Item 4: non-empty transcript preserved when trailing empty final transcript arrives.
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "Click the blue Share button", final: false))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "   ", final: true))
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(h.coordinator.latestTranscript == "Click the blue Share button")
        let launcher = h.coordinator.launcherPanel
        #expect(launcher.latestAssistantReply == "Click the blue Share button")
        #expect(launcher.replyTextView.string.contains("Click the blue Share button"))
        #expect(!launcher.statusLabel.stringValue.contains("Click the blue Share button"))
        #expect(launcher.statusLabel.toolTip?.contains("Click the blue Share button") != true)

        // Item 5: begin -> delta -> cancelled with id == nil uses commandId and removes cancelled annotation.
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_stream_ink",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .begin,
                    action: .ink(id: nil, tool: .pen, points: [NormalizedPoint(x: 100, y: 100), NormalizedPoint(x: 150, y: 150)])
                )
            )
        )
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_stream_ink",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .delta,
                    action: .ink(id: nil, tool: .pen, points: [NormalizedPoint(x: 100, y: 100), NormalizedPoint(x: 150, y: 150), NormalizedPoint(x: 200, y: 200)])
                )
            )
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(h.coordinator.annotationOverlay.activeAnnotationIDs == ["cmd_stream_ink"])

        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_stream_ink",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .cancelled,
                    action: .ink(id: nil, tool: .pen, points: [NormalizedPoint(x: 100, y: 100)])
                )
            )
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(h.coordinator.annotationOverlay.activeAnnotationCount == 0)

        // Item 3D: server .confirm over blocked 1Password point (x: 950) replies .blockedSafety without showing pill!
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_confirm_1pw",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .confirm(
                        confirmId: "cfm_1pw",
                        point: NormalizedPoint(x: 950, y: 200),
                        title: "Click Vault?",
                        timeoutMs: 5_000
                    )
                )
            )
        )
        let afterBlockedConfirm = await h.transport.waitForSentCount(3)
        #expect(h.coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(
            afterBlockedConfirm.contains(
                .commandResult(
                    commandId: "cmd_confirm_1pw",
                    status: .blockedSafety,
                    detail: "Blocked sensitive application: com.1password.1password",
                    axSnapshot: nil
                )
            )
        )

        // Item 3A: userConfirmed == true executes requireConfirm hotkey directly WITHOUT a second local ConfirmPill!
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_preconfirmed_hotkey",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .ready,
                    userConfirmed: true,
                    action: .hotkey(keys: ["Command", "Q"])
                )
            )
        )
        let afterPreconfirmed = await h.transport.waitForSentCount(4)
        #expect(h.coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(h.executor.executedActions == [.hotkey(keys: ["Command", "Q"])])
        let result = try #require(afterPreconfirmed.compactMap(\.commandResultValue).first { $0.commandId == "cmd_preconfirmed_hotkey" })
        #expect(result.status == .ok && result.detail == nil && result.axSnapshot == nil && result.actionCompletedAtNtpMs != nil)

        // Item 3C & 3B: present server .confirm, verify micro-drag inside pill (+8pt) is suppressed,
        // and verify local fallback timeout does NOT send confirm.decision(approved: false)!
        h.transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_confirm_afk",
                    basisFrameId: 60,
                    basisCaptureNtpMs: 1_700_000_060_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .confirm(
                        confirmId: "cfm_afk",
                        point: NormalizedPoint(x: 400, y: 400),
                        title: "Submit Order?",
                        timeoutMs: 30
                    )
                )
            )
        )
        try await h.expectConfirmation("cfm_afk")
        let afkPillRect = try #require(h.coordinator.cursorPanel.activeConfirmPillScreenFrame)

        // Micro-drag finger slip within +8pt of ConfirmPill -> suppressed!
        let slipTriggered = h.inputMonitor.recordMouseDragEvent(
            userData: 0,
            button: .left,
            location: CGPoint(x: afkPillRect.midX, y: afkPillRect.maxY + 6.0),
            deltaPoints: 12.0
        )
        #expect(!slipTriggered)

        // Trigger timeout outcome on AgentCursorPanel directly (or wait) -> must NOT emit confirm.decision!
        h.coordinator.cursorPanel.expireActiveConfirmationForTesting()
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        #expect(h.coordinator.cursorPanel.activeConfirmationID == nil)
        let afkDecisions = h.transport.sentEnvelopes.filter {
            if case let .confirmDecision(cid, _) = $0 { return cid == "cfm_afk" }
            return false
        }
        #expect(afkDecisions.isEmpty)
    }

    // MARK: - Milestone 3: Planar System Audio Mixing, Echo-Suppression Gate, Silence Sleep & Menu Toggle

    private static func makePlanar48kAudioSampleBuffer(
        frameCount: Int = 4_800,
        amplitude: Float,
        frequencyHz: Double = 440.0,
        frameOffset: Int = 0
    ) throws -> CMSampleBuffer {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: 48_000.0,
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
        let resolvedFormat = try #require(fmtStatus == noErr ? formatDesc : nil)

        var sampleBuffer: CMSampleBuffer?
        let createStatus = CMAudioSampleBufferCreateWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: nil,
            dataReady: false,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: resolvedFormat,
            sampleCount: CMItemCount(frameCount),
            presentationTimeStamp: CMTime(value: CMTimeValue(frameOffset), timescale: 48_000),
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        let resolvedBuffer = try #require(createStatus == noErr ? sampleBuffer : nil)

        var left = [Float](repeating: 0, count: frameCount)
        var right = [Float](repeating: 0, count: frameCount)
        for i in 0..<frameCount {
            let t = Double(frameOffset + i) / 48_000.0
            let v = Float(sin(2.0 * Double.pi * frequencyHz * t)) * amplitude
            left[i] = v
            right[i] = v
        }

        let ablWrapper = AudioBufferList.allocate(maximumBuffers: 2)
        defer { ablWrapper.unsafeMutablePointer.deallocate() }
        let planeBytes = frameCount * MemoryLayout<Float>.size

        let setStatus: OSStatus = left.withUnsafeMutableBytes { lRaw in
            right.withUnsafeMutableBytes { rRaw in
                ablWrapper.count = 2
                ablWrapper[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(planeBytes), mData: lRaw.baseAddress)
                ablWrapper[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(planeBytes), mData: rRaw.baseAddress)
                return CMSampleBufferSetDataBufferFromAudioBufferList(
                    resolvedBuffer,
                    blockBufferAllocator: kCFAllocatorDefault,
                    blockBufferMemoryAllocator: kCFAllocatorDefault,
                    flags: 0,
                    bufferList: ablWrapper.unsafeMutablePointer
                )
            }
        }
        #expect(setStatus == noErr)
        #expect(CMSampleBufferSetDataReady(resolvedBuffer) == noErr)
        return resolvedBuffer
    }

    @Test("VoiceAudioEngine noteExternalPlaybackActive extends echo-suppression gate across external remote playback + 360ms tail")
    func voiceEngineExternalPlaybackEchoSuppression() {
        // 1. Existing MockVoiceAudioController compiles untouched and inherits safe VoiceAudioControlling defaults!
        let legacyMock: any VoiceAudioControlling = MockVoiceAudioController()
        #expect(legacyMock.isEchoSuppressionActive == false)
        legacyMock.noteExternalPlaybackActive(durationSeconds: 0.5)
        #expect(legacyMock.isEchoSuppressionActive == false)

        // 2. Real VoiceAudioEngine extends echo suppression across external playback + 360ms tail.
        let engine = VoiceAudioEngine()
        defer { engine.shutdown() }
        #expect(engine.isEchoSuppressionActive == false)

        engine.noteExternalPlaybackActive(durationSeconds: 0.40)
        let tNow = ProcessInfo.processInfo.systemUptime
        #expect(engine.isEchoSuppressionActive == true)
        #expect(engine.isEchoSuppressionActive(nowUptime: tNow + 0.30) == true)
        // Within 0.40s + 0.36s = 0.76s reverb tail -> still suppressed
        #expect(engine.isEchoSuppressionActive(nowUptime: tNow + 0.65) == true)
        // Past 0.76s -> reopened
        #expect(engine.isEchoSuppressionActive(nowUptime: tNow + 0.90) == false)

        // 3. Defect #2 regression: flushPlaybackImmediately() / local TTS playback completion MUST NOT cancel
        //    an active external playback echo-suppression window!
        let tExt = ProcessInfo.processInfo.systemUptime + 10.0
        engine.noteExternalPlaybackActive(durationSeconds: 1.50, nowUptime: tExt)
        #expect(engine.isEchoSuppressionActive(nowUptime: tExt + 0.20) == true)

        engine.enqueuePlaybackPCM24(Data(count: 2_400))
        engine.flushPlaybackImmediately()
        // Even 0.80s after local TTS flush (> 0.08s flush cooldown), external window (1.50s + 0.36s = 1.86s) MUST remain active!
        #expect(engine.isEchoSuppressionActive(nowUptime: tExt + 0.80) == true)
        #expect(engine.isEchoSuppressionActive(nowUptime: tExt + 1.75) == true)
        #expect(engine.isEchoSuppressionActive(nowUptime: tExt + 2.00) == false)
    }

    @Test("SessionCoordinator mixes computer audio with mic, gates all upstream media.audio and flushes stale system audio during echo suppression, runs 100ms silence-gated drain when mic is muted, and wires Menu Bar toggle")
    @MainActor
    func coordinatorSystemAudioMixingEchoGateSilenceSleepAndMenuToggle() async throws {
        final class EchoControllableVoiceMock: VoiceAudioControlling, @unchecked Sendable {
            private let lock = NSLock()
            private var _echoSuppressed = false
            private var _externalDurationNoted: TimeInterval = 0
            private var chunkHandler: (@Sendable (Data, Float) -> Void)?

            var isEchoSuppressionActive: Bool {
                get { lock.withLock { _echoSuppressed } }
                set { lock.withLock { _echoSuppressed = newValue } }
            }

            var externalDurationNoted: TimeInterval {
                lock.withLock { _externalDurationNoted }
            }

            func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws {
                lock.withLock { chunkHandler = onPCM16Chunk }
            }

            func stopCapture() {
                lock.withLock { chunkHandler = nil }
            }

            func enqueuePlaybackPCM24(_ pcm24Data: Data) {
                if !pcm24Data.isEmpty {
                    lock.withLock { _echoSuppressed = true }
                }
            }

            func noteExternalPlaybackActive(durationSeconds: TimeInterval) {
                lock.withLock {
                    _externalDurationNoted = durationSeconds
                    if durationSeconds >= 0 {
                        _echoSuppressed = true
                    }
                }
            }

            func flushPlaybackImmediately() {
                lock.withLock { _echoSuppressed = false }
            }

            func shutdown() {
                lock.withLock {
                    chunkHandler = nil
                    _echoSuppressed = false
                }
            }

            func simulateCapturedChunk(_ data: Data, level: Float) {
                let cb = lock.withLock { chunkHandler }
                cb?(data, level)
            }
        }

        final class AudioSpyScreenCapturer: ScreenCapturing, @unchecked Sendable {
            private let lock = NSLock()
            private var _systemAudioEnabled = false
            private var audioHandler: (@Sendable (CMSampleBuffer) -> Void)?
            private var frameHandler: (@Sendable (CapturedScreenFrame) -> Void)?

            var systemAudioEnabled: Bool {
                lock.withLock { _systemAudioEnabled }
            }

            func start(
                excludedWindowIDs: Set<CGWindowID>,
                maxWidthPx: Int,
                fps: Double,
                jpegQuality: Double,
                onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
            ) async throws {
                lock.withLock { frameHandler = onFrame }
            }

            func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {}
            func captureNow() async -> CapturedScreenFrame? { nil }
            func stop() async {
                lock.withLock { frameHandler = nil }
            }

            func setAudioSampleBufferHandler(_ handler: (@Sendable (CMSampleBuffer) -> Void)?) {
                lock.withLock { audioHandler = handler }
            }

            func setSystemAudioEnabled(_ enabled: Bool) async {
                lock.withLock { _systemAudioEnabled = enabled }
            }

            func emitAudioSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
                let cb = lock.withLock { audioHandler }
                cb?(sampleBuffer)
            }
        }

        let suiteName = "dev.skypilot.tests.audio.\(UUID().uuidString)"
        let isolatedDefaults = try #require(UserDefaults(suiteName: suiteName))
        defer { isolatedDefaults.removePersistentDomain(forName: suiteName) }

        let transport = MockWebSocketTransport()
        let voice = EchoControllableVoiceMock()
        let executor = MockDesktopActionExecutor()
        let capturer = AudioSpyScreenCapturer()
        let mixer = ScreenAudioMixer()

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            screenAudioMixer: mixer,
            userDefaults: isolatedDefaults,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        defer { Task { @MainActor in await coordinator.shutdown() } }

        // 1. Default UserDefaults values: skypilot.sendSystemAudio == false, skypilot.systemAudioVolume == 0.65
        #expect(coordinator.isSystemAudioEnabled == false)
        #expect(abs(coordinator.systemAudioVolume - 0.65) < 1e-6)
        #expect(mixer.isEnabled == false)

        // 2. Verify SkyPilotAppDelegate Menu Bar "Include Computer Audio" checkmark toggle item
        let appDelegate = SkyPilotAppDelegate()
        let menu = appDelegate.buildStatusMenu(for: coordinator)
        let includeAudioItem = try #require(menu.items.first { $0.title == "Include Computer Audio" })
        #expect(includeAudioItem.state == .off)

        appDelegate.performToggleSystemAudioForTesting()
        #expect(coordinator.isSystemAudioEnabled == true)
        #expect(includeAudioItem.state == .on)
        #expect(isolatedDefaults.bool(forKey: "skypilot.sendSystemAudio") == true)

        let showInRecordingItem = try #require(menu.items.first { $0.title == "Show in Screen Recordings" })
        #expect(showInRecordingItem.state == .off)
        #expect(coordinator.isVisibleInScreenRecordings == false)
        #expect(coordinator.launcherPanel.sharingType == .none)
        #expect(coordinator.cursorPanel.sharingType == .none)
        #expect(coordinator.annotationOverlay.sharingType == .none)

        var relaunchRequestedCount = 0
        coordinator.onRelaunchForWindowSharingRequired = { relaunchRequestedCount += 1 }
        appDelegate.performToggleScreenRecordingVisibilityForTesting()
        #expect(coordinator.isVisibleInScreenRecordings == true)
        #expect(showInRecordingItem.state == .on)
        #expect(relaunchRequestedCount == 1)
        #expect(isolatedDefaults.bool(forKey: SessionCoordinator.showInScreenRecordingsDefaultsKey) == true)

        // Simulate warm relaunch reading `skypilot.showInScreenRecordings == true`:
        // panels are born `.readOnly` (capturable by external recorders) while still self-excluding from AI frames!
        let recordingCoordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { MockWebSocketTransport() },
            voiceEngine: MockVoiceAudioController(),
            actionExecutor: MockDesktopActionExecutor(),
            screenCapturer: MockScreenCapturer(),
            userDefaults: isolatedDefaults,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        let recordingDelegate = SkyPilotAppDelegate()
        let recordingMenu = recordingDelegate.buildStatusMenu(for: recordingCoordinator)
        let recordingMenuItem = try #require(recordingMenu.items.first { $0.title == "Show in Screen Recordings" })
        #expect(recordingCoordinator.isVisibleInScreenRecordings == true)
        #expect(recordingMenuItem.state == .on)
        #expect(recordingCoordinator.launcherPanel.sharingType == .readOnly)
        #expect(recordingCoordinator.composerFlight.overlay.sharingType == .readOnly)
        #expect(recordingCoordinator.cursorPanel.sharingType == .readOnly)
        #expect(recordingCoordinator.annotationOverlay.sharingType == .readOnly)
        #expect(recordingCoordinator.currentExcludedWindowIDs().contains(CGWindowID(recordingCoordinator.launcherPanel.windowNumber)))

        // Toggling OFF downgrades all panels back to `.none` in-place immediately without another relaunch!
        var secondRelaunchCount = 0
        recordingCoordinator.onRelaunchForWindowSharingRequired = { secondRelaunchCount += 1 }
        recordingDelegate.performToggleScreenRecordingVisibilityForTesting()
        #expect(secondRelaunchCount == 0)
        #expect(recordingCoordinator.isVisibleInScreenRecordings == false)
        #expect(recordingMenuItem.state == .off)
        #expect(isolatedDefaults.bool(forKey: SessionCoordinator.showInScreenRecordingsDefaultsKey) == false)
        #expect(recordingCoordinator.launcherPanel.sharingType == .none)
        #expect(recordingCoordinator.composerFlight.overlay.sharingType == .none)
        #expect(recordingCoordinator.cursorPanel.sharingType == .none)
        #expect(recordingCoordinator.annotationOverlay.sharingType == .none)
        await recordingCoordinator.shutdown()

        coordinator.systemAudioVolume = 1.0
        #expect(abs(isolatedDefaults.float(forKey: "skypilot.systemAudioVolume") - 1.0) < 1e-6)

        // 3. Connect session and verify capturer receives systemAudioEnabled == true
        try await coordinator.startSession()
        let startEnvelopes = await transport.waitForSentCount(1)
        guard case let .sessionStart(sessionId, _, _, _, _) = startEnvelopes[0] else {
            Issue.record("Expected session.start")
            return
        }
        #expect(capturer.systemAudioEnabled == true)

        transport.simulateServerEnvelope(
            .sessionReady(sessionId: sessionId, modelLive: "gemini-4-live", modelCua: "gemini-4-hydrogen")
        )
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        #expect(coordinator.isConnected == true)

        // 4. Mic active + audible system audio -> mixes computer audio into outbound 16kHz mic PCM16!
        try coordinator.startMicrophoneCapture()
        for hop in 0..<2 {
            let sbuf = try Self.makePlanar48kAudioSampleBuffer(
                frameCount: 4_800,
                amplitude: 0.5,
                frameOffset: hop * 4_800
            )
            capturer.emitAudioSampleBuffer(sbuf)
        }
        #expect(mixer.queuedSampleCount >= 1_600)

        let silentMicChunk = Data(count: 3_200) // 1,600 zero samples
        let sentBeforeMix = transport.sentEnvelopes.count
        voice.simulateCapturedChunk(silentMicChunk, level: 0.05)

        let afterMixEnvelopes = await transport.waitForSentCount(sentBeforeMix + 1)
        let mixedMediaAudio = afterMixEnvelopes.suffix(from: sentBeforeMix).compactMap { env -> Data? in
            if case let .mediaAudio(b64, rate) = env, rate == 16_000 {
                return Data(base64Encoded: b64)
            }
            return nil
        }
        let firstMixedData = try #require(mixedMediaAudio.first)
        #expect(firstMixedData.count == 3_200)
        // Must contain non-zero resampled 440Hz system audio mixed onto the silent mic buffer!
        #expect(firstMixedData != silentMicChunk)

        // 5. Echo-suppression gate: when assistant TTS plays (or external remote playback is noted),
        //    ALL upstream media.audio (both mic and system audio) is suppressed AND stale queued system audio is flushed!
        //    Pre-queue system audio before TTS arrives to prove stale pre-TTS audio gets flushed immediately.
        let staleSysBuf = try Self.makePlanar48kAudioSampleBuffer(frameCount: 9_600, amplitude: 0.6)
        capturer.emitAudioSampleBuffer(staleSysBuf)
        #expect(mixer.queuedSampleCount > 0)

        // Assistant TTS voice.audio arrives -> triggers playback & echo suppression and flushes stale mixer queue!
        transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: Data(count: 4_800).base64EncodedString()))
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        #expect(voice.isEchoSuppressionActive == true)
        #expect(mixer.queuedSampleCount == 0)

        let sentDuringEchoBaseline = transport.sentEnvelopes.count
        // Emit system audio AND mic chunk while echo suppression is active -> ZERO media.audio sent & queue remains 0!
        capturer.emitAudioSampleBuffer(staleSysBuf)
        voice.simulateCapturedChunk(Data(repeating: 0x12, count: 3_200), level: 0.6)
        try await Task.sleep(for: .milliseconds(40), clock: .continuous)

        let sentWhileEchoActive = transport.sentEnvelopes.suffix(from: sentDuringEchoBaseline).filter {
            if case .mediaAudio = $0 { return true }
            return false
        }
        #expect(sentWhileEchoActive.isEmpty)
        #expect(mixer.queuedSampleCount == 0)

        // Also verify external playback echo suppression while microphone is muted (system-only drain mode):
        coordinator.stopMicrophoneCapture(sendAudioEnd: false)
        voice.isEchoSuppressionActive = false
        voice.noteExternalPlaybackActive(durationSeconds: 0.5)
        #expect(voice.isEchoSuppressionActive == true)

        let sentBeforeExternalEcho = transport.sentEnvelopes.count
        capturer.emitAudioSampleBuffer(staleSysBuf)
        try await Task.sleep(for: .milliseconds(160), clock: .continuous)
        let sentDuringExternalEcho = transport.sentEnvelopes.suffix(from: sentBeforeExternalEcho).filter {
            if case .mediaAudio = $0 { return true }
            return false
        }
        #expect(sentDuringExternalEcho.isEmpty)
        #expect(mixer.queuedSampleCount == 0)

        // 6. Release echo suppression while !isMicrophoneActive && isSystemAudioEnabled:
        //    - Sustained desktop silence (< -50 dBFS) emits ZERO media.audio (preserving 115s idle watchdog!)
        //    - Audible desktop audio (>= -50 dBFS) emits 3,200-byte media.audio chunks on the 100ms drain loop!
        voice.isEchoSuppressionActive = false
        mixer.flush()

        let sentBeforeSilence = transport.sentEnvelopes.count
        for hop in 0..<3 {
            let silentSys = try Self.makePlanar48kAudioSampleBuffer(
                frameCount: 4_800,
                amplitude: 0.0,
                frameOffset: hop * 4_800
            )
            capturer.emitAudioSampleBuffer(silentSys)
        }
        try await Task.sleep(for: .milliseconds(220), clock: .continuous)
        let sentDuringDesktopSilence = transport.sentEnvelopes.suffix(from: sentBeforeSilence).filter {
            if case .mediaAudio = $0 { return true }
            return false
        }
        #expect(sentDuringDesktopSilence.isEmpty)

        // Now play audible 440Hz desktop video/audio while mic remains muted -> 100ms drain loop emits 3200B media.audio!
        let sentBeforeAudibleSystemOnly = transport.sentEnvelopes.count
        for hop in 0..<3 {
            let audibleSys = try Self.makePlanar48kAudioSampleBuffer(
                frameCount: 4_800,
                amplitude: 0.5,
                frameOffset: hop * 4_800
            )
            capturer.emitAudioSampleBuffer(audibleSys)
        }
        let afterSystemOnlyDrain = await transport.waitForSentCount(sentBeforeAudibleSystemOnly + 1, timeoutMs: 1_000)
        let drainedSystemChunks = afterSystemOnlyDrain.suffix(from: sentBeforeAudibleSystemOnly).compactMap { env -> Data? in
            if case let .mediaAudio(b64, rate) = env, rate == 16_000 {
                return Data(base64Encoded: b64)
            }
            return nil
        }
        let firstSystemOnlyChunk = try #require(drainedSystemChunks.first)
        #expect(firstSystemOnlyChunk.count == 3_200)
    }

    @Test("Defects #1 & #3 regression: SessionCoordinator flushes pre-session.ready audio, fast-forwards 6400+ silent backlog ahead of audible audio, and isolates rapid mic toggle generations across media.audio_end")
    @MainActor
    func coordinatorPreReadyFlushSilentBacklogDrainAndRapidMicToggleGeneration() async throws {
        final class MultiGenVoiceMock: VoiceAudioControlling, @unchecked Sendable {
            private let lock = NSLock()
            private var capturedHandlers: [(@Sendable (Data, Float) -> Void)] = []

            var handlerCount: Int {
                lock.withLock { capturedHandlers.count }
            }

            func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws {
                lock.withLock { capturedHandlers.append(onPCM16Chunk) }
            }

            func stopCapture() {}
            func enqueuePlaybackPCM24(_ pcm24Data: Data) {}
            func flushPlaybackImmediately() {}
            func shutdown() {}

            func invokeHandler(at index: Int, data: Data, level: Float) {
                let handler = lock.withLock { capturedHandlers[index] }
                handler(data, level)
            }
        }

        let suiteName = "dev.skypilot.tests.defects13.\(UUID().uuidString)"
        let isolatedDefaults = try #require(UserDefaults(suiteName: suiteName))
        defer { isolatedDefaults.removePersistentDomain(forName: suiteName) }

        let transport = MockWebSocketTransport()
        let voice = MultiGenVoiceMock()
        let executor = MockDesktopActionExecutor()
        let capturer = MockScreenCapturer()
        let mixer = ScreenAudioMixer()

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            screenAudioMixer: mixer,
            userDefaults: isolatedDefaults,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        defer { Task { @MainActor in await coordinator.shutdown() } }

        coordinator.isSystemAudioEnabled = true
        coordinator.systemAudioVolume = 1.0

        try await coordinator.startSession()
        let initialSent = await transport.waitForSentCount(1)
        guard case let .sessionStart(sessionId, _, _, _, _) = initialSent[0] else {
            Issue.record("Expected session.start")
            return
        }

        // 1. Pre-session.ready audio arrives while connecting (!isConnected && !isMicrophoneActive):
        let preReadyLoud = try Self.makePlanar48kAudioSampleBuffer(frameCount: 9_600, amplitude: 0.7)
        #expect(mixer.ingestSystemAudioSampleBuffer(preReadyLoud) == noErr)
        #expect(mixer.queuedSampleCount > 0)

        // When session.ready arrives, pre-ready backlog MUST be flushed immediately!
        transport.simulateServerEnvelope(
            .sessionReady(sessionId: sessionId, modelLive: "gemini-4-live", modelCua: "gemini-4-hydrogen")
        )
        try await Task.sleep(for: .milliseconds(35), clock: .continuous)
        #expect(coordinator.isConnected == true)
        #expect(mixer.queuedSampleCount == 0)

        // 2. Queue 8,000 silent samples (5 chunks > 6,400) + 1,800 audible 440Hz samples while mic is muted:
        //    A single 100ms drain tick MUST fast-forward all 5 silent chunks down to < 1,600 and emit the audible chunk!
        let sentBeforeBacklog = transport.sentEnvelopes.count
        let silent5Chunks = try Self.makePlanar48kAudioSampleBuffer(frameCount: 24_000, amplitude: 0.0)
        let audibleHop1 = try Self.makePlanar48kAudioSampleBuffer(frameCount: 4_800, amplitude: 0.6, frameOffset: 0)
        let audibleHop2 = try Self.makePlanar48kAudioSampleBuffer(frameCount: 4_800, amplitude: 0.6, frameOffset: 4_800)
        #expect(mixer.ingestSystemAudioSampleBuffer(silent5Chunks) == noErr)
        #expect(mixer.ingestSystemAudioSampleBuffer(audibleHop1) == noErr)
        #expect(mixer.ingestSystemAudioSampleBuffer(audibleHop2) == noErr)
        #expect(mixer.queuedSampleCount >= 8_000)

        let afterSingleDrainWait = await transport.waitForSentCount(sentBeforeBacklog + 1, timeoutMs: 250)
        let emittedFromBacklog = afterSingleDrainWait.suffix(from: sentBeforeBacklog).filter {
            if case .mediaAudio = $0 { return true }
            return false
        }
        #expect(!emittedFromBacklog.isEmpty)
        #expect(mixer.queuedSampleCount < ScreenAudioMixer.chunkSamples)

        // 3. Rapid startMicrophoneCapture() (Gen 1) -> stopMicrophoneCapture(sendAudioEnd: true) -> startMicrophoneCapture() (Gen 2):
        //    Invoking Gen 1's stale callback MUST NOT steal queued system audio or emit packets after media.audio_end!
        try coordinator.startMicrophoneCapture()
        #expect(voice.handlerCount == 1)
        coordinator.stopMicrophoneCapture(sendAudioEnd: true)
        try coordinator.startMicrophoneCapture()
        #expect(voice.handlerCount == 2)

        // Wait for media.audio_end to drain onto transport
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)
        let sentAfterAudioEnd = transport.sentEnvelopes.count
        #expect(transport.sentEnvelopes.last == .mediaAudioEnd)

        // Queue fresh system audio for Gen 2
        #expect(mixer.ingestSystemAudioSampleBuffer(audibleHop1) == noErr)
        #expect(mixer.ingestSystemAudioSampleBuffer(audibleHop2) == noErr)
        let queuedForGen2 = mixer.queuedSampleCount
        #expect(queuedForGen2 >= 1_600)

        // Fire stale Gen 1 callback (index 0) -> MUST be ignored completely!
        voice.invokeHandler(at: 0, data: Data(repeating: 0, count: 3_200), level: 0.4)
        try await Task.sleep(for: .milliseconds(40), clock: .continuous)
        #expect(transport.sentEnvelopes.count == sentAfterAudioEnd)
        #expect(mixer.queuedSampleCount == queuedForGen2)

        // Fire active Gen 2 callback (index 1) -> mixes queued system audio and emits media.audio cleanly!
        let zeroMic = Data(repeating: 0, count: 3_200)
        voice.invokeHandler(at: 1, data: zeroMic, level: 0.1)
        let afterGen2 = await transport.waitForSentCount(sentAfterAudioEnd + 1, timeoutMs: 500)
        guard case let .mediaAudio(gen2B64, gen2Rate) = afterGen2.last,
              let gen2Data = Data(base64Encoded: gen2B64)
        else {
            Issue.record("Expected Gen 2 media.audio")
            return
        }
        #expect(gen2Rate == 16_000)
        #expect(gen2Data.count == 3_200)
        #expect(gen2Data != zeroMic)
    }

    @Test("Stopping during capture startup retires earlier prompts and the pending microphone only",
          arguments: [false, true], [false, true])
    @MainActor
    func stopDuringStart(_ escape: Bool, _ reopen: Bool) async throws {
        let h = makeHarness()
        let started = AsyncStream<Void>.makeStream()
        let ready = AsyncStream<Void>.makeStream()
        h.capturer.beforeStart = {
            started.continuation.yield()
            for await _ in ready.stream {}
        }
        h.coordinator.submitTextPrompt("A")
        for await _ in started.stream { break }
        h.coordinator.toggleMicrophone()
        if escape {
            _ = h.inputMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode)
        } else {
            h.coordinator.emergencyStop()
        }
        #expect(h.executor.emergencyReleaseCount == 1)
        if reopen { h.coordinator.toggleMicrophone() }
        h.coordinator.submitTextPrompt("B")
        ready.continuation.finish()
        let sent = await h.transport.waitForSentCount(3)
        #expect(sent.contains { if case .inputNack(_, .escape, _, _) = $0 { true } else { false } })
        #expect(sent.last?.submittedText == "B")
        #expect(h.transport.sentEnvelopes.compactMap { if case let .inputText(text, _) = $0 { text } else { nil } } == ["B"])
        #expect(h.voice.isCapturing == reopen)
        #expect(h.capturer.isStarted)
        await h.coordinator.shutdown()
    }

    @Test("A new prompt on an open session follows the stop and keeps the active microphone")
    @MainActor
    func stopBeforeNextPrompt() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        try h.coordinator.startMicrophoneCapture()
        h.coordinator.submitTextPrompt("A")
        h.coordinator.emergencyStop()
        h.coordinator.submitTextPrompt("B")
        let sent = await h.transport.waitForSentCount(3)
        #expect(sent.last?.submittedText == "B")
        #expect(!sent.contains { $0.submittedText == "A" })
        #expect(sent.contains { if case .inputNack(_, .escape, _, _) = $0 { true } else { false } })
        #expect(h.voice.isCapturing)
        await h.coordinator.shutdown()
    }

    @Test("Cancelling a microphone start leaves the cold text connection available")
    @MainActor
    func micStartCanBeCancelled() async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        panel.toggleOrbCollapse()
        h.coordinator.toggleMicrophone()
        #expect(!panel.microphoneButton.isHidden)
        h.coordinator.toggleMicrophone()
        _ = await h.transport.waitForSentCount(1)
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "ready", modelLive: "live", modelCua: "cua"))
        try await Task.sleep(for: .milliseconds(20))
        #expect(h.coordinator.isConnected)
        #expect(!h.coordinator.isMicrophoneActive)
        #expect(!h.voice.isCapturing)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
        h.coordinator.submitTextPrompt("仍可发送")
        #expect(await h.transport.waitForSentCount(2).contains { $0.submittedText == "仍可发送" })
        await h.coordinator.shutdown()
    }

    @Test("A cancelled mic, a new request and text share the in-flight start", arguments: [true, false])
    @MainActor
    func textWaitsForPendingMicrophoneSession(_ reopen: Bool) async throws {
        let h = makeHarness()
        let started = AsyncStream<Void>.makeStream()
        let ready = AsyncStream<Void>.makeStream()
        h.transport.beforeConnect = {
            started.continuation.yield()
            for await _ in ready.stream {}
        }
        h.coordinator.toggleMicrophone()
        for await _ in started.stream { break }
        h.coordinator.toggleMicrophone()
        if reopen { h.coordinator.toggleMicrophone() }
        h.coordinator.submitTextPrompt("手动发送")
        #expect(!h.voice.isCapturing)
        ready.continuation.finish()
        let sent = await h.transport.waitForSentCount(2)
        #expect(sent.count == 2)
        if case .sessionStart = sent.first {} else { Issue.record("The socket must start before text") }
        #expect(sent.last?.submittedText == "手动发送")
        #expect(h.voice.isCapturing == reopen)
        await h.coordinator.shutdown()
    }

    @Test("recoverTypedDraft recovers only a known unsent prompt without replacing new edits",
          arguments: ["connect", "socket", "newer", "unknown", "disconnect", "upstream"])
    @MainActor
    func recoverTypedDraft(_ mode: String) async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        let unsent = ["connect", "socket", "newer"].contains(mode)
        if mode == "connect" {
            h.transport.beforeConnect = { throw URLError(.cannotConnectToHost) }
        } else {
            try await h.coordinator.startSession()
            h.transport.simulateServerEnvelope(.sessionReady(sessionId: "ready", modelLive: "live-1", modelCua: "desktop-2"))
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "语音不能进草稿", final: true))
            try await Task.sleep(for: .milliseconds(15))
            if unsent {
                h.transport.beforeSend = { if case .inputText = $0 { throw WebSocketTransportError.notConnected } }
            } else {
                h.transport.failInputText = mode == "unknown"
            }
        }
        let original = "  只发一次  "
        panel.setPromptText(original)
        panel.submitCurrentPrompt()
        if mode == "newer" { panel.setPromptText("第二句") }
        if mode == "disconnect" || mode == "upstream" {
            _ = await h.transport.waitForSentCount(2)
            if mode == "disconnect" { h.transport.simulateUnexpectedDisconnect() }
            else { h.transport.simulateServerEnvelope(.sessionError(code: "LIVE_TEXT_SEND_FAILED", message: "private text")) }
        }
        let title = unsent ? LauncherPresentation.label("未发送", "Not sent") : LauncherPresentation.label("核对结果", "Check the result")
        let deadline = ContinuousClock.now + .seconds(1)
        while !panel.statusLabel.stringValue.contains(title), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(panel.statusLabel.stringValue == title)
        #expect(panel.promptText == (mode == "newer" ? "第二句" : unsent ? original : ""))
        #expect(!panel.replyToggleButton.isHidden)
        panel.toggleReplyDrawer()
        #expect(panel.glassForm == .expanded)
        #expect(!panel.replyTextView.string.contains("语音不能进草稿"))
        #expect(!panel.replyTextView.string.contains("private text"))
        #expect(panel.replyTextView.string.contains("AGH"))
        if mode != "connect" {
            #expect(panel.replyTextView.string.contains("live-1"))
            #expect(panel.replyTextView.string.contains("desktop-2"))
        }
        let sent = { h.transport.sentEnvelopes.filter { if case .inputText = $0 { true } else { false } } }
        #expect(sent().count == (unsent ? 0 : 1))
        if mode == "newer" {
            #expect(panel.resultButton.toolTip == LauncherPresentation.label("取回上条", "Retrieve previous draft"))
            #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveUp(_:)), modifierFlags: [.option]))
            panel.resultButton.performClick(nil)
            #expect(panel.promptText == original)
            panel.setPromptText("改过的原句")
            #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveUp(_:)), modifierFlags: [.option]))
            #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveDown(_:)), modifierFlags: [.option]))
            #expect(panel.promptText == "第二句")
            panel.resultButton.performClick(nil)
            #expect(panel.promptText == "改过的原句")
        } else {
            #expect(panel.resultButton.isHidden)
        }
        if unsent {
            h.transport.beforeConnect = nil
            h.transport.beforeSend = nil
            panel.setPromptText("编辑后再发")
            panel.submitCurrentPrompt()
            _ = await h.transport.waitForSentCount(2)
            #expect(sent().compactMap(\.submittedText) == ["编辑后再发"])
            #expect(panel.promptText == (mode == "newer" ? "第二句" : ""))
        }
        await h.coordinator.shutdown()
    }

    @Test("A delayed write cannot replace a newer draft or continue past Stop",
          arguments: ["new", "voice", "stop", "queued", "answered", "ready"])
    @MainActor
    func recoverTypedDraftOwnership(_ mode: String) async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        try await h.coordinator.startSession()
        let writing = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        h.transport.beforeSend = { envelope in
            guard envelope.submittedText == "A" else { return }
            writing.continuation.yield()
            for await _ in release.stream {}
            throw WebSocketTransportError.notConnected
        }
        h.coordinator.submitTextPrompt("A")
        for await _ in writing.stream { break }
        switch mode {
        case "voice":
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "第二条", final: true))
        case "answered":
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "已回复", final: true))
        case "ready":
            release.continuation.finish()
            try await Task.sleep(for: .milliseconds(20))
            h.transport.simulateServerEnvelope(.sessionReady(sessionId: "ready", modelLive: "live", modelCua: "cua"))
        default:
            panel.setPromptText(" B ")
            panel.submitCurrentPrompt()
            if mode == "stop" { h.coordinator.emergencyStop() }
            if mode == "queued" { h.transport.simulateUnexpectedDisconnect() }
        }
        try await Task.sleep(for: .milliseconds(25))
        release.continuation.finish()
        try await Task.sleep(for: .milliseconds(30))
        let text = h.transport.sentEnvelopes.compactMap { if case let .inputText(t, _) = $0 { t } else { nil } }
        #expect(text == (mode == "new" ? ["B"] : []))
        #expect(panel.promptText == (mode == "queued" ? " B " : mode == "ready" ? "A" : ""))
        #expect(panel.statusLabel.stringValue.contains(LauncherPresentation.label("未发送", "Not sent")) == (mode == "queued" || mode == "ready"))
        await h.coordinator.shutdown()
    }

    @Test("A second prompt submitted during startup stays behind the first on the wire and in history", arguments: [true, false])
    @MainActor
    func recoverTypedDraftStartupOrder(_ failed: Bool) async throws {
        let h = makeHarness()
        let began = AsyncStream<Void>.makeStream()
        let opening = AsyncStream<Void>.makeStream()
        h.transport.beforeConnect = {
            began.continuation.yield()
            for await _ in opening.stream {}
            if failed { throw URLError(.cannotConnectToHost) }
        }
        h.coordinator.submitTextPrompt("先发")
        for await _ in began.stream { break }
        h.coordinator.submitTextPrompt("后发")
        try await Task.sleep(for: .milliseconds(10))
        opening.continuation.finish()
        if failed {
            try await Task.sleep(for: .milliseconds(50))
            #expect(h.coordinator.launcherPanel.promptText == "后发")
            #expect(h.transport.sentEnvelopes.isEmpty)
        } else {
            let sent = await h.transport.waitForSentCount(3)
            #expect(sent.compactMap(\.submittedText) == ["先发", "后发"])
            #expect(h.coordinator.launcherPanel.transcriptEntries.map(\.text) == ["先发", "后发"])
        }
        await h.coordinator.shutdown()
    }

    @Test("An old disconnect cannot restore a new request that is about to be sent")
    @MainActor
    func recoverTypedDraftReconnect() async throws {
        let h = makeHarness()
        let panel = h.coordinator.launcherPanel
        try await h.coordinator.startSession()
        let began = AsyncStream<Void>.makeStream()
        let closing = AsyncStream<Void>.makeStream()
        h.transport.beforeDisconnect = {
            began.continuation.yield()
            for await _ in closing.stream {}
        }
        h.coordinator.submitTextPrompt("旧请求")
        _ = await h.transport.waitForSentCount(2)
        h.transport.simulateUnexpectedDisconnect()
        for await _ in began.stream { break }
        panel.setPromptText("下一句")
        panel.submitCurrentPrompt()
        try await Task.sleep(for: .milliseconds(10))
        closing.continuation.finish()
        let sent = await h.transport.waitForSentCount(4)
        #expect(sent.last?.submittedText == "下一句")
        #expect(panel.promptText.isEmpty)
        h.transport.beforeDisconnect = nil
        await h.coordinator.shutdown()
    }

    @Test("A text failure after Stop cannot cancel an unrelated desktop command")
    @MainActor
    func recoverTypedDraftStopped() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.coordinator.submitTextPrompt("旧请求")
        _ = await h.transport.waitForSentCount(2)
        h.coordinator.emergencyStop()
        _ = await h.transport.waitForSentCount(3)
        let releases = h.executor.emergencyReleaseCount
        h.transport.simulateServerEnvelope(.sessionError(code: "LIVE_TEXT_SEND_FAILED", message: "private text"))
        try await Task.sleep(for: .milliseconds(20))
        #expect(h.executor.emergencyReleaseCount == releases)
        #expect(!h.coordinator.launcherPanel.statusLabel.stringValue.contains("private text"))
        await h.coordinator.shutdown()
    }

    @Test("The same words in two requests have independent error ownership")
    @MainActor
    func recoverTypedDraftSameText() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        for _ in 1...2 { h.coordinator.submitTextPrompt("同一句") }
        let ids = await h.transport.waitForSentCount(3).compactMap { if case let .inputText(_, id) = $0 { id } else { nil } }
        try #require(Set(ids).count == 2)
        for id in ids {
            h.transport.simulateServerEnvelope(.sessionError(code: "LIVE_TEXT_SEND_FAILED", message: "private", inputId: id))
            try await Task.sleep(for: .milliseconds(20))
            #expect(h.coordinator.launcherPanel.notice.isDeliveryFailure == (id == ids.last))
        }
        await h.coordinator.shutdown()
    }

    @Test("A confirmed reply or shortcut does not need a second check after disconnect",
          arguments: ["final", "shortcut", "done", "previous", "pause", "mismatched", "superseded", "queued", "otherQueue"])
    @MainActor
    func recoverTypedDraftAfterResult(_ mode: String) async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        if mode == "previous" || mode == "pause" || mode == "queued" || mode == "otherQueue" {
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "A",
                task: .init(runId: 1, revision: 1, phase: .acting, activity: .other)))
            try await Task.sleep(for: .milliseconds(15))
        }
        h.coordinator.submitTextPrompt(mode == "pause" ? "暂停一下" : "下一句")
        let sent = await h.transport.waitForSentCount(2)
        guard case let .inputText(_, id) = sent.last else {
            Issue.record("Missing typed request")
            return
        }
        if mode == "pause" {
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil,
                receipt: .init(kind: .paused, text: "已暂停"),
                task: .init(runId: 1, revision: 2, phase: .paused, activity: .other, reason: .user, inputId: id)))
        } else if mode == "queued" || mode == "otherQueue" {
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress,
                pendingTasks: [.init(taskId: 2, activity: .organize, state: .queued, afterTaskId: 1)],
                inputId: mode == "queued" ? id : UUID()))
        } else if mode == "superseded" {
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "A",
                task: .init(runId: 1, revision: 1, phase: .accepted, activity: .other)))
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil,
                task: .init(runId: 1, revision: 2, phase: .stopped, activity: .other)))
        } else if mode == "final" {
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "已回答", final: false))
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "", final: true))
        } else if mode == "shortcut" {
            h.capturer.emitFrame(CapturedScreenFrame(frameId: 1, captureNtpMs: 1, displayGeneration: 1,
                geometry: Self.sampleDisplay, widthPx: 1440, heightPx: 900, jpegData: Data([1])))
            _ = await h.transport.waitForSentCount(3)
            h.transport.simulateServerEnvelope(.commandDispatch(.init(commandId: "shortcut",
                basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1, op: .ready,
                action: .scroll(point: .init(x: 350, y: 200), deltaX: 0, deltaY: -120))))
            let sent = await h.transport.waitForSentCount(4)
            #expect(h.executor.executedActions.count == 1)
            #expect(sent.count >= 4)
        } else {
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil,
                task: .init(runId: 1, revision: 2, phase: .done, activity: .other,
                            inputId: mode == "mismatched" ? UUID() : nil)))
        }
        h.transport.simulateUnexpectedDisconnect()
        try await Task.sleep(for: .milliseconds(40))
        #expect(h.coordinator.launcherPanel.notice.isDeliveryFailure == ["previous", "mismatched", "superseded", "otherQueue"].contains(mode))
        await h.coordinator.shutdown()
    }

    @Test("An interrupted send reports the failure, preserves history and does not replay")
    @MainActor
    func interruptedSendKeepsHistory() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.transport.failInputText = true
        let panel = h.coordinator.launcherPanel
        panel.setPromptText("只发一次")
        panel.submitCurrentPrompt()
        panel.setPromptText("新草稿")
        _ = await h.transport.waitForSentCount(2)
        try await Task.sleep(for: .milliseconds(15))
        #expect(panel.promptText == "新草稿")
        #expect(!panel.statusLabel.isHidden)
        #expect(h.coordinator.statusMessage.contains("failed"))
        #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.moveUp(_:)), modifierFlags: [.option]))
        #expect(panel.promptText == "只发一次")
        #expect(h.transport.sentEnvelopes.filter { $0.submittedText == "只发一次" }.count == 1)
        h.transport.failInputText = false
        panel.submitCurrentPrompt()
        _ = await h.transport.waitForSentCount(3)
        #expect(!h.coordinator.statusMessage.contains("failed"))
        panel.updateActivityStatus(status: .inProgress, activeTask: "手动重试")
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("正在处理…", "Working…"))
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已点击"))
        #expect(panel.statusLabel.stringValue == "已点击")
        await h.coordinator.shutdown()
    }

    @Test("A failed microphone attempt clears after capture recovers or text takes over", arguments: [true, false])
    @MainActor
    func microphoneNoticeRecovery(_ reopen: Bool) async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        var now = Duration.zero
        panel.presentationTime = { now }
        panel.setGlassForm(.orb)
        panel.updateActivityStatus(status: .inProgress, activeTask: "任务 B")
        now = .milliseconds(200)
        h.voice.failCapture = true
        h.coordinator.toggleMicrophone()
        #expect(!h.voice.isCapturing)
        #expect(panel.statusLabel.stringValue.contains("unavailable"))
        #expect(!panel.stopButton.isHidden)
        if reopen {
            h.voice.failCapture = false
            h.coordinator.toggleMicrophone()
            #expect(h.voice.isCapturing)
        } else {
            h.coordinator.submitTextPrompt("用文字继续")
            _ = await h.transport.waitForSentCount(2)
        }
        panel.recordTranscript(role: .assistant, text: "补充说明", isFinal: true)
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("正在处理…", "Working…"))
        #expect(!h.coordinator.statusMessage.contains("unavailable"))
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已点击"))
        #expect(panel.statusLabel.stringValue == "已点击")
        #expect(!panel.resultButton.isHidden)
        await h.coordinator.shutdown()
    }

    @Test("External focus cancels editor input without affecting menu tracking or composition")
    @MainActor
    func externalFocusCancelsEditing() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        panel.setPromptText("草稿")
        panel.makeFirstResponder(panel.promptTextView)
        #expect(panel.firstResponder === panel.promptTextView)
        panel.promptTextView.setMarkedText("pin", selectedRange: NSRange(location: 3, length: 0),
                                           replacementRange: NSRange(location: 2, length: 0))
        h.coordinator.applicationActivated(pid: 42)
        #expect(panel.firstResponder === panel.promptTextView)
        #expect(panel.promptTextView.hasMarkedText())
        panel.promptTextView.unmarkText()
        let menu = try #require(panel.orbView.menu)
        menu.delegate?.menuWillOpen?(menu)
        h.coordinator.applicationActivated(pid: 42)
        #expect(panel.firstResponder === panel.promptTextView)
        menu.delegate?.menuDidClose?(menu)
        h.coordinator.applicationActivated(pid: 42)
        h.coordinator.composerFlight.finish()
        #expect(panel.firstResponder !== panel.promptTextView)
        #expect(panel.promptText.hasPrefix("草稿"))
        #expect(h.transport.sentEnvelopes.count == 1)
        await h.coordinator.shutdown()
    }

    @Test("A genuine non-fatal warning preserves stop and mic, then reveals the same task")
    @MainActor
    func voiceWarningKeepsTaskAndControls() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        panel.toggleOrbCollapse()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "warn", modelLive: "live", modelCua: "cua"))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "搜索"))
        try h.coordinator.startMicrophoneCapture()
        h.transport.simulateServerEnvelope(.sessionError(code: "LIVE_UPSTREAM_ERROR", message: "连接异常"))
        try await Task.sleep(for: .milliseconds(20))
        #expect(!panel.statusLabel.isHidden)
        #expect(panel.statusLabel.stringValue.contains("连接异常"))
        #expect(!panel.stopButton.isHidden)
        #expect(!panel.microphoneButton.isHidden)
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "说明", final: true))
        try await Task.sleep(for: .milliseconds(20))
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("正在处理…", "Working…"))
        #expect(!panel.stopButton.isHidden)
        #expect(!panel.microphoneButton.isHidden)
        await h.coordinator.shutdown()
    }

    @Test("Only the unsent draft is restored on startup failure", arguments: ["", "新草稿"])
    @MainActor
    func lateFailureDoesNotReplaceNewDraft(_ newerDraft: String) async throws {
        let h = makeHarness()
        h.transport.beforeConnect = { throw URLError(.cannotConnectToHost) }
        let panel = h.coordinator.launcherPanel
        panel.setPromptText("  未发出的请求  ")
        panel.submitCurrentPrompt()
        #expect(panel.promptText.isEmpty)
        panel.setPromptText(newerDraft)
        let deadline = ContinuousClock.now + .seconds(1)
        while !h.coordinator.statusMessage.contains("failed"), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(panel.promptText == (newerDraft.isEmpty ? "  未发出的请求  " : newerDraft))
        #expect(!panel.statusLabel.isHidden)
        #expect(h.transport.sentEnvelopes.isEmpty)
        await h.coordinator.shutdown()
    }

    @Test("An unavailable single-app target keeps a submitted draft editable")
    @MainActor
    func pendingSelectionKeepsDraft() async throws {
        let h = makeHarness()
        h.coordinator.currentSingleApp = { nil }
        h.coordinator.setSingleAppMode(true)
        let panel = h.coordinator.launcherPanel
        panel.setPromptText("请在选定窗口中输入")
        panel.submitCurrentPrompt()
        #expect(panel.promptText == "请在选定窗口中输入")
        #expect(panel.statusLabel.stringValue.contains("重新指定窗口"))
        #expect(h.transport.sentEnvelopes.isEmpty)
        await h.coordinator.shutdown()
    }

    @Test("Selection lost before the scheduled startup preserves the unsent editor state", arguments: ["", "新草稿"])
    @MainActor
    func selectionLostBeforeStartup(_ newerDraft: String) async throws {
        let h = makeHarness()
        h.coordinator.currentSingleApp = { nil }
        let panel = h.coordinator.launcherPanel
        let original = "  上海，先别按回车  "
        panel.setPromptText(original)
        panel.submitCurrentPrompt()
        h.coordinator.setSingleAppMode(true)
        panel.setPromptText(newerDraft)
        try await Task.sleep(for: .milliseconds(15))
        #expect(panel.promptText == (newerDraft.isEmpty ? original : newerDraft))
        if !newerDraft.isEmpty {
            #expect(!panel.resultButton.isHidden)
            panel.resultButton.performClick(nil)
            #expect(panel.promptText == original)
        }
        #expect(h.transport.sentEnvelopes.isEmpty)
        #expect(panel.statusLabel.stringValue.contains("重新指定窗口"))
        await h.coordinator.shutdown()
    }

    @Test("Three streaming segments preserve earlier selected text and a reader's scroll position")
    @MainActor
    func readingEarlierMessagesDuringStream() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        let earlier = String(repeating: "Earlier selected text and details.\n", count: 35)
        panel.recordTranscript(role: .assistant, text: earlier, isFinal: true)
        panel.recordUserPrompt("新问题")
        let clip = panel.replyScrollView.contentView
        clip.scroll(to: NSPoint(x: 0, y: 24))
        let previous = clip.bounds.origin
        let selection = NSRange(location: 8, length: 8)
        panel.replyTextView.setSelectedRange(selection)
        for segment in 1...3 {
            let text = String(repeating: "后续内容", count: 30 * segment)
            h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: text, final: segment == 3))
            try await Task.sleep(for: .milliseconds(20))
            #expect(panel.latestAssistantReply == (segment == 3 ? text : earlier.trimmingCharacters(in: .whitespacesAndNewlines)))
            #expect(panel.replyTextView.string.contains(earlier.trimmingCharacters(in: .whitespacesAndNewlines)))
            #expect(panel.replyTextView.selectedRange() == selection)
            #expect(clip.bounds.origin == previous)
        }
        await h.coordinator.shutdown()
    }

    @Test("Only verified, current local results have anchors", arguments: [
        "typed", "background", "no readback", "old id", "title", "password", "code", "different value", "unfocused",
        "toggle", "toggle unknown", "toggle prefix", "toggle cell", "toggle row", "toggle checkbox", "new heading", "list row", "row heading", "changed owner",
        "changed window", "clear", "send", "security code", "clear during inspection",
        "point unfocused", "point outside", "point focused", "field with heading", "toggle negated", "toggle with heading",
        "window after read", "window before read", "stale display", "duplicate", "other search", "long", "regex", "verification",
        "fullwidth code", "prefix", "manual prefix", "rename prefix", "unknown window", "field replaced", "same field",
        "selection", "selection off", "selection checkbox off", "selection checkbox", "selection count", "selection different", "selection cancelled", "selection unrelated", "rename", "rename no focus", "rename saved", "rename other", "rename unrelated",
        "document", "document partial", "document changed", "document private"
    ])
    @MainActor
    func staleAnchorFallsBackToPill(_ scenario: String) async throws {
        try await verifyReceipt(scenario)
    }

    @Test("A resumed field that the user filled is acknowledged without typing or taking credit")
    @MainActor
    func fieldAlreadyFilledIsNotAgentCredit() async throws {
        try await verifyReceipt("manual")
    }

    @Test("A settled desktop task without a verified target shows its actual receipt beside the launcher",
          arguments: [
            TaskReceipt(kind: .success, text: "已新建文档，未保存"),
            TaskReceipt(kind: .info, text: "已处理 2 项，剩余 1 项"),
            TaskReceipt(kind: .paused, text: "已暂停，等待确认"),
            TaskReceipt(kind: .error, text: "操作未完成"),
            TaskReceipt(kind: .info, text: "已停止")
          ])
    @MainActor
    func generalTaskReceipt(_ receipt: TaskReceipt) async throws {
        let h = makeHarness()
        let c = h.coordinator
        try await c.startSession()
        _ = await h.transport.waitForSentCount(1)
        let initial = h.transport.sentEnvelopes.count
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 1, captureNtpMs: 1, displayGeneration: 1, geometry: Self.sampleDisplay,
            widthPx: 1440, heightPx: 900, jpegData: Data([42])
        ))
        _ = await h.transport.waitForSentCount(initial + 1)
        c.launcherPanel.showLauncher(focusPrompt: false)
        let top = try #require(NSScreen.screens.first?.frame.maxY)
        c.launcherPanel.setFrameOrigin(CGPoint(x: 180, y: top - 360))
        func status(_ task: String?, result: TaskReceipt? = nil) async {
            let state: InteractionStatus = task == nil ? .idle : .inProgress
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: state, activeTask: task, receipt: result))
            let deadline = ContinuousClock.now + .seconds(1)
            while c.interactionStatus != state && ContinuousClock.now < deadline { await Task.yield() }
            #expect(c.interactionStatus == state)
        }
        await status("整理材料")
        c.submitTextPrompt("按日期排列")
        await status(nil, result: receipt)
        let overlay = c.annotationOverlay
        if receipt.text == "已停止" {
            #expect(overlay.taskReceiptAnchor == nil)
        } else {
            #expect(overlay.taskReceiptAnchor != nil)
            #expect(overlay.dismissHitRectsInOverlay.count == 2)
            func labels(_ view: NSView) -> [String] {
                if let field = view as? NSTextField { return [field.stringValue] }
                return view.subviews.flatMap(labels)
            }
            #expect(labels(try #require(overlay.contentView)).contains(receipt.text))
            c.applicationActivated(pid: 42)
            #expect(overlay.taskReceiptAnchor != nil)
            let count = h.transport.sentEnvelopes.count
            h.capturer.emitFrame(CapturedScreenFrame(
                frameId: 2, captureNtpMs: 2, displayGeneration: 1, geometry: Self.sampleDisplay,
                widthPx: 1440, heightPx: 900, jpegData: Data([42]),
                changedRect: NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: 1000)
            ))
            _ = await h.transport.waitForSentCount(count + 1)
            #expect(overlay.taskReceiptAnchor != nil)
        }
        await status("下一项任务")
        #expect(overlay.taskReceiptAnchor == nil)
        c.emergencyStop()
        await status(nil, result: receipt)
        #expect(overlay.taskReceiptAnchor == nil)
        await c.shutdown()
    }

    @Test("receiptAcrossScreens keeps the captured display and places the result in the launcher's visible points",
          arguments: ["above", "left", "one to two", "no space", "hidden", "hide later", "move later", "unplug", "stop", "drawing", "selection", "eraser", "draw next"])
    @MainActor
    func receiptAcrossScreens(_ scenario: String) async throws {
        let h = makeHarness()
        let c = h.coordinator
        let panel = c.launcherPanel
        let overlay = c.annotationOverlay
        let height = try #require(NSScreen.screens.first?.frame.maxY)
        let left = scenario == "left"
        let display = DisplayGeometry(id: 71, originX: 0, originY: left ? 0 : 436,
                                      widthPoints: 1440, heightPoints: 900, scaleFactor: scenario == "one to two" ? 1 : 2)
        let frame = CGRect(x: left ? -1100 : 0, y: height - 436, width: 1100, height: 436)
        let capture = CGRect(x: 0, y: height - display.originY - 900, width: 1440, height: 900)
        let area = LauncherPlacement.Area(displayID: display.id, frame: capture, visibleFrame: capture)
        let other = DisplayGeometry(id: 72, originX: frame.minX, originY: 0, widthPoints: frame.width,
                                    heightPoints: frame.height, scaleFactor: display.scaleFactor == 1 ? 2 : 1)
        let layout = MultiDisplayLayout(displays: [display, other], activeDisplayID: display.id)
        let visible = scenario == "no space" ? CGRect(x: 180, y: height - 357, width: 64, height: 72) :
            frame.insetBy(dx: 28, dy: 24)
        panel.screenAreas = { [area, .init(displayID: 72, frame: frame, visibleFrame: visible)] }
        panel.reduceMotion = { true }
        try await c.startSession()
        _ = await h.transport.waitForSentCount(1)
        let initial = h.transport.sentEnvelopes.count
        h.capturer.emitFrame(CapturedScreenFrame(
            frameId: 1, captureNtpMs: 1, displayGeneration: 1, geometry: display,
            widthPx: Int(1440 * display.scaleFactor), heightPx: Int(900 * display.scaleFactor), jpegData: Data([1]),
            multiDisplayLayout: layout, activeDisplayId: display.id
        ))
        _ = await h.transport.waitForSentCount(initial + 1)
        func status(_ active: String?, _ result: TaskReceipt? = nil) async {
            let state: InteractionStatus = active == nil ? .idle : .inProgress
            h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: state, activeTask: active, receipt: result))
            let deadline = ContinuousClock.now + .seconds(1)
            while c.interactionStatus != state && ContinuousClock.now < deadline { await Task.yield() }
            #expect(c.interactionStatus == state)
        }
        await status("整理")
        panel.setGlassForm(.orb)
        panel.showLauncher(focusPrompt: false, reposition: false)
        panel.setFrameOrigin(CGPoint(x: frame.minX + 180, y: height - 297 - panel.frame.height))
        let launcher = panel.frame
        let drawing = DesktopAction.shape(id: "circle", shape: .circle, rect: .init(x1: 50, y1: 50, x2: 150, y2: 150))
        if scenario == "drawing" { overlay.apply(drawing, in: display) }
        if scenario == "selection" || scenario == "eraser" {
            let points = [(20, 20), (100, 50), (100, 100), (20, 20)].map(NormalizedPoint.init)
            #expect(overlay.apply(.ink(tool: scenario == "selection" ? .selection : .eraser, points: points), in: display) == nil)
            #expect(overlay.activeAnnotationCount == 0)
        }
        if scenario == "hidden" { panel.hideLauncher() }
        if !left { #expect(height - launcher.maxY - display.originY == -139) }
        let receipt = TaskReceipt(kind: .success, text: "已整理 3 项")
        await status(nil, receipt)
        #expect(c.currentDisplayGeometry == display)
        #expect(c.currentDisplayGeneration == 1)
        #expect(panel.statusLabel.stringValue.contains(receipt.text))
        #expect(c.currentMultiDisplayLayout == layout)
        if ["no space", "hidden", "drawing", "selection", "eraser"].contains(scenario) {
            #expect(overlay.taskReceiptAnchor == nil)
            #expect(overlay.frame == capture)
            if scenario == "drawing" { #expect(overlay.activeAnnotationIDs == ["circle"]) }
        } else {
            #expect(overlay.taskReceiptAnchor != nil)
            #expect(overlay.dismissHitRectsInOverlay.count == 2)
            if let anchor = overlay.taskReceiptAnchor {
                let global = CGRect(x: overlay.frame.minX + anchor.minX, y: overlay.frame.maxY - anchor.maxY,
                                    width: anchor.width, height: anchor.height)
                #expect(global == panel.frame)
                let card = try #require(overlay.contentView?.subviews.last?.subviews.first)
                let cardFrame = overlay.convertToScreen(card.convert(card.bounds, to: nil))
                #expect(visible.contains(cardFrame))
                #expect(!panel.frame.intersects(cardFrame))
                for hit in overlay.dismissHitRectsInOverlay {
                    let point = CGPoint(x: overlay.frame.minX + hit.midX, y: height - overlay.frame.maxY + hit.midY)
                    #expect(!h.inputMonitor.recordMouseClickEvent(userData: 0, location: point))
                    _ = h.inputMonitor.recordMouseClickEvent(userData: 0, isDown: false, location: point)
                }
                #expect(h.capturer.excludedWindowIDs.contains(CGWindowID(overlay.windowNumber)))
            }
            switch scenario {
            case "unplug":
                panel.screenAreas = { [area] }
                NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil)
            case "stop": c.emergencyStop()
            case "hide later": panel.hideLauncher()
            case "move later": panel.setFrameOrigin(CGPoint(x: capture.midX, y: capture.midY))
            case "draw next": overlay.apply(drawing, in: display)
            default: await status("下一项")
            }
            #expect(overlay.taskReceiptAnchor == nil)
            if scenario == "draw next" { #expect(overlay.activeAnnotationIDs == ["circle"]) }
            else { #expect(overlay.dismissHitRectsInOverlay.isEmpty) }
            #expect(overlay.frame == capture)
            #expect(c.currentDisplayGeometry == display)
        }
        await c.shutdown()
    }

    @Test("An outstanding receipt cannot restore a card after switching scope")
    @MainActor
    func lateTaskReceiptAfterScopeChange() async throws {
        try await verifyReceipt("scope")
    }

    @Test("verifiedReceiptMatrix uses one search field and never copies any of the twelve queries")
    @MainActor
    func verifiedReceiptMatrix() async throws {
        let queries = ["上海", "Agnes Harness", "agnes-harness", "WPS 2026", "GitHub", "B站", "Provena", "GitHub.com",
                       "票价 120", "上海市浦东新区", "上海-虹桥", "上海:地图"]
        var anchoredCount = 0
        var copiedInputCount = 0
        for query in queries {
            let result = try await verifyReceipt("typed", query: query)
            if result.anchored { anchoredCount += 1 }
            if result.copied { copiedInputCount += 1 }
        }
        #expect(anchoredCount == 12)
        #expect(copiedInputCount == 0)
    }

    @MainActor
    @discardableResult
    private func verifyReceipt(_ scenario: String, query: String? = nil) async throws -> (anchored: Bool, copied: Bool) {
        let h = makeHarness()
        let c = h.coordinator
        let overlay = c.annotationOverlay
        let display = DisplayGeometry(id: 81, originX: -9000, originY: -6000, widthPoints: 1200, heightPoints: 900, scaleFactor: 2)
        let target = CGRect(x: 500, y: 210, width: 200, height: 30)
        let transition = ["new heading", "list row", "row heading"].contains(scenario)
        let toggle = scenario.hasPrefix("toggle")
        let selection = scenario.hasPrefix("selection")
        let rename = scenario.hasPrefix("rename")
        let submitted = ["rename saved", "rename other"].contains(scenario)
        let document = scenario.hasPrefix("document")
        let name = transition ? "com.apple.Safari" : "com.apple.Maps"
        let manual = ["manual", "manual prefix", "scope", "clear during inspection"].contains(scenario)
        let phrase = query ?? ["code": "345678", "security code": "ALPHA", "long": String(repeating: "上海:地图，", count: 8),
                               "regex": "([a.*+{1}?]", "prefix": "GitHub", "manual prefix": "GitHub", "fullwidth code": "１２３４５６"][scenario] ?? "上海"
        let suffix = ["send": "然后发送", "security code": "这是安全码，不要回车"][scenario] ?? "不要回车"
        let toggleGoal = ["toggle row": "关闭通知开关", "toggle prefix": "开启通知增强开关", "toggle negated": "不要打开通知开关"][scenario] ?? "开启通知开关"
        let selectionGoal = ["selection checkbox off": "勾选上海", "selection checkbox": "勾选上海", "selection count": "选中前三项", "selection different": "选中北京",
                             "selection cancelled": "取消勾选上海", "selection unrelated": "点选上海虹桥"][scenario] ?? "选中上海"
        let requested = phrase == "GitHub" && query == nil ? "GitHub.com" : scenario == "rename prefix" ? "上海市" : phrase
        let goal = scenario == "document private" ? "将验证码写入新文档" : transition ? "打开第一个 PR" : toggle ? toggleGoal : selection ? selectionGoal :
            rename ? "将文件改名为\(requested)" : document ? "写入新文档，不保存" : "在搜索框输入\(requested)，\(suffix)"
        let clearAnnotations = { @MainActor (display: DisplayGeometry) -> Void in
            overlay.apply(.clearAnnotations(targetId: nil), in: display)
        }
        c.frontmostBundleId = { name }
        c.foregroundPID = { 81 }
        c.focusedFieldID = { _ in "field".hashValue }
        let window = CGRect(x: display.originX + 300, y: display.originY + 100, width: 600, height: 500)
        c.referenceWindow = { (81, 20, window) }
        c.documentInspector = { _, _, write, _ in
            let ref = scenario == "document changed" && write != nil ? "other" : "doc"
            let read = scenario == "document partial" ? "prefix" : "full"
            return DocumentInspection(observation: .init(ref: ref, bodyFocused: true, writeMatch: write == nil ? nil : read), offset: 0)
        }
        c.axInspectorWithBaseline = { _, previous, display, layout in
            var node = RawAXNode(role: "AXSearchField", title: "Search", value: phrase, identifier: "field", isFocused: true)
            switch scenario {
            case "background": node.value = nil
            case "password": node.role = "AXSecureTextField"
            case "verification": node.title = "验证码"
            case "field replaced": node.identifier = "other"
            case "toggle cell", "toggle row":
                node = RawAXNode(role: scenario == "toggle cell" ? "AXCell" : "AXRow", title: "通知",
                                 value: scenario == "toggle cell" ? "1" : "0", identifier: "field", isSelected: true)
            case "selection checkbox off", "selection checkbox", "toggle checkbox":
                node = RawAXNode(role: "AXCheckBox", title: toggle ? "通知" : phrase,
                                 value: scenario == "selection checkbox off" ? "0" : "1", identifier: "field", isSelected: true)
            case _ where selection:
                node = RawAXNode(role: "AXRow", title: phrase, identifier: "field", isSelected: scenario != "selection off")
            case _ where submitted:
                node = RawAXNode(role: "AXRow", title: previous == nil ? "原文件" : phrase,
                                 identifier: previous != nil && scenario == "rename other" ? "other" : "field", isSelected: true)
            case "rename unrelated":
                node = RawAXNode(role: "AXTextField", title: "邮箱", value: phrase, identifier: "field", isFocused: true)
            case _ where rename:
                node = RawAXNode(role: "AXTextField", title: "文件名", value: phrase, identifier: "field", isFocused: scenario != "rename no focus")
            case "title": node.title = phrase; node.value = nil
            case "different value": node.value = "上"
            case "unfocused", "point unfocused": node.isFocused = false
            case _ where toggle:
                node = RawAXNode(role: "AXSwitch", title: "通知", value: scenario == "toggle unknown" ? nil : "1", identifier: "field")
            case "list row", "new heading", "row heading":
                node = RawAXNode(role: scenario == "list row" || previous == nil && scenario == "new heading" ? "AXLink" : "AXHeading",
                                 title: "Improve maps #957", identifier: "field")
                if scenario == "row heading" {
                    node = RawAXNode(role: "AXList", children: [RawAXNode(role: "AXRow", children: [node])])
                }
            case "clear during inspection":
                let release = DispatchSemaphore(value: 0)
                Task { @MainActor in
                    clearAnnotations(display)
                    release.signal()
                }
                #expect(release.wait(timeout: .now() + 2) == .success)
            default: break
            }
            let bounds = target.offsetBy(dx: display.originX, dy: display.originY)
            let heading = RawAXNode(role: "AXHeading", title: "PR #957", identifier: "heading")
            var children = [node]
            if scenario == "duplicate" { children.append(node) }
            if scenario.hasSuffix("with heading") { children.append(heading) }
            if scenario == "other search" {
                children.append(RawAXNode(role: "AXSearchField", title: "搜索", identifier: "heading"))
            }
            let tree = AXWindowInspector.projectRawWindowTree(
                RawAXNode(role: "AXWindow", title: name, children: children),
                elementFramesByIdentifier: ["field": bounds, "other": bounds, "heading": bounds.offsetBy(dx: 0, dy: 100)],
                targetDisplay: display, multiDisplayLayout: layout
            )
            let switched = previous != nil && (scenario == "changed window" || transition)
            return (tree.wireOutput, tree.newTreeBaseline, switched ? "window-B" : "window-A", name, tree.controls)
        }
        try await c.startSession()
        _ = await h.transport.waitForSentCount(1)
        func frame(_ id: Int, _ change: NormalizedRect? = nil) async {
            let count = h.transport.sentEnvelopes.count
            var frame = CapturedScreenFrame(
                frameId: id, captureNtpMs: Int64(id), displayGeneration: id == 3 ? 2 : 1, geometry: display,
                widthPx: 1200, heightPx: 900, jpegData: Data([42]), changedRect: change
            )
            if scenario == "field replaced" || scenario == "same field" {
                let field = id > 1 && scenario == "field replaced" ? "other" : "field"
                frame.focus = FrameFocus(pid: 81, windowID: 20, fieldID: field.hashValue)
            }
            h.capturer.emitFrame(frame)
            _ = await h.transport.waitForSentCount(count + 1)
        }
        func dispatch(_ id: String, _ action: DesktopAction, check: DocumentCheck? = nil) async throws {
            let count = h.transport.sentEnvelopes.count
            h.transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: id, basisFrameId: id == "read" && document ? 2 : 1, basisCaptureNtpMs: id == "read" && document ? 2 : 1,
                displayGeneration: 1, op: .ready, documentCheck: check, action: action
            )))
            let sent = await h.transport.waitForSentCount(count + 1)
            #expect(sent.last?.commandResultValue?.status == .ok)
        }
        await frame(1)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: goal))
        if transition || submitted || scenario == "changed window" || scenario == "background" { try await dispatch("before", .inspect) }
        let point = NormalizedPoint(x: scenario == "point outside" ? 100 : 500, y: 250)
        if scenario == "background" {
            h.executor.onExecute = { DesktopActionExecutor.verifiedFieldID?.withLock { $0 = "field".hashValue } }
        }
        if !manual {
            try await dispatch("act", transition || toggle || selection
                ? .click(point: point) : .type(text: phrase, point: scenario == "background" || scenario.hasPrefix("point") ? point : nil, pressEnter: submitted),
                check: document ? .init(expectedRef: "doc") : nil)
            await frame(2)
        }
        if scenario == "window before read" { c.referenceWindow = { (81, 21, window) } }
        if !["no readback", "background"].contains(scenario) { try await dispatch("read", .inspect(localOnly: true), check: document ? .init(writeCommandId: "act") : nil) }
        if scenario == "changed owner" { c.frontmostBundleId = { "com.apple.Notes" } }
        if scenario == "clear" { try await dispatch("clear", .clearAnnotations(targetId: nil)) }
        if scenario == "unknown window" { c.referenceWindow = { nil } }
        if scenario == "window after read" { c.referenceWindow = { (81, 21, window) } }
        if scenario == "stale display" { await frame(3) }
        if scenario == "scope" {
            c.currentSingleApp = { nil }
            c.setSingleAppMode(true)
        }
        let summary = transition ? "已打开 PR #957" : scenario == "selection count" ? "已选中 3/3 项" :
            toggle || selection ? "已点击" : manual ? "已有内容，尚未提交" : submitted ? "已输入，已按回车" :
            document ? "已将 2 项写入新文档，未保存" : "已填写，尚未提交"
        let id = manual || transition ? "read" : scenario == "old id" ? "stale" : "act"
        h.transport.simulateServerEnvelope(.sessionStatus(
            interactionStatus: .idle, receipt: TaskReceipt(kind: .info, text: summary, commandId: id)
        ))
        if scenario != "scope" {
            let deadline = ContinuousClock.now + .seconds(1)
            while c.interactionStatus != .idle && ContinuousClock.now < deadline { await Task.yield() }
            #expect(c.interactionStatus == .idle)
        }
        func labels(in view: NSView) -> [String] {
            if let field = view as? NSTextField { return [field.stringValue] }
            return view.subviews.flatMap { labels(in: $0) }
        }
        let texts = labels(in: try #require(overlay.contentView))
        let result = (overlay.taskReceiptAnchor == target, texts.contains { $0.contains(phrase) })
        if query != nil {
            #expect(c.launcherPanel.statusLabel.stringValue.contains(summary))
            #expect(h.executor.executedActions.count == 1)
            await c.shutdown()
            return result
        }
        let expected = ["typed": "已填入", "background": "已填入", "manual": "已有内容", "long": "已填入", "regex": "已填入",
                        "point focused": "已填入", "field with heading": "已填入", "other search": "已填入", "same field": "已填入", "selection": "已选中",
                        "selection checkbox": "已选中", "toggle checkbox": "已开启", "selection count": "已选中 3/3 项", "rename": "已填入新名称", "rename saved": "已改名",
                        "document": "已写入新文档", "toggle": "已开启", "toggle with heading": "已开启", "new heading": "已打开 #957"][scenario]
        if let expected {
            #expect(overlay.dismissHitRectsInOverlay.count == 2)
            let anchor = document ? window.offsetBy(dx: -display.originX, dy: -display.originY) : target
            #expect(overlay.taskReceiptAnchor == anchor)
            #expect(overlay.dismissHitRectsInOverlay.allSatisfy { $0.minY >= anchor.maxY + 12 && $0.maxY <= anchor.maxY + 90 })
            #expect(texts.contains(expected))
            #expect(!result.1)
            #expect(texts.contains("未提交") == (expected.hasPrefix("已填入") || scenario == "manual"))
            #expect(texts.contains("未保存") == document)
            #expect(h.capturer.excludedWindowIDs.contains(CGWindowID(overlay.windowNumber)))
            await frame(4, NormalizedRect(x1: 0, y1: 0, x2: 120, y2: 100))
            #expect(overlay.dismissHitRectsInOverlay.count == 2)
            await frame(5, NormalizedRect(x1: 390, y1: 200, x2: 620, y2: 400))
            #expect(overlay.dismissHitRectsInOverlay.isEmpty)
        } else {
            #expect(overlay.dismissHitRectsInOverlay.isEmpty)
            if scenario != "scope" { #expect(c.launcherPanel.statusLabel.stringValue.contains(summary)) }
        }
        #expect(h.executor.executedActions.count == (manual ? 0 : 1))
        await c.shutdown()
        return result
    }

    @Test("A new spoken question clears its predecessor's card only after the final transcript",
          arguments: ["ordinary", "empty final", "late original"])
    @MainActor
    func speechTaskReceiptReplacement(_ scenario: String) async {
        let c = makeHarness().coordinator
        let panel = c.launcherPanel
        let overlay = c.annotationOverlay
        let late = scenario == "late original"
        let goal = "在搜索框输入上海"
        panel.setGlassForm(.orb)
        panel.recordTranscript(role: .user, text: goal, isFinal: !late)
        panel.updateActivityStatus(status: .inProgress, activeTask: goal)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .info, text: "已填写，尚未提交"))
        overlay.attachToDisplay(Self.sampleDisplay)
        overlay.showTaskReceipt(.init(kind: .info, text: "已填入「上海」\n未提交"),
                                anchor: CGRect(x: 480, y: 220, width: 200, height: 30))
        let question = late ? goal : "解释一下天气预报"
        if !late { panel.recordTranscript(role: .user, text: question, isFinal: false) }
        #expect(!panel.resultButton.isHidden && overlay.taskReceiptAnchor != nil)
        panel.recordTranscript(role: .user, text: scenario == "empty final" ? "" : question, isFinal: true)
        #expect(panel.resultButton.isHidden == !late)
        #expect((overlay.taskReceiptAnchor != nil) == late)
        await c.shutdown()
    }

    @Test("Speech remains private while a task starts, and only the final answer is displayed")
    @MainActor
    func privateSpeechAndFinalAnswer() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        let goal = "给私人文档输入一段话"
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "给私人", final: false))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: goal))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "正在朗读", final: false))
        try await Task.sleep(for: .milliseconds(25))
        #expect(h.coordinator.activeTaskDescription == goal)
        #expect(!panel.stopButton.isHidden)
        #expect(panel.transcriptEntries.isEmpty)
        #expect(panel.replyTextView.string.isEmpty)
        #expect(h.coordinator.latestTranscript.isEmpty)
        #expect(!panel.statusLabel.stringValue.contains("私人"))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: goal, final: true))
        h.transport.simulateServerEnvelope(.voiceInterrupted)
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "", final: true))
        try await Task.sleep(for: .milliseconds(25))
        #expect(panel.transcriptEntries.isEmpty)
        #expect(h.coordinator.latestTranscript.isEmpty)
        if panel.transcriptEntries.isEmpty { #expect(panel.copyLatestReplyToPasteboard() == nil) }
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .user, text: "第二个问题", final: true))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "最终答案", final: true))
        try await Task.sleep(for: .milliseconds(25))
        #expect(panel.transcriptEntries.map(\.text) == ["最终答案"])
        #expect(h.coordinator.latestTranscript == "最终答案")
        h.coordinator.submitTextPrompt("键入的文字")
        #expect(panel.transcriptEntries.last?.text == "键入的文字")
        await h.coordinator.shutdown()
    }

    @Test("markedTextAndLateReceipt preserves the editor and routes only the scoped button action")
    @MainActor
    func markedTextAndLateReceipt() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "one", modelLive: "live", modelCua: "cua", features: ["task-control"]))
        let panel = h.coordinator.launcherPanel
        panel.recordTranscript(role: .assistant, text: "先前答复", isFinal: true)
        panel.toggleReplyDrawer()
        try await Task.sleep(for: .milliseconds(30))
        panel.makeFirstResponder(panel.promptTextView)
        panel.promptTextView.setMarkedText("zheng", selectedRange: NSRange(location: 5, length: 0),
                                           replacementRange: NSRange(location: NSNotFound, length: 0))
        let marked = panel.promptTextView.markedRange()
        let form = panel.glassForm
        try await Task.sleep(for: .milliseconds(35))
        #expect(panel.promptTextView.markedRange() == marked && panel.promptTextView.hasMarkedText())
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: "语音原文和私密内容",
            task: .init(runId: 2, revision: 2, phase: .waiting, activity: .organize, verified: 3, total: 8, reason: .external)))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, receipt: .init(kind: .error, text: "旧错误"),
            task: .init(runId: 1, revision: 5, phase: .failed, activity: .search)))
        try await Task.sleep(for: .milliseconds(35))
        #expect(panel.promptTextView.markedRange() == marked && panel.promptTextView.hasMarkedText())
        panel.submitCurrentPrompt()
        #expect(panel.promptTextView.markedRange() == marked)
        #expect(panel.promptText == "zheng" && panel.glassForm == form)
        #expect(!panel.statusLabel.isHidden)
        #expect(panel.statusLabel.stringValue.contains("3/8"))
        #expect(!panel.statusLabel.stringValue.contains("私密"))
        #expect(!panel.transcriptEntries.contains { $0.text.contains("旧错误") })
        #expect(panel.resultButton.accessibilityLabel() == LauncherPresentation.label("暂停当前任务", "Pause current task"))
        panel.resultButton.performClick(nil)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, receipt: .init(kind: .paused, text: "已暂停"),
            task: .init(runId: 2, revision: 3, phase: .paused, activity: .organize, verified: 3, total: 8, reason: .user)))
        try await Task.sleep(for: .milliseconds(30))
        #expect(panel.resultButton.accessibilityLabel() == LauncherPresentation.label("继续当前任务", "Resume current task"))
        panel.resultButton.performClick(nil)
        try await Task.sleep(for: .milliseconds(30))
        #expect(panel.promptTextView.hasMarkedText() && panel.promptTextView.markedRange() == marked)
        #expect(panel.promptText == "zheng" && panel.glassForm == form)
        #expect(Array(h.transport.sentEnvelopes.dropFirst()) == [
            .taskControl(.init(action: .pause, runId: 2)), .taskControl(.init(action: .resume, runId: 2))
        ])
        panel.promptTextView.unmarkText()
        await h.coordinator.stopSession()
    }

    @Test("A delayed audio change cannot overwrite the last switch selection", arguments: ["on", "off", "startup"])
    @MainActor
    func lastAudioSelection(_ mode: String) async throws {
        let h = makeHarness()
        let enabled = mode != "off"
        if mode != "startup" {
            h.coordinator.setSystemAudioEnabled(enabled)
            try await h.coordinator.startSession()
        }
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        h.capturer.beforeAudioChange = { requested in
            if requested != enabled {
                started.continuation.yield()
                for await _ in release.stream {}
            }
        }
        let opening = Task {
            if mode == "startup" { try await h.coordinator.startSession() }
            else { h.coordinator.setSystemAudioEnabled(!enabled) }
        }
        for await _ in started.stream { break }
        h.coordinator.setSystemAudioEnabled(enabled)
        try await Task.sleep(for: .milliseconds(20))
        release.continuation.finish()
        try await opening.value
        try await Task.sleep(for: .milliseconds(20))
        let button = h.coordinator.launcherPanel.sharingButton
        let audio = LauncherPresentation.label("正在共享系统声音", "Sharing system audio")
        #expect(!button.isHidden && button.toolTip?.contains(audio) == enabled)
        await h.coordinator.shutdown()
    }

    @Test("Stopping during audio setup never starts capture for the retired session", arguments: [false, true])
    @MainActor
    func stopDuringAudioSetup(_ reopen: Bool) async throws {
        let h = makeHarness()
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        h.capturer.beforeAudioChange = { enabled in
            if !enabled {
                started.continuation.yield()
                for await _ in release.stream {}
            }
        }
        let opening = Task { try await h.coordinator.startSession() }
        for await _ in started.stream { break }
        await h.coordinator.stopSession()
        let replacement = Task {
            if reopen {
                h.coordinator.setSystemAudioEnabled(true)
                try await h.coordinator.startSession()
            }
        }
        if reopen { _ = await h.transport.waitForSentCount(2) }
        release.continuation.finish()
        await #expect(throws: CancellationError.self) { try await opening.value }
        try await replacement.value
        #expect(h.capturer.excludedHistory.count == (reopen ? 1 : 0))
        #expect(h.capturer.isStarted == reopen)
        #expect(!h.coordinator.isScreenRecordingPermissionRequired)
        await h.coordinator.shutdown()
    }

    @Test("Video-only fallback, reconfiguration and stream loss reflect the applied media channels")
    @MainActor
    func appliedSharingChannels() async throws {
        let h = makeHarness()
        h.capturer.videoOnly = true
        h.coordinator.setSystemAudioEnabled(true)
        try await h.coordinator.startSession()
        let button = h.coordinator.launcherPanel.sharingButton
        let audio = LauncherPresentation.label("正在共享系统声音", "Sharing system audio")
        try await Task.sleep(for: .milliseconds(20))
        #expect(!button.isHidden && button.toolTip?.contains(audio) == false)
        h.capturer.videoOnly = false
        h.coordinator.setSystemAudioEnabled(false)
        h.coordinator.setSystemAudioEnabled(true)
        try await Task.sleep(for: .milliseconds(20))
        #expect(!button.isHidden && button.toolTip?.contains(audio) == true)
        await h.capturer.stop()
        try await Task.sleep(for: .milliseconds(20))
        #expect(button.isHidden)
        await h.coordinator.shutdown()
    }

    @Test("An escape in another app does not turn a completed receipt into a stopped task")
    @MainActor
    func escapeAfterDone() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        panel.setGlassForm(.orb)
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "one", modelLive: "live", modelCua: "cua"))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle,
            receipt: .init(kind: .success, text: "已打开"),
            task: .init(runId: 4, revision: 4, phase: .done, activity: .open)))
        try await Task.sleep(for: .milliseconds(25))
        #expect(panel.statusLabel.stringValue == "已打开")
        _ = h.inputMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode)
        _ = await h.transport.waitForSentCount(2)
        #expect(panel.statusLabel.stringValue == "已打开")
        #expect(h.coordinator.taskView?.phase == .done)
        await h.coordinator.shutdown()
    }

    @Test("stopMediaScope distinguishes emergency stop, double escape and end sharing",
          arguments: ["task", "escape", "sharing", "legacyTask", "legacyEscape"])
    @MainActor
    func stopMediaScope(_ mode: String) async throws {
        let h = makeHarness()
        h.coordinator.setSystemAudioEnabled(true)
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "one", modelLive: "live", modelCua: "cua"))
        try h.coordinator.startMicrophoneCapture()
        let panel = h.coordinator.launcherPanel
        panel.setGlassForm(.orb)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "私密输入",
            task: mode.hasPrefix("legacy") ? nil : .init(runId: 1, revision: 1, phase: .acting, activity: .edit)))
        try await Task.sleep(for: .milliseconds(30))
        let sharing = panel.orbView.superview!.subviews.compactMap { $0 as? NSButton }.first {
            $0.accessibilityLabel()?.contains(LauncherPresentation.label("正在共享系统声音", "Sharing system audio")) == true
        }
        #expect(sharing?.isHidden == false)
        if mode == "sharing" {
            sharing?.performClick(nil)
        } else if mode == "escape" || mode == "legacyEscape" {
            for _ in 0..<2 { _ = h.inputMonitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode) }
        } else {
            #expect(panel.stopButton.sendAction(panel.stopButton.action, to: panel.stopButton.target))
            #expect(h.executor.emergencyReleaseCount == 1)
        }
        try await Task.sleep(for: .milliseconds(50))
        let before = h.transport.sentEnvelopes.count
        h.voice.simulateCapturedChunk(Data(repeating: 0x2A, count: 3_200), level: 0.64)
        h.capturer.emitFrame(.init(frameId: 10, captureNtpMs: 100, displayGeneration: 1, geometry: Self.sampleDisplay,
                                   widthPx: 10, heightPx: 10, jpegData: Data([1])))
        try await Task.sleep(for: .milliseconds(660))
        let media = h.transport.sentEnvelopes.dropFirst(before)
        let keep = mode != "sharing"
        #expect(media.filter { if case .mediaAudio = $0 { true } else { false } }.count == (keep ? 1 : 0))
        #expect(media.compactMap { $0.mediaFrameValue }.count == (keep ? 1 : 0))
        #expect(h.voice.isCapturing == keep && h.capturer.isStarted == keep && h.transport.isConnected == keep)
        #expect(sharing?.isHidden == !keep)
        #expect(panel.isMicrophoneActive == keep)
        #expect(h.coordinator.taskView == nil)
        #expect(h.coordinator.activeTaskDescription == nil && h.coordinator.interactionStatus == .idle)
        #expect(panel.stopButton.isHidden)
        await h.coordinator.shutdown()
    }

    @Test("statusRoundTrip keeps the active run across Live idle, partial receipts and late revisions")
    @MainActor
    func statusRoundTrip() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../gateway/test/fixtures/task-status.json")
        let messages = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: root)) as? [NSDictionary])
        func deliver(_ index: Int) async throws {
            let data = try JSONSerialization.data(withJSONObject: messages[index])
            h.transport.simulateServerEnvelope(try JSONDecoder().decode(ServerEnvelope.self, from: data))
            try await Task.sleep(for: .milliseconds(15))
        }
        for i in 1...5 {
            try await deliver(i)
            if i >= 2 {
                #expect(h.coordinator.activeTaskDescription == "整理文件")
                #expect(h.coordinator.interactionStatus == .inProgress)
            }
        }
        #expect(h.coordinator.taskView?.phase == .checking)
        #expect(h.coordinator.taskView?.verified == 2)
        try await deliver(6)
        #expect(h.coordinator.activeTaskDescription == nil)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "打开日历"))
        try await deliver(6)
        #expect(h.coordinator.activeTaskDescription == "打开日历")
        #expect(h.coordinator.taskView == nil)
        try await deliver(7)
        try await deliver(6)
        #expect(h.coordinator.activeTaskDescription == "整理文件")
        #expect(h.coordinator.interactionStatus == .inProgress)
        #expect(h.coordinator.taskView?.runId == 2)
        h.coordinator.sendTaskControl(.init(action: .pause, runId: 2))
        let sent = await h.transport.waitForSentCount(2)
        #expect(sent.last == .taskControl(.init(action: .pause, runId: 2)))
        h.coordinator.emergencyStop()
        try await deliver(7)
        #expect(h.coordinator.taskView == nil)
        #expect(h.coordinator.interactionStatus == .idle)
        await h.coordinator.stopSession()
        try await h.coordinator.startSession()
        try await deliver(1)
        try await deliver(2)
        #expect(h.coordinator.taskView?.runId == 1)
        await h.coordinator.stopSession()
    }

    @Test("Pending tasks retain order, disambiguate by number and never submit a draft")
    @MainActor
    func pendingTaskControls() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        let panel = h.coordinator.launcherPanel
        let list = [PendingTask(taskId: 3, activity: .organize, state: .queued, afterTaskId: 2),
                    PendingTask(taskId: 1, activity: .organize, state: .paused, verified: 2, total: 3)]
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "one", modelLive: "live", modelCua: "cua", features: ["task-control"]))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, pendingTasks: list))
        try await Task.sleep(for: .milliseconds(30))
        h.coordinator.sendTaskControl(.init(action: .resume, taskId: 3))
        #expect(h.coordinator.pendingTasks.isEmpty)
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "two", modelLive: "live", modelCua: "cua", features: ["task-control", "task-list"]))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "整理文件",
            task: .init(runId: 2, revision: 2, phase: .acting, activity: .organize)))
        panel.setPromptText("尚未发送")
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, pendingTasks: list))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle,
            task: .init(runId: 1, revision: 9, phase: .done, activity: .organize), pendingTasks: []))
        try await Task.sleep(for: .milliseconds(40))
        #expect(h.coordinator.pendingTasks == list)
        #expect(h.coordinator.activeTaskDescription == "整理文件")
        #expect(h.coordinator.interactionStatus == .inProgress)
        panel.setGlassForm(.expanded)
        panel.contentView?.layoutSubtreeIfNeeded()
        let rows = try #require(panel.pendingScrollView.documentView)
        let labels = rows.subviews.compactMap { $0 as? NSTextField }
        let buttons = rows.subviews.compactMap { $0 as? NSButton }
        #expect(!panel.pendingScrollView.isHidden)
        #expect(labels.first?.stringValue.contains("#3") == true && labels.first?.stringValue.contains("#2") == true)
        #expect(labels.last?.stringValue.contains("#1") == true && labels.last?.stringValue.contains("2/3") == true)
        #expect(buttons.map(\.tag) == [3, 3, 1, 1])
        #expect(!panel.pendingScrollView.frame.intersects(panel.replyScrollView.frame))
        #expect(buttons.allSatisfy { rows.bounds.contains($0.frame) })
        buttons.last?.performClick(nil)
        buttons.first?.performClick(nil)
        let sent = await h.transport.waitForSentCount(3)
        #expect(Array(sent.dropFirst()) == [.taskControl(.init(action: .dismiss, taskId: 1)), .taskControl(.init(action: .resume, taskId: 3))])
        #expect(panel.promptText == "尚未发送")
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress))
        try await Task.sleep(for: .milliseconds(25))
        #expect(h.coordinator.pendingTasks == list)
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, pendingTasks: []))
        try await Task.sleep(for: .milliseconds(25))
        #expect(h.coordinator.pendingTasks.isEmpty)
        #expect(panel.pendingScrollView.isHidden)
        await h.coordinator.stopSession()
    }

    @Test("A legacy connection only sends the explicit continuation, never an editor draft")
    @MainActor
    func legacyTaskControl() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "old", modelLive: "live", modelCua: "cua"))
        try await Task.sleep(for: .milliseconds(20))
        h.coordinator.sendTaskControl(.init(action: .pause, runId: 1))
        h.coordinator.sendTaskControl(.init(action: .resume, runId: 1))
        let sent = await h.transport.waitForSentCount(2)
        #expect(Array(sent.dropFirst()) == [.inputText(text: "继续")])
        await h.coordinator.stopSession()
    }

    @Test("Ordinary IDLE keeps a desktop receipt until the next task replaces it")
    @MainActor
    func ordinaryIdlePreservesReceipt() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(.sessionReady(sessionId: "result", modelLive: "live", modelCua: "cua"))
        let panel = h.coordinator.launcherPanel
        panel.toggleOrbCollapse()
        let json = #"{"type":"session.status","interactionStatus":"IN_PROGRESS","receipt":{"kind":"success","text":"已填入","commandId":"cmd_45"}}"#
        h.transport.simulateServerEnvelope(try JSONDecoder().decode(ServerEnvelope.self, from: Data(json.utf8)))
        try await Task.sleep(for: .milliseconds(25))
        #expect(h.coordinator.interactionStatus == .inProgress)
        #expect(h.coordinator.activeTaskDescription == nil)
        #expect(panel.statusLabel.stringValue.contains("已填入"))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "这里是详情", final: true))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle))
        try await Task.sleep(for: .milliseconds(25))
        #expect(!panel.statusLabel.isHidden)
        #expect(panel.statusLabel.stringValue.contains("已填入"))
        #expect(panel.latestAssistantReply == "这里是详情")
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "点击下一项"))
        try await Task.sleep(for: .milliseconds(25))
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("正在处理…", "Working…"))
        #expect(!panel.stopButton.isHidden)
        await h.coordinator.shutdown()
    }

    @Test("Shortcut feedback replaces the previous receipt without opening a task card")
    @MainActor
    func shortcutReplacesReceipt() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.toggleOrbCollapse()
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: TaskReceipt(kind: .paused, text: "已暂停"))
        #expect(panel.statusLabel.stringValue == "已暂停")
        panel.pulseShortcut()
        #expect(panel.statusLabel.isHidden)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
        #expect(panel.orbView.layer?.animation(forKey: "shortcut") != nil)
    }

    @Test("LauncherPanel reply drawer renders complete multi-paragraph replies, survives IDLE transition, and folds into Mini Orb")
    @MainActor
    func launcherReplyDrawerAndMiniOrbLifecycle() async throws {
        let h = makeHarness()
        try await h.coordinator.startSession()
        h.transport.simulateServerEnvelope(
            .sessionReady(sessionId: "sess_ui", modelLive: "gemini-4-live", modelCua: "gemini-4-hydrogen")
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)

        let panel = h.coordinator.launcherPanel
        panel.setFrame(NSRect(x: 320, y: 760, width: 480, height: 48), display: false)
        #expect(panel.glassForm == .collapsed)
        #expect(panel.replyScrollView.isHidden)

        // 1. User submits prompt + model streams a long multi-paragraph reply -> complete reply shown in scrollable drawer.
        h.coordinator.submitTextPrompt("请详细解释当前页面上的三处配置项含义")
        let fullReply = (1...12).map {
            "第 \($0) 段详细说明：该配置项用于控制实时桌面视觉采样率、焦点保护策略与跨窗口无障碍树增量同步，确保不会截断任何关键说明文字。"
        }.joined(separator: "\n")

        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "Analyzing window"))
        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "第 1 段详细说明：正在读取…", final: false))
        try await Task.sleep(for: .milliseconds(20), clock: .continuous)
        #expect(panel.glassForm == .collapsed)
        #expect(panel.replyScrollView.isHidden)
        #expect(!panel.replyTextView.string.contains("正在读取…"))

        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: fullReply, final: true))
        // 2. Session transitions back to IDLE -> reply MUST remain completely intact and readable (never overwritten by "Ready")!
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil))
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)

        #expect(panel.glassForm == .expanded)
        #expect(!panel.replyScrollView.isHidden)
        #expect(panel.latestAssistantReply == fullReply)
        #expect(panel.replyTextView.string.contains("第 1 段详细说明"))
        #expect(panel.replyTextView.string.contains("第 12 段详细说明"))
        #expect(panel.replyTextView.frame.height > panel.replyScrollView.contentSize.height)

        // 3. User can fold the reply drawer to reclaim desktop space (48pt) and re-expand it anytime without losing text.
        panel.toggleReplyDrawer()
        #expect(panel.glassForm == .collapsed)
        #expect(panel.replyScrollView.isHidden)
        #expect(panel.frame.height == LauncherPanel.defaultPanelSize.height)

        panel.toggleReplyDrawer()
        #expect(panel.glassForm == .expanded)
        #expect(!panel.replyScrollView.isHidden)
        #expect(panel.replyTextView.string.contains("第 12 段详细说明"))

        // 4. The idle orb shows a stop control immediately without flashing a working title,
        //    marks unread replies arriving while minimized, and restores composer on click.
        panel.toggleOrbCollapse()
        #expect(panel.glassForm == .orb)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)

        panel.presentationTime = { .zero }
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .inProgress, activeTask: "Clicking Export"))
        try await Task.sleep(for: .milliseconds(20), clock: .continuous)
        #expect(panel.glassForm == .orb)
        #expect(panel.statusLabel.isHidden)
        #expect(!panel.stopButton.isHidden)
        #expect(panel.stopButton.isEnabled)

        h.transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "后台导出已完成。", final: true))
        h.transport.simulateServerEnvelope(.sessionStatus(interactionStatus: .idle, activeTask: nil))
        try await Task.sleep(for: .milliseconds(20), clock: .continuous)
        #expect(panel.glassForm == .orb)
        #expect(panel.hasUnreadReplyInOrb)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)

        panel.toggleOrbCollapse()
        #expect(panel.glassForm == .expanded)
        #expect(!panel.hasUnreadReplyInOrb)
        #expect(panel.replyTextView.string.contains("后台导出已完成。"))

        panel.clearTranscript()
        #expect(panel.glassForm == .collapsed)
        #expect(panel.transcriptEntries.isEmpty)
        #expect(panel.frame.size == LauncherPanel.defaultPanelSize)
        await h.coordinator.shutdown()
    }

    @Test("VoiceAudioEngine extracts channel 0 from multi-channel VoiceProcessingIO buffers, SessionCoordinator streams full-duplex mic audio during TTS when hardware AEC is active, and non-fatal LIVE_UPSTREAM_ERROR preserves active CUA commands")
    @MainActor
    func hardwareAecFullDuplexBargeInAndNonFatalLiveErrorIsolation() async throws {
        // 1. Verify 7-channel 48kHz deinterleaved Float32 VoiceProcessingIO buffer -> 1ch 48kHz mono -> 16kHz PCM16 conversion
        let sevenChLayout = try #require(
            AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 7)
        )
        let sevenChFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            interleaved: false,
            channelLayout: sevenChLayout
        )
        let mono48kFormat = try #require(
            AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)
        )
        let target16kFormat = try #require(
            AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)
        )
        let converter = try #require(AVAudioConverter(from: mono48kFormat, to: target16kFormat))
        let multiBuf = try #require(AVAudioPCMBuffer(pcmFormat: sevenChFormat, frameCapacity: 4_800))
        multiBuf.frameLength = 4_800
        if let ch0 = multiBuf.floatChannelData?[0], let ch1 = multiBuf.floatChannelData?[1] {
            for i in 0..<4_800 {
                ch0[i] = sin(2.0 * .pi * 440.0 * Float(i) / 48_000.0) * 0.5
                ch1[i] = 0.0
            }
        }
        let extractedMono = try #require(
            VoiceAudioEngine.extractMonoFloatBuffer(multiBuf, monoFormat: mono48kFormat)
        )
        #expect(extractedMono.format.channelCount == 1)
        #expect(extractedMono.frameLength == 4_800)
        let pcm16Samples = VoiceAudioEngine.convertHardwareBufferToPCM16Samples(
            extractedMono,
            converter: converter,
            targetFormat: target16kFormat
        )
        #expect(pcm16Samples.count >= 1_300 && pcm16Samples.count <= 1_632)

        // 2. Verify SessionCoordinator streams pure near-end mic audio during TTS when hardware AEC is active
        //    (while still flushing ScreenAudioMixer desktop audio!), and isolates CUA tasks from LIVE_UPSTREAM_ERROR.
        final class HardwareAecVoiceMock: VoiceAudioControlling, @unchecked Sendable {
            private let lock = NSLock()
            private var _echoSuppressed = false
            private var _hardwareAec = true
            private var handler: (@Sendable (Data, Float) -> Void)?

            var isEchoSuppressionActive: Bool {
                get { lock.withLock { _echoSuppressed } }
                set { lock.withLock { _echoSuppressed = newValue } }
            }

            var isHardwareEchoCancellationActive: Bool {
                get { lock.withLock { _hardwareAec } }
                set { lock.withLock { _hardwareAec = newValue } }
            }

            func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws {
                lock.withLock { handler = onPCM16Chunk }
            }

            func stopCapture() {
                lock.withLock { handler = nil }
            }

            func enqueuePlaybackPCM24(_ pcm24Data: Data) {
                lock.withLock { _echoSuppressed = true }
            }

            func flushPlaybackImmediately() {
                lock.withLock { _echoSuppressed = false }
            }

            func shutdown() {}

            func emitMicChunk(_ data: Data, level: Float) {
                let cb = lock.withLock { handler }
                cb?(data, level)
            }
        }

        let suiteName = "dev.skypilot.tests.hwaec.\(UUID().uuidString)"
        let isolatedDefaults = try #require(UserDefaults(suiteName: suiteName))
        defer { isolatedDefaults.removePersistentDomain(forName: suiteName) }

        let transport = MockWebSocketTransport()
        let voice = HardwareAecVoiceMock()
        let executor = MockDesktopActionExecutor()
        executor.artificialDelayMs = 150
        let capturer = MockScreenCapturer()
        let mixer = ScreenAudioMixer()

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.sampleDisplay,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            screenAudioMixer: mixer,
            userDefaults: isolatedDefaults,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        defer { Task { @MainActor in await coordinator.shutdown() } }

        coordinator.isSystemAudioEnabled = true
        try await coordinator.startSession()
        _ = await transport.waitForSentCount(1)
        transport.simulateServerEnvelope(
            .sessionReady(sessionId: "sess_aec", modelLive: "qwen3.5-omni-plus-realtime", modelCua: "deepseek-flash")
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)

        capturer.emitFrame(CapturedScreenFrame(
            frameId: 1,
            captureNtpMs: 1_000,
            displayGeneration: 1,
            geometry: Self.sampleDisplay,
            widthPx: 1440,
            heightPx: 900,
            jpegData: Data([1])
        ))
        _ = await transport.waitForSentCount(2)

        try coordinator.startMicrophoneCapture()

        // Start TTS playback (`isEchoSuppressionActive == true`) AND queue system audio
        let sysBuf = try Self.makePlanar48kAudioSampleBuffer(frameCount: 4_800, amplitude: 0.7)
        #expect(mixer.ingestSystemAudioSampleBuffer(sysBuf) == noErr)
        transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: Data(count: 4_800).base64EncodedString()))
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(voice.isEchoSuppressionActive == true)

        // Emit near-end user barge-in mic chunk during active TTS while hardware AEC is enabled:
        // System audio MUST be flushed (`mixer.queuedSampleCount == 0`), AND pure mic audio MUST be sent upstream!
        #expect(mixer.ingestSystemAudioSampleBuffer(sysBuf) == noErr)
        let pureMic = Data(repeating: 0x2A, count: 3_200)
        let beforeBargeInCount = transport.sentEnvelopes.count
        voice.emitMicChunk(pureMic, level: 0.55)
        let afterBargeInSent = await transport.waitForSentCount(beforeBargeInCount + 1, timeoutMs: 600)
        let sentMicDuringTTS = afterBargeInSent.suffix(from: beforeBargeInCount).compactMap { env -> Data? in
            if case let .mediaAudio(b64, rate) = env, rate == 16_000 {
                return Data(base64Encoded: b64)
            }
            return nil
        }
        #expect(sentMicDuringTTS == [pureMic])
        #expect(mixer.queuedSampleCount == 0)

        // 3. Dispatch an in-flight CUA command, then emit non-fatal LIVE_UPSTREAM_ERROR while connected:
        //    In-flight CUA command MUST NOT be cancelled!
        let baselineBeforeClick = transport.sentEnvelopes.count
        let clickPayload = CommandDispatchPayload(
            commandId: "cmd_cua_live_warn",
            basisFrameId: 1,
            basisCaptureNtpMs: 1_000,
            displayGeneration: 1,
            op: .ready,
            intent: "Click search result",
            userConfirmed: false,
            action: .click(point: NormalizedPoint(x: 500, y: 500), button: .left)
        )
        transport.simulateServerEnvelope(.commandDispatch(clickPayload))
        try await Task.sleep(for: .milliseconds(30), clock: .continuous)

        transport.simulateServerEnvelope(
            .sessionError(code: "LIVE_UPSTREAM_ERROR", message: "SkyPilot model request failed.")
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(coordinator.lastSessionErrorMessage?.contains("LIVE_UPSTREAM_ERROR") == true)

        let afterClickDone = await transport.waitForSentCount(baselineBeforeClick + 1, timeoutMs: 800)
        let result = try #require(
            afterClickDone.suffix(from: baselineBeforeClick)
                .compactMap(\.commandResultValue)
                .first { $0.commandId == "cmd_cua_live_warn" }
        )
        #expect(result.status == .ok)

        // Subsequent user speech, assistant transcript, or incoming voice audio clears transient LIVE_UPSTREAM_ERROR
        transport.simulateServerEnvelope(.voiceTranscript(role: .assistant, text: "已找到新科大厦", final: false))
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(coordinator.lastSessionErrorMessage == nil)

        transport.simulateServerEnvelope(
            .sessionError(code: "LIVE_UPSTREAM_ERROR", message: "SkyPilot model request failed.")
        )
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(coordinator.lastSessionErrorMessage?.contains("LIVE_UPSTREAM_ERROR") == true)

        let tinyPcm24 = Data([0, 0, 0, 0]).base64EncodedString()
        transport.simulateServerEnvelope(.voiceAudio(pcm24Base64: tinyPcm24))
        try await Task.sleep(for: .milliseconds(25), clock: .continuous)
        #expect(coordinator.lastSessionErrorMessage == nil)
    }
}
