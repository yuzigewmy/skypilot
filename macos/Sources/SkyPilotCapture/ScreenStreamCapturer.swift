import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import os
@preconcurrency import ScreenCaptureKit
import SkyPilotProtocol

// MARK: - Captured Screen Frame Payload

public struct CapturedScreenFrame: Sendable, Equatable {
    public let frameId: Int
    public let captureNtpMs: Int64
    public let displayGeneration: Int
    public let geometry: DisplayGeometry
    public let widthPx: Int
    public let heightPx: Int
    public let jpegData: Data

    public init(
        frameId: Int,
        captureNtpMs: Int64,
        displayGeneration: Int,
        geometry: DisplayGeometry,
        widthPx: Int,
        heightPx: Int,
        jpegData: Data
    ) {
        self.frameId = frameId
        self.captureNtpMs = captureNtpMs
        self.displayGeneration = displayGeneration
        self.geometry = geometry
        self.widthPx = widthPx
        self.heightPx = heightPx
        self.jpegData = jpegData
    }
}

// MARK: - Capture Errors

public enum ScreenStreamCaptureError: Error, Sendable, Equatable {
    case noShareableDisplayAvailable
}

// MARK: - Self-Excluding ScreenCaptureKit Streamer

public final class ScreenStreamCapturer: NSObject, @unchecked Sendable {
    private struct State {
        var frameCounter: Int = 0
        var displayGeneration: Int = 0
        var currentGeometry: DisplayGeometry?

        var excludedWindowIDs: Set<CGWindowID> = []
        var excludedRevision: UInt64 = 0
        var maxWidthPx: Int = 1440
        var fps: Double = 2.0
        var jpegQuality: Double = 0.72

        var activeStreamGeneration: UInt64 = 0
        var stream: SCStream?
        var outputHandler: StreamOutputHandler?
        var latestFrame: CapturedScreenFrame?
        var latestFrameCapturedAt: ContinuousClock.Instant?
        var onFrame: (@Sendable (CapturedScreenFrame) -> Void)?
    }

