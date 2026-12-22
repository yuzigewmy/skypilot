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
        var compositeModelCursor: Bool = true
        var modelCursorNormalizedPoint: NormalizedPoint?
        var systemAudioEnabled: Bool = false
        var systemAudioRevision: UInt64 = 0
        var audioOutputAttached: Bool = false
        var onAudioSampleBuffer: (@Sendable (CMSampleBuffer) -> Void)?

        var configRevision: UInt64 = 0
        var appliedConfigRevision: UInt64 = 0
        var configUpdateChainTask: Task<Void, Never>?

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
    private let audioSampleQueue = DispatchQueue(
        label: "dev.skypilot.mac.capture.audio-sample-queue",
        qos: .userInteractive
    )
    private let ciContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false
    ])

    var excludedRevisionForTesting: UInt64 {
        stateLock.withLockUnchecked { $0.excludedRevision }
    }

    var systemAudioEnabledForTesting: Bool {
        stateLock.withLockUnchecked { $0.systemAudioEnabled }
    }

    static func effectiveCapturesSystemAudio(
        requested: Bool,
        audioOutputAttached: Bool
    ) -> Bool {
        requested && audioOutputAttached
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

        let postShareableSnapshot = stateLock.withLockUnchecked {
            state -> (Set<CGWindowID>, UInt64, Bool, UInt64)? in
            guard state.activeStreamGeneration == streamGeneration else {
                return nil
            }
            return (
                state.excludedWindowIDs,
                state.excludedRevision,
                state.systemAudioEnabled,
                state.systemAudioRevision
            )
        }
        guard let (
            currentExcluded,
            capturedExcludedRevision,
            currentSystemAudioEnabled,
            capturedAudioRevision
        ) = postShareableSnapshot else {
            return
        }

        let filter = Self.makeSelfExcludingFilter(
            display: scDisplay,
            allWindows: shareable.windows,
            excludedWindowIDs: currentExcluded
        )
        let geometry = Self.resolveDisplayGeometry(for: scDisplay)
        let handler = StreamOutputHandler(
            capturer: self,
            displayID: scDisplay.displayID,
            fallbackGeometry: geometry,
            streamGeneration: streamGeneration
        )

        let built = try buildLiveStream(
            filter: filter,
            geometry: geometry,
            maxWidthPx: clampedMaxWidth,
            fps: clampedFps,
            requestAudio: currentSystemAudioEnabled,
            handler: handler
        )
        var activeNewStream = built.stream

        let installResult = stateLock.withLockUnchecked { state -> (installed: Bool, displacedStream: SCStream?) in
            guard state.activeStreamGeneration == streamGeneration else {
                return (false, nil)
            }
            let displaced = state.stream
            state.stream = activeNewStream
            state.outputHandler = handler
            state.audioOutputAttached = built.audioAttached
            state.configRevision = 0
            state.appliedConfigRevision = 0
            state.configUpdateChainTask?.cancel()
            state.configUpdateChainTask = nil
            state.onFrame = onFrame
            return (true, displaced)
        }

        if let displaced = installResult.displacedStream, displaced !== activeNewStream {
            try? await displaced.stopCapture()
        }
        guard installResult.installed else {
            return
        }

        do {
            try await activeNewStream.startCapture()
        } catch {
            if built.capturesAudio {
                // Safe audio fallback: never let an audio capture failure kill screen video capture.
                do {
                    let fallbackBuilt = try buildLiveStream(
                        filter: filter,
                        geometry: geometry,
                        maxWidthPx: clampedMaxWidth,
                        fps: clampedFps,
                        requestAudio: false,
                        handler: handler
                    )
                    let swapped = stateLock.withLockUnchecked { state -> Bool in
                        guard state.activeStreamGeneration == streamGeneration,
                              state.stream === activeNewStream
                        else {
                            return false
                        }
                        state.stream = fallbackBuilt.stream
                        state.audioOutputAttached = fallbackBuilt.audioAttached
                        return true
                    }
                    guard swapped else {
                        return
                    }
                    activeNewStream = fallbackBuilt.stream
                    try await activeNewStream.startCapture()
                } catch {
                    let failedStream = activeNewStream
                    stateLock.withLockUnchecked { state in
                        if state.activeStreamGeneration == streamGeneration, state.stream === failedStream {
                            state.stream = nil
                            state.outputHandler = nil
                            state.audioOutputAttached = false
                            state.configUpdateChainTask?.cancel()
                            state.configUpdateChainTask = nil
                            state.onFrame = nil
                        }
                    }
                    throw error
                }
            } else {
                let failedStream = activeNewStream
                stateLock.withLockUnchecked { state in
                    if state.activeStreamGeneration == streamGeneration, state.stream === failedStream {
                        state.stream = nil
                        state.outputHandler = nil
                        state.audioOutputAttached = false
                        state.configUpdateChainTask?.cancel()
                        state.configUpdateChainTask = nil
                        state.onFrame = nil
                    }
                }
                throw error
            }
        }

        let startedStream = activeNewStream
        let postStartCheck = stateLock.withLockUnchecked {
            state -> (
                isCurrent: Bool,
                pendingSync: (UInt64, Set<CGWindowID>)?,
                pendingConfigTask: Task<Void, Never>?
            ) in
            guard state.activeStreamGeneration == streamGeneration, state.stream === startedStream else {
                return (false, nil, nil)
            }
            let excludedSync: (UInt64, Set<CGWindowID>)? =
                state.excludedRevision != capturedExcludedRevision
                ? (state.excludedRevision, state.excludedWindowIDs)
                : nil
            let configTask: Task<Void, Never>? =
                state.systemAudioRevision != capturedAudioRevision
                ? scheduleSerializedConfigSyncLocked(&state, expectedGeneration: streamGeneration)
                : nil
            return (true, excludedSync, configTask)
        }

        if !postStartCheck.isCurrent {
            try? await startedStream.stopCapture()
            return
        }

        if let (pendingRevision, pendingExcluded) = postStartCheck.pendingSync {
            await pushExcludedFilterIfCurrent(
                expectedStream: startedStream,
                expectedGeneration: streamGeneration,
                expectedRevision: pendingRevision,
                windowIDs: pendingExcluded,
                activeDisplayID: scDisplay.displayID
            )
        }

        if let pendingConfigTask = postStartCheck.pendingConfigTask {
            await pendingConfigTask.value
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

    /// Updates the normalized `0..1000` AI cursor coordinates to composite onto outbound model frames
    /// (matching Skydive's `skydive.compositeVideoCursor` / `ModelCursor`), while keeping the physical
    /// user display completely untouched.
    public func updateModelCursorNormalizedPosition(_ point: NormalizedPoint?) {
        stateLock.withLockUnchecked { state in
            state.modelCursorNormalizedPoint = point
        }
    }

    public func setCompositeModelCursorEnabled(_ enabled: Bool) {
        stateLock.withLockUnchecked { state in
            state.compositeModelCursor = enabled
        }
    }

    public func setAudioSampleBufferHandler(
        _ handler: (@Sendable (CMSampleBuffer) -> Void)?
    ) {
        stateLock.withLockUnchecked { state in
            state.onAudioSampleBuffer = handler
        }
    }

    public func setSystemAudioEnabled(_ enabled: Bool) async {
        let syncTask = stateLock.withLockUnchecked { state -> Task<Void, Never>? in
            state.systemAudioEnabled = enabled
            state.systemAudioRevision &+= 1
            guard state.stream != nil, state.outputHandler != nil else {
                return nil
            }
            return scheduleSerializedConfigSyncLocked(
                &state,
                expectedGeneration: state.activeStreamGeneration
            )
        }

        if let syncTask {
            await syncTask.value
        }
    }

    private func buildLiveStream(
        filter: SCContentFilter,
        geometry: DisplayGeometry,
        maxWidthPx: Int,
        fps: Double,
        requestAudio: Bool,
        handler: StreamOutputHandler
    ) throws -> (stream: SCStream, audioAttached: Bool, capturesAudio: Bool) {
        if requestAudio {
            let audioConfig = Self.makeStreamConfiguration(
                geometry: geometry,
                maxWidthPx: maxWidthPx,
                fps: fps,
                capturesSystemAudio: true
            )
            let candidate = SCStream(
                filter: filter,
                configuration: audioConfig,
                delegate: handler
            )
            try candidate.addStreamOutput(
                handler,
                type: .screen,
                sampleHandlerQueue: sampleQueue
            )
            if (try? candidate.addStreamOutput(
                handler,
                type: .audio,
                sampleHandlerQueue: audioSampleQueue
            )) != nil {
                return (candidate, true, true)
            }
        }

        let videoOnlyConfig = Self.makeStreamConfiguration(
            geometry: geometry,
            maxWidthPx: maxWidthPx,
            fps: fps,
            capturesSystemAudio: false
        )
        let videoStream = SCStream(
            filter: filter,
            configuration: videoOnlyConfig,
            delegate: handler
        )
        try videoStream.addStreamOutput(
            handler,
            type: .screen,
            sampleHandlerQueue: sampleQueue
        )
        let attachedAudio = (try? videoStream.addStreamOutput(
            handler,
            type: .audio,
            sampleHandlerQueue: audioSampleQueue
        )) != nil
        return (videoStream, attachedAudio, false)
    }

    private func scheduleSerializedConfigSyncLocked(
        _ state: inout State,
        expectedGeneration: UInt64
    ) -> Task<Void, Never> {
        state.configRevision &+= 1
        let targetRevision = state.configRevision
        let previousTask = state.configUpdateChainTask
        let nextTask = Task { [weak self] in
            _ = await previousTask?.result
            await self?.applyLatestStreamConfiguration(
                expectedGeneration: expectedGeneration,
                minimumRevision: targetRevision
            )
        }
        state.configUpdateChainTask = nextTask
        return nextTask
    }

    private func applyLatestStreamConfiguration(
        expectedGeneration: UInt64,
        minimumRevision: UInt64
    ) async {
        while !Task.isCancelled {
            let snapshot = stateLock.withLockUnchecked {
                state -> (
                    stream: SCStream,
                    handler: StreamOutputHandler,
                    revision: UInt64,
                    geometry: DisplayGeometry,
                    maxWidthPx: Int,
                    fps: Double,
                    requestedAudio: Bool,
                    audioAttached: Bool
                )? in
                guard state.activeStreamGeneration == expectedGeneration,
                      let activeStream = state.stream,
                      let handler = state.outputHandler,
                      state.appliedConfigRevision < state.configRevision,
                      state.appliedConfigRevision < minimumRevision || state.configRevision > state.appliedConfigRevision
                else {
                    return nil
                }
                let geometry = state.currentGeometry ?? handler.fallbackGeometry
                return (
                    activeStream,
                    handler,
                    state.configRevision,
                    geometry,
                    state.maxWidthPx,
                    state.fps,
                    state.systemAudioEnabled,
                    state.audioOutputAttached
                )
            }

            guard let snapshot else {
                return
            }

            var effectiveAudioAttached = snapshot.audioAttached
            if snapshot.requestedAudio && !effectiveAudioAttached {
                if (try? snapshot.stream.addStreamOutput(
                    snapshot.handler,
                    type: .audio,
                    sampleHandlerQueue: audioSampleQueue
                )) != nil {
                    effectiveAudioAttached = true
                    stateLock.withLockUnchecked { state in
                        if state.activeStreamGeneration == expectedGeneration,
                           state.stream === snapshot.stream {
                            state.audioOutputAttached = true
                        }
                    }
                }
            }

            let effectiveCapturesAudio = Self.effectiveCapturesSystemAudio(
                requested: snapshot.requestedAudio,
                audioOutputAttached: effectiveAudioAttached
            )
            let updatedConfig = Self.makeStreamConfiguration(
                geometry: snapshot.geometry,
                maxWidthPx: snapshot.maxWidthPx,
                fps: snapshot.fps,
                capturesSystemAudio: effectiveCapturesAudio
            )
            try? await snapshot.stream.updateConfiguration(updatedConfig)

            let shouldContinue = stateLock.withLockUnchecked { state -> Bool in
                guard state.activeStreamGeneration == expectedGeneration,
                      state.stream === snapshot.stream
                else {
                    return false
                }
                state.appliedConfigRevision = max(state.appliedConfigRevision, snapshot.revision)
                return state.configRevision > state.appliedConfigRevision
            }
            if !shouldContinue {
                return
            }
        }
    }

    /// Draws a high-contrast macOS-style AI pointer arrow (dark fill, crisp white halo, cyan accent badge)
    /// onto `image` with the arrow tip anchored at `normalizedPoint` (`0..1000`, top-left origin).
    public static func compositeModelCursor(
        onto image: CIImage,
        normalizedPoint: NormalizedPoint?
    ) -> CIImage {
        guard let normalizedPoint else {
            return image
        }
        let extent = image.extent
        let width = Int(extent.width.rounded())
        let height = Int(extent.height.rounded())
        guard width >= 16, height >= 16 else {
            return image
        }

        let clampedX = Double(min(1000, max(0, normalizedPoint.x)))
        let clampedY = Double(min(1000, max(0, normalizedPoint.y)))

        // CIImage / CoreGraphics bitmap uses bottom-left origin; NormalizedPoint uses top-left origin.
        let tipX = extent.origin.x + (clampedX / 1000.0) * Double(width)
        let tipY = extent.origin.y + (1.0 - clampedY / 1000.0) * Double(height)

        let cursorScale = max(0.85, min(2.0, Double(width) / 1152.0))
        let canvasSide = max(32, Int(ceil(44.0 * cursorScale)))
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

        guard let ctx = CGContext(
            data: nil,
            width: canvasSide,
            height: canvasSide,
            bitsPerComponent: 8,
            bytesPerRow: canvasSide * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return image
        }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)

        // Anchor arrow tip near top-left of sprite at (4, canvasSide - 4) in CG bottom-left coordinates.
        let pad = CGFloat(4.0 * cursorScale)
        let ox = pad
        let oy = CGFloat(canvasSide) - pad
        let s = CGFloat(cursorScale)

        let arrow = CGMutablePath()
        arrow.move(to: CGPoint(x: ox, y: oy))
        arrow.addLine(to: CGPoint(x: ox, y: oy - 21.0 * s))
        arrow.addLine(to: CGPoint(x: ox + 5.6 * s, y: oy - 16.0 * s))
        arrow.addLine(to: CGPoint(x: ox + 9.4 * s, y: oy - 24.5 * s))
        arrow.addLine(to: CGPoint(x: ox + 12.8 * s, y: oy - 23.0 * s))
        arrow.addLine(to: CGPoint(x: ox + 9.0 * s, y: oy - 14.6 * s))
        arrow.addLine(to: CGPoint(x: ox + 15.6 * s, y: oy - 14.6 * s))
        arrow.closeSubpath()

        // Outer white halo for contrast over dark UIs
        ctx.saveGState()
        ctx.addPath(arrow)
        ctx.setLineJoin(.round)
        ctx.setLineWidth(max(2.2, 2.8 * s))
        ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.98))
        ctx.strokePath()
        ctx.restoreGState()

        // Solid dark core for contrast over light UIs
        ctx.saveGState()
        ctx.addPath(arrow)
        ctx.setFillColor(CGColor(red: 0.07, green: 0.09, blue: 0.14, alpha: 0.96))
        ctx.fillPath()
        ctx.restoreGState()

        // Subtle cyan AI beacon dot at cursor tail so model distinguishes AI cursor from static icons
        let dotRadius = 3.2 * s
        let dotRect = CGRect(
            x: ox + 13.5 * s - dotRadius,
            y: oy - 23.5 * s - dotRadius,
            width: dotRadius * 2.0,
            height: dotRadius * 2.0
        )
        ctx.setFillColor(CGColor(red: 0.15, green: 0.72, blue: 0.98, alpha: 0.98))
        ctx.fillEllipse(in: dotRect)
        ctx.setLineWidth(max(1.0, 1.2 * s))
        ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.95))
        ctx.strokeEllipse(in: dotRect)

        guard let cursorCG = ctx.makeImage() else {
            return image
        }

        let sprite = CIImage(cgImage: cursorCG).transformed(
            by: CGAffineTransform(
                translationX: CGFloat(tipX) - ox,
                y: CGFloat(tipY) - oy
            )
        )
        return sprite.composited(over: image).cropped(to: extent)
    }

    public func captureNow() async -> CapturedScreenFrame? {
        let nowInstant = ContinuousClock.now
        let (cachedFrame, cachedAt, preferredDisplayID, excludedWindowIDs, maxWidthPx, fps, jpegQuality, cursorToComposite) =
            stateLock.withLockUnchecked { state in
                (
                    state.latestFrame,
                    state.latestFrameCapturedAt,
                    state.outputHandler?.displayID ?? state.currentGeometry?.id,
                    state.excludedWindowIDs,
                    state.maxWidthPx,
                    state.fps,
                    state.jpegQuality,
                    state.compositeModelCursor ? state.modelCursorNormalizedPoint : nil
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
        let configuration = makeScreenshotConfiguration(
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

        let rawCIImage = CIImage(cgImage: cgImage)
        let ciImage = Self.compositeModelCursor(onto: rawCIImage, normalizedPoint: cursorToComposite)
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
        let (streamToStop, chainTask) = stateLock.withLockUnchecked {
            state -> (SCStream?, Task<Void, Never>?) in
            state.activeStreamGeneration &+= 1
            let active = state.stream
            let task = state.configUpdateChainTask
            state.stream = nil
            state.outputHandler = nil
            state.audioOutputAttached = false
            state.configRevision = 0
            state.appliedConfigRevision = 0
            state.configUpdateChainTask = nil
            state.onFrame = nil
            state.latestFrame = nil
            state.latestFrameCapturedAt = nil
            return (active, task)
        }

        chainTask?.cancel()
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
        let chainTask = stateLock.withLockUnchecked { state -> Task<Void, Never>? in
            guard state.activeStreamGeneration == streamGeneration else {
                return nil
            }
            let task = state.configUpdateChainTask
            state.stream = nil
            state.outputHandler = nil
            state.audioOutputAttached = false
            state.configRevision = 0
            state.appliedConfigRevision = 0
            state.configUpdateChainTask = nil
            return task
        }
        chainTask?.cancel()
    }

    fileprivate func handleAudioSampleBuffer(
        _ sampleBuffer: CMSampleBuffer,
        streamGeneration: UInt64
    ) {
        guard CMSampleBufferIsValid(sampleBuffer) else {
            return
        }
        let callback = stateLock.withLockUnchecked { state -> (@Sendable (CMSampleBuffer) -> Void)? in
            guard state.activeStreamGeneration == streamGeneration,
                  state.stream != nil,
                  state.systemAudioEnabled
            else {
                return nil
            }
            return state.onAudioSampleBuffer
        }
        callback?(sampleBuffer)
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

        let qualityAndCursor = stateLock.withLockUnchecked { state -> (Double, NormalizedPoint?)? in
            guard state.activeStreamGeneration == streamGeneration, state.stream != nil else {
                return nil
            }
            let cursorPt = state.compositeModelCursor ? state.modelCursorNormalizedPoint : nil
            return (state.jpegQuality, cursorPt)
        }
        guard let (jpegQuality, cursorToComposite) = qualityAndCursor else {
            return
        }

        let widthPx = CVPixelBufferGetWidth(imageBuffer)
        let heightPx = CVPixelBufferGetHeight(imageBuffer)
        guard widthPx > 0, heightPx > 0 else {
            return
        }

        let rawCIImage = CIImage(cvPixelBuffer: imageBuffer)
        let ciImage = Self.compositeModelCursor(onto: rawCIImage, normalizedPoint: cursorToComposite)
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
                frame: CapturedScreenFrame
            )? in
            guard state.activeStreamGeneration == streamGeneration,
                  state.stream != nil,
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

            if let previousGeometry,
               (previousGeometry.widthPoints != liveGeometry.widthPoints
                || previousGeometry.heightPoints != liveGeometry.heightPoints
                || previousGeometry.scaleFactor != liveGeometry.scaleFactor) {
                _ = scheduleSerializedConfigSyncLocked(
                    &state,
                    expectedGeneration: streamGeneration
                )
            }

            return (callback, frame)
        }

        guard let outcome else {
            return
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

    func makeScreenshotConfiguration(
        geometry: DisplayGeometry,
        maxWidthPx: Int,
        fps: Double
    ) -> SCStreamConfiguration {
        Self.makeStreamConfiguration(
            geometry: geometry,
            maxWidthPx: maxWidthPx,
            fps: fps,
            capturesSystemAudio: false
        )
    }

    public static func makeStreamConfiguration(
        geometry: DisplayGeometry,
        maxWidthPx: Int,
        fps: Double,
        capturesSystemAudio: Bool = false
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
        config.capturesAudio = capturesSystemAudio
        if capturesSystemAudio {
            config.excludesCurrentProcessAudio = true
            config.sampleRate = 48_000
            config.channelCount = 2
        } else {
            config.excludesCurrentProcessAudio = false
        }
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
    let fallbackGeometry: DisplayGeometry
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
        switch type {
        case .screen:
            capturer?.handleSampleBuffer(
                sampleBuffer,
                displayID: displayID,
                fallbackGeometry: fallbackGeometry,
                streamGeneration: streamGeneration
            )
        case .audio:
            capturer?.handleAudioSampleBuffer(
                sampleBuffer,
                streamGeneration: streamGeneration
            )
        default:
            return
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        capturer?.handleStreamDidStop(streamGeneration: streamGeneration)
    }
}