    private let stateLock = OSAllocatedUnfairLock(uncheckedState: State())
    private let sampleQueue = DispatchQueue(
        label: "dev.skypilot.mac.capture.sample-queue",
        qos: .userInitiated
    )
    private let ciContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false
    ])

    var excludedRevisionForTesting: UInt64 {
        stateLock.withLockUnchecked { $0.excludedRevision }
    }

    public override init() {
        super.init()
    }

    // MARK: - Proportional Even-Pixel Downscaling & Frame Status Math

    public static func computeTargetPixelSize(
        sourceWidthPx: Int,
        sourceHeightPx: Int,
        maxWidthPx: Int
    ) -> (widthPx: Int, heightPx: Int) {
        guard sourceWidthPx > 0, sourceHeightPx > 0 else {
            return (widthPx: 2, heightPx: 2)
        }

        let cappedMaxWidth = max(2, (maxWidthPx / 2) * 2)

        if sourceWidthPx <= cappedMaxWidth {
            let evenWidth = max(2, (sourceWidthPx / 2) * 2)
            let evenHeight = max(2, (sourceHeightPx / 2) * 2)
            return (widthPx: evenWidth, heightPx: evenHeight)
        }

        let targetWidth = cappedMaxWidth
        let scale = Double(targetWidth) / Double(sourceWidthPx)
        let rawScaledHeight = Double(sourceHeightPx) * scale
        let targetHeight = max(2, Int((rawScaledHeight / 2.0).rounded()) * 2)
        return (widthPx: targetWidth, heightPx: targetHeight)
    }

    static func shouldAcceptFrameStatus(_ rawStatus: Int?) -> Bool {
        guard let rawStatus, let status = SCFrameStatus(rawValue: rawStatus) else {
            return false
        }
        switch status {
        case .complete, .started:
            return true
        case .idle, .blank, .suspended, .stopped:
            return false
        @unknown default:
            return false
        }
    }

    // MARK: - Stream Lifecycle

    public func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int = 1440,
        fps: Double = 2.0,
        jpegQuality: Double = 0.72,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        // Cleanly tear down any pre-existing stream before starting a new one.
        await stop()

        let clampedMaxWidth = max(2, maxWidthPx)
        let clampedFps = max(0.1, min(60.0, fps.isFinite ? fps : 2.0))
        let clampedQuality = max(0.1, min(1.0, jpegQuality.isFinite ? jpegQuality : 0.72))

        let streamGeneration = stateLock.withLockUnchecked { state -> UInt64 in
            state.activeStreamGeneration &+= 1
            state.excludedWindowIDs = excludedWindowIDs
            state.excludedRevision &+= 1
            state.maxWidthPx = clampedMaxWidth
            state.fps = clampedFps
            state.jpegQuality = clampedQuality
            return state.activeStreamGeneration
        }

        let shareable = try await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: false
        )
        guard let scDisplay = Self.selectTargetDisplay(from: shareable.displays, preferredID: nil) else {
            throw ScreenStreamCaptureError.noShareableDisplayAvailable
        }

        let postShareableSnapshot = stateLock.withLockUnchecked { state -> (Set<CGWindowID>, UInt64)? in
            guard state.activeStreamGeneration == streamGeneration else {
                return nil
            }
            return (state.excludedWindowIDs, state.excludedRevision)
        }
        guard let (currentExcluded, capturedExcludedRevision) = postShareableSnapshot else {
            return
        }

        let filter = Self.makeSelfExcludingFilter(
            display: scDisplay,
            allWindows: shareable.windows,
            excludedWindowIDs: currentExcluded
        )
        let geometry = Self.resolveDisplayGeometry(for: scDisplay)
        let configuration = Self.makeStreamConfiguration(
            geometry: geometry,
            maxWidthPx: clampedMaxWidth,
            fps: clampedFps
        )

        let handler = StreamOutputHandler(
            capturer: self,
            displayID: scDisplay.displayID,
            fallbackGeometry: geometry,
            streamGeneration: streamGeneration
        )

        let newStream = SCStream(
            filter: filter,
            configuration: configuration,
            delegate: handler
        )
        try newStream.addStreamOutput(
            handler,
            type: .screen,
            sampleHandlerQueue: sampleQueue
        )

        let installResult = stateLock.withLockUnchecked { state -> (installed: Bool, displacedStream: SCStream?) in
            guard state.activeStreamGeneration == streamGeneration else {
                return (false, nil)
            }
            let displaced = state.stream
            state.stream = newStream
            state.outputHandler = handler
            state.onFrame = onFrame
            return (true, displaced)
        }

        if let displaced = installResult.displacedStream, displaced !== newStream {
            try? await displaced.stopCapture()
        }
        guard installResult.installed else {
            return
        }

        do {
            try await newStream.startCapture()
        } catch {
            stateLock.withLockUnchecked { state in
                if state.activeStreamGeneration == streamGeneration, state.stream === newStream {
                    state.stream = nil
                    state.outputHandler = nil
                    state.onFrame = nil
                }
            }
            throw error
        }

        let postStartCheck = stateLock.withLockUnchecked {
            state -> (isCurrent: Bool, pendingSync: (UInt64, Set<CGWindowID>)?) in
            guard state.activeStreamGeneration == streamGeneration, state.stream === newStream else {
                return (false, nil)
            }
            if state.excludedRevision != capturedExcludedRevision {
                return (true, (state.excludedRevision, state.excludedWindowIDs))
            }
            return (true, nil)
        }

        if !postStartCheck.isCurrent {
            try? await newStream.stopCapture()
            return
        }

        if let (pendingRevision, pendingExcluded) = postStartCheck.pendingSync {
            await pushExcludedFilterIfCurrent(
                expectedStream: newStream,
                expectedGeneration: streamGeneration,
                expectedRevision: pendingRevision,
                windowIDs: pendingExcluded,
                activeDisplayID: scDisplay.displayID
            )
        }
    }

    public func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {
        let snapshot = stateLock.withLockUnchecked {
            state -> (SCStream?, UInt64, UInt64, CGDirectDisplayID?) in
            state.excludedWindowIDs = windowIDs
            state.excludedRevision &+= 1
            let displayID = state.outputHandler?.displayID ?? state.currentGeometry?.id
            return (state.stream, state.activeStreamGeneration, state.excludedRevision, displayID)
        }

        guard let activeStream = snapshot.0 else {
            return
        }

        await pushExcludedFilterIfCurrent(
            expectedStream: activeStream,
            expectedGeneration: snapshot.1,
            expectedRevision: snapshot.2,
            windowIDs: windowIDs,
            activeDisplayID: snapshot.3
        )
    }

    private func pushExcludedFilterIfCurrent(
        expectedStream: SCStream,
        expectedGeneration: UInt64,
        expectedRevision: UInt64,
        windowIDs: Set<CGWindowID>,
        activeDisplayID: CGDirectDisplayID?
    ) async {
        guard let shareable = try? await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: false
        ),
        let scDisplay = Self.selectTargetDisplay(from: shareable.displays, preferredID: activeDisplayID)
        else {
            return
        }

        let stillCurrent = stateLock.withLockUnchecked { state -> Bool in
            state.activeStreamGeneration == expectedGeneration
                && state.stream === expectedStream
                && state.excludedRevision == expectedRevision
        }
        guard stillCurrent else {
            return
        }

        let updatedFilter = Self.makeSelfExcludingFilter(
            display: scDisplay,
            allWindows: shareable.windows,
            excludedWindowIDs: windowIDs
        )
        try? await expectedStream.updateContentFilter(updatedFilter)
    }

    public func captureNow() async -> CapturedScreenFrame? {
        let nowInstant = ContinuousClock.now
        let (cachedFrame, cachedAt, preferredDisplayID, excludedWindowIDs, maxWidthPx, fps, jpegQuality) =
            stateLock.withLockUnchecked { state in
                (
                    state.latestFrame,
                    state.latestFrameCapturedAt,
                    state.outputHandler?.displayID ?? state.currentGeometry?.id,
                    state.excludedWindowIDs,
                    state.maxWidthPx,
                    state.fps,
                    state.jpegQuality
                )
            }

        if let cachedFrame, let cachedAt, nowInstant - cachedAt < .milliseconds(40) {
            return cachedFrame
        }

        guard let shareable = try? await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: false
        ),
        let scDisplay = Self.selectTargetDisplay(from: shareable.displays, preferredID: preferredDisplayID)
        else {
            return cachedFrame
        }

        let filter = Self.makeSelfExcludingFilter(
            display: scDisplay,
            allWindows: shareable.windows,
            excludedWindowIDs: excludedWindowIDs
        )
        let geometry = Self.resolveDisplayGeometry(for: scDisplay)
        let configuration = Self.makeStreamConfiguration(
            geometry: geometry,
            maxWidthPx: maxWidthPx,
            fps: fps
        )

        guard let cgImage = try? await SCScreenshotManager.captureImage(
            contentFilter: filter,
            configuration: configuration
        ) else {
            return cachedFrame
        }

        let ciImage = CIImage(cgImage: cgImage)
        guard let jpegData = encodeJPEG(ciImage: ciImage, quality: jpegQuality) else {
            return cachedFrame
        }

        let captureNtpMs = Self.currentNtpMilliseconds()
        let capturedInstant = ContinuousClock.now
        let meta = allocateFrameMetadata(for: geometry)
        let captured = CapturedScreenFrame(
            frameId: meta.frameId,
            captureNtpMs: captureNtpMs,
            displayGeneration: meta.displayGeneration,
            geometry: geometry,
            widthPx: cgImage.width,
            heightPx: cgImage.height,
            jpegData: jpegData
        )

        stateLock.withLockUnchecked { state in
            state.latestFrame = captured
            state.latestFrameCapturedAt = capturedInstant
        }
        return captured
    }

    public func stop() async {
        let streamToStop = stateLock.withLockUnchecked { state -> SCStream? in
            state.activeStreamGeneration &+= 1
            let active = state.stream
            state.stream = nil
            state.outputHandler = nil
            state.onFrame = nil
            state.latestFrame = nil
            state.latestFrameCapturedAt = nil
            return active
        }

        if let streamToStop {
            try? await streamToStop.stopCapture()
        }
    }

    // MARK: - Internal Frame Sequence & Sample Buffer Handling

    func allocateFrameMetadata(for geometry: DisplayGeometry) -> (frameId: Int, displayGeneration: Int) {
        stateLock.withLockUnchecked { state in
            Self.advanceSequenceLocked(&state, geometry: geometry)
        }
    }

    private static func advanceSequenceLocked(
        _ state: inout State,
        geometry: DisplayGeometry
    ) -> (frameId: Int, displayGeneration: Int) {
        state.frameCounter += 1

        if state.displayGeneration == 0 || state.currentGeometry != geometry {
            state.displayGeneration += 1
            state.currentGeometry = geometry
        }

        return (frameId: state.frameCounter, displayGeneration: state.displayGeneration)
    }

    fileprivate func handleStreamDidStop(streamGeneration: UInt64) {
        stateLock.withLockUnchecked { state in
            guard state.activeStreamGeneration == streamGeneration else {
                return
            }
            state.stream = nil
            state.outputHandler = nil
        }
    }

    fileprivate func handleSampleBuffer(
        _ sampleBuffer: CMSampleBuffer,
        displayID: CGDirectDisplayID,
        fallbackGeometry: DisplayGeometry,
        streamGeneration: UInt64
    ) {
        guard CMSampleBufferIsValid(sampleBuffer),
              Self.shouldAcceptFrameStatus(Self.extractRawFrameStatus(from: sampleBuffer)),
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        else {
            return
        }

        let qualityAndActive = stateLock.withLockUnchecked { state -> Double? in
            guard state.activeStreamGeneration == streamGeneration, state.stream != nil else {
                return nil
            }
            return state.jpegQuality
        }
        guard let jpegQuality = qualityAndActive else {
            return
        }

        let widthPx = CVPixelBufferGetWidth(imageBuffer)
        let heightPx = CVPixelBufferGetHeight(imageBuffer)
        guard widthPx > 0, heightPx > 0 else {
            return
        }

        let ciImage = CIImage(cvPixelBuffer: imageBuffer)
        guard let jpegData = encodeJPEG(ciImage: ciImage, quality: jpegQuality) else {
            return
        }

        let liveGeometry = Self.resolveLiveDisplayGeometry(
            displayID: displayID,
            fallback: fallbackGeometry
        )
        let captureNtpMs = Self.currentNtpMilliseconds()
        let capturedInstant = ContinuousClock.now

        let outcome = stateLock.withLockUnchecked {
            state -> (
                callback: (@Sendable (CapturedScreenFrame) -> Void),
                frame: CapturedScreenFrame,
                configUpdate: (SCStream, SCStreamConfiguration)?
            )? in
            guard state.activeStreamGeneration == streamGeneration,
                  let activeStream = state.stream,
                  let callback = state.onFrame
            else {
                return nil
            }

            let previousGeometry = state.currentGeometry
            let meta = Self.advanceSequenceLocked(&state, geometry: liveGeometry)
            let frame = CapturedScreenFrame(
                frameId: meta.frameId,
                captureNtpMs: captureNtpMs,
                displayGeneration: meta.displayGeneration,
                geometry: liveGeometry,
                widthPx: widthPx,
                heightPx: heightPx,
                jpegData: jpegData
            )
            state.latestFrame = frame
            state.latestFrameCapturedAt = capturedInstant

            let configUpdate: (SCStream, SCStreamConfiguration)?
            if let previousGeometry,
               (previousGeometry.widthPoints != liveGeometry.widthPoints
                || previousGeometry.heightPoints != liveGeometry.heightPoints
                || previousGeometry.scaleFactor != liveGeometry.scaleFactor) {
                let newConfig = Self.makeStreamConfiguration(
                    geometry: liveGeometry,
                    maxWidthPx: state.maxWidthPx,
                    fps: state.fps
                )
                configUpdate = (activeStream, newConfig)
            } else {
                configUpdate = nil
            }

            return (callback, frame, configUpdate)
        }

        guard let outcome else {
            return
        }

        if let (activeStream, updatedConfig) = outcome.configUpdate {
            Task {
                try? await activeStream.updateConfiguration(updatedConfig)
            }
        }

        outcome.callback(outcome.frame)
    }

    // MARK: - Display, Filter & Encoding Helpers

    private static func extractRawFrameStatus(from sampleBuffer: CMSampleBuffer) -> Int? {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(
            sampleBuffer,
            createIfNecessary: false
        ) as? [[AnyHashable: Any]],
        let first = attachments.first
        else {
            return nil
        }
        let rawValue = first[SCStreamFrameInfo.status.rawValue] ?? first[SCStreamFrameInfo.status]
        if let intVal = rawValue as? Int {
            return intVal
        }
        if let numVal = rawValue as? NSNumber {
            return numVal.intValue
        }
        return nil
    }

    private static func selectTargetDisplay(
        from displays: [SCDisplay],
        preferredID: CGDirectDisplayID?
    ) -> SCDisplay? {
        guard !displays.isEmpty else {
            return nil
        }
        if let preferredID,
           let matched = displays.first(where: { $0.displayID == preferredID }) {
            return matched
        }
        let mainID = CGMainDisplayID()
        return displays.first(where: { $0.displayID == mainID }) ?? displays.first
    }

    private static func makeSelfExcludingFilter(
        display: SCDisplay,
        allWindows: [SCWindow],
        excludedWindowIDs: Set<CGWindowID>
    ) -> SCContentFilter {
        let excludedWindows = allWindows.filter { excludedWindowIDs.contains($0.windowID) }
        return SCContentFilter(display: display, excludingWindows: excludedWindows)
    }

    private static func resolveDisplayGeometry(for scDisplay: SCDisplay) -> DisplayGeometry {
        let fallback = DisplayGeometry(
            id: scDisplay.displayID,
            originX: 0.0,
            originY: 0.0,
            widthPoints: max(1.0, Double(scDisplay.width)),
            heightPoints: max(1.0, Double(scDisplay.height)),
            scaleFactor: 2.0
        )
        return resolveLiveDisplayGeometry(displayID: scDisplay.displayID, fallback: fallback)
    }

    private static func resolveLiveDisplayGeometry(
        displayID: CGDirectDisplayID,
        fallback: DisplayGeometry
    ) -> DisplayGeometry {
        let bounds = CGDisplayBounds(displayID)
        let widthPoints = bounds.width.isFinite && bounds.width > 0
            ? Double(bounds.width)
            : fallback.widthPoints
        let heightPoints = bounds.height.isFinite && bounds.height > 0
            ? Double(bounds.height)
            : fallback.heightPoints
        let originX = bounds.origin.x.isFinite ? Double(bounds.origin.x) : fallback.originX
        let originY = bounds.origin.y.isFinite ? Double(bounds.origin.y) : fallback.originY

        var scaleFactor = fallback.scaleFactor
        if let mode = CGDisplayCopyDisplayMode(displayID), mode.width > 0, mode.pixelWidth > 0 {
            let computed = Double(mode.pixelWidth) / Double(mode.width)
            if computed.isFinite, computed > 0 {
                scaleFactor = computed
            }
        }

        return DisplayGeometry(
            id: displayID,
            originX: originX,
            originY: originY,
            widthPoints: widthPoints,
            heightPoints: heightPoints,
            scaleFactor: scaleFactor
        )
    }

    private static func makeStreamConfiguration(
        geometry: DisplayGeometry,
        maxWidthPx: Int,
        fps: Double
    ) -> SCStreamConfiguration {
        let sourceWidthPx = max(2, Int((geometry.widthPoints * geometry.scaleFactor).rounded()))
        let sourceHeightPx = max(2, Int((geometry.heightPoints * geometry.scaleFactor).rounded()))
        let targetSize = computeTargetPixelSize(
            sourceWidthPx: sourceWidthPx,
            sourceHeightPx: sourceHeightPx,
            maxWidthPx: maxWidthPx
        )

        let config = SCStreamConfiguration()
        config.width = targetSize.widthPx
        config.height = targetSize.heightPx
        // Hide system cursor so neither physical cursor nor AI overlay flickers into model frames.
        config.showsCursor = false
        config.capturesAudio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.queueDepth = 3
        let clampedFps = max(0.1, min(60.0, fps.isFinite ? fps : 2.0))
        config.minimumFrameInterval = CMTime(seconds: 1.0 / clampedFps, preferredTimescale: 600)
        return config
    }

    /// Cap raw JPEG bytes at 180 KB (~240 KB Base64) so every screen frame fits safely under
    /// Realtime WebSocket single-frame limits (e.g. Alibaba Cloud Qwen-Omni 256 KB Base64 cap).
    public static let maxRealtimeJPEGBytes: Int = 180_000

    private func encodeJPEG(ciImage: CIImage, quality: Double) -> Data? {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let clampedQuality = max(0.1, min(1.0, quality))

        func render(_ image: CIImage, q: Double) -> Data? {
            let options: [CIImageRepresentationOption: Any] = [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): q
            ]
            return ciContext.jpegRepresentation(
                of: image,
                colorSpace: colorSpace,
                options: options
            )
        }

        guard var bestData = render(ciImage, q: clampedQuality) else {
            return nil
        }
        if bestData.count <= Self.maxRealtimeJPEGBytes {
            return bestData
        }

        for candidateQuality in [0.52, 0.36, 0.24] where candidateQuality < clampedQuality {
            if let compressed = render(ciImage, q: candidateQuality) {
                bestData = compressed
                if compressed.count <= Self.maxRealtimeJPEGBytes {
                    return compressed
                }
            }
        }

        let downscaled = ciImage.transformed(by: CGAffineTransform(scaleX: 0.72, y: 0.72))
        for fallbackQuality in [0.42, 0.24] {
            if let scaledData = render(downscaled, q: fallbackQuality) {
                bestData = scaledData
                if scaledData.count <= Self.maxRealtimeJPEGBytes {
                    return scaledData
                }
            }
        }

        return bestData
    }

    private static func currentNtpMilliseconds() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }
}

// MARK: - Internal SCStreamOutput & SCStreamDelegate Bridge

private final class StreamOutputHandler: NSObject, SCStreamOutput, SCStreamDelegate {
    private weak var capturer: ScreenStreamCapturer?
    let displayID: CGDirectDisplayID
    private let fallbackGeometry: DisplayGeometry
    private let streamGeneration: UInt64

    init(
        capturer: ScreenStreamCapturer,
        displayID: CGDirectDisplayID,
        fallbackGeometry: DisplayGeometry,
        streamGeneration: UInt64
    ) {
        self.capturer = capturer
        self.displayID = displayID
        self.fallbackGeometry = fallbackGeometry
        self.streamGeneration = streamGeneration
        super.init()
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen else {
            return
        }
        capturer?.handleSampleBuffer(
            sampleBuffer,
            displayID: displayID,
            fallbackGeometry: fallbackGeometry,
            streamGeneration: streamGeneration
        )
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        capturer?.handleStreamDidStop(streamGeneration: streamGeneration)
    }
}
