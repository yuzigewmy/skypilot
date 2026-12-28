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

package struct FrameFocus: Sendable, Equatable {
    package let pid: pid_t
    package let windowID: CGWindowID?
    package let fieldID: Int?

    package init(pid: pid_t, windowID: CGWindowID?, fieldID: Int?) {
        self.pid = pid
        self.windowID = windowID
        self.fieldID = fieldID
    }
}

public struct CapturedScreenFrame: Sendable, Equatable {
    package var focus: FrameFocus?
    public let frameId: Int
    public let captureNtpMs: Int64
    public let displayGeneration: Int
    public let geometry: DisplayGeometry
    public let widthPx: Int
    public let heightPx: Int
    public let jpegData: Data
    public let multiDisplayLayout: MultiDisplayLayout?
    public let displays: [DisplaySummary]?
    public let activeDisplayId: UInt32?
    public let mouseDisplayId: UInt32?
    public let isPeekingDisplay: Bool?
    public let changedRect: NormalizedRect?
    public let busyAnimation: Bool?
    public let captureScope: CaptureScope

    public init(
        frameId: Int,
        captureNtpMs: Int64,
        displayGeneration: Int,
        geometry: DisplayGeometry,
        widthPx: Int,
        heightPx: Int,
        jpegData: Data,
        multiDisplayLayout: MultiDisplayLayout? = nil,
        displays: [DisplaySummary]? = nil,
        activeDisplayId: UInt32? = nil,
        mouseDisplayId: UInt32? = nil,
        isPeekingDisplay: Bool? = nil,
        changedRect: NormalizedRect? = nil,
        busyAnimation: Bool? = nil,
        captureScope: CaptureScope = .desktop
    ) {
        self.frameId = frameId
        self.captureNtpMs = captureNtpMs
        self.displayGeneration = displayGeneration
        self.geometry = geometry
        self.widthPx = widthPx
        self.heightPx = heightPx
        self.jpegData = jpegData
        self.multiDisplayLayout = multiDisplayLayout
        self.changedRect = changedRect
        self.busyAnimation = busyAnimation
        self.captureScope = captureScope

        if let multiDisplayLayout, multiDisplayLayout.isMultiDisplay {
            self.displays = displays ?? multiDisplayLayout.displaySummaries
            self.activeDisplayId = activeDisplayId ?? multiDisplayLayout.activeDisplay.id
            self.mouseDisplayId = mouseDisplayId ?? multiDisplayLayout.mouseDisplayID
            self.isPeekingDisplay = isPeekingDisplay ?? multiDisplayLayout.isPeekingDisplay
        } else {
            self.displays = displays
            self.activeDisplayId = activeDisplayId
            self.mouseDisplayId = mouseDisplayId
            self.isPeekingDisplay = isPeekingDisplay
        }
    }
}

// MARK: - Capture Errors

public enum ScreenStreamCaptureError: Error, Sendable, Equatable {
    case screenRecordingPermissionRequired
    case noShareableDisplayAvailable
    case singleAppUnavailable
}

// MARK: - Self-Excluding ScreenCaptureKit Streamer

public final class ScreenStreamCapturer: NSObject, SingleAppCapturing, @unchecked Sendable {
    struct FrameOrder<Sample> {
        private var streamInFlight = false
        private var pending: Sample?
        private var latest: ContinuousClock.Instant?

        mutating func offer(_ sample: Sample) -> Bool {
            pending = sample
            guard !streamInFlight else { return false }
            streamInFlight = true
            return true
        }

        mutating func nextSample() -> Sample? {
            if pending == nil { streamInFlight = false }
            defer { pending = nil }
            return pending
        }

        mutating func invalidate(at instant: ContinuousClock.Instant) {
            pending = nil
            latest = instant
        }

        func isFresh(_ instant: ContinuousClock.Instant) -> Bool {
            latest.map { instant > $0 } ?? true
        }

        mutating func commit(_ instant: ContinuousClock.Instant) -> Bool {
            guard isFresh(instant) else { return false }
            latest = instant
            return true
        }
    }

    private struct StreamSample {
        let source: CIImage
        let scope: CaptureScope
        let crop: SingleAppCrop?
        let displays: [DisplayGeometry]
        let displayID: CGDirectDisplayID
        let fallbackGeometry: DisplayGeometry
        let streamGeneration: UInt64
        let generation: Int
        let capturedInstant: ContinuousClock.Instant
        let captureNtpMs: Int64
    }

    private struct State {
        var scope: CaptureScope = .desktop
        var onInvalidated: (@Sendable () -> Void)?
        var crop: SingleAppCrop?
        var scopedFilter: SCContentFilter?
        var exitSource: DispatchSourceProcess?
        var stopTask: Task<Void, Never>?
        var frameOrder = FrameOrder<StreamSample>()
        var frameCounter: Int = 0
        var displayGeneration: Int = 0
        var currentGeometry: DisplayGeometry?
        var currentOrderedDisplays: [DisplayGeometry]?
        var isSwitchingDisplay: Bool = false

        var isPeekingDisplay: Bool = false
        var mouseDisplayIDAtPeekStart: CGDirectDisplayID?
        var allDisplayGeometries: [DisplayGeometry] = []
        var mouseDisplayID: CGDirectDisplayID?
        var secondaryThumbnails: [UInt32: DisplayThumbnailSnapshot] = [:]
        var secondaryThumbnailTask: Task<Void, Never>?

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
        var capturesSystemAudio = false
        var onSharing: (@Sendable (Bool, Bool) -> Void)?
        var onAudioSampleBuffer: (@Sendable (CMSampleBuffer) -> Void)?

        var configRevision: UInt64 = 0
        var appliedConfigRevision: UInt64 = 0
        var configUpdateChainTask: Task<Void, Never>?

        var activeStreamGeneration: UInt64 = 0
        var stream: SCStream?
        var outputHandler: StreamOutputHandler?
        var latestFrame: CapturedScreenFrame?
        var frameGate = FrameChangeGate()
        var onFrame: (@Sendable (CapturedScreenFrame) -> Void)?
    }

    private let stateLock = OSAllocatedUnfairLock(uncheckedState: State())
    private let secureFields = SecureFieldMonitor()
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

    private let preflightScreenCapture: @Sendable () -> Bool

    public override convenience init() {
        self.init(preflightScreenCapture: { CGPreflightScreenCaptureAccess() })
    }

    init(preflightScreenCapture: @escaping @Sendable () -> Bool) {
        self.preflightScreenCapture = preflightScreenCapture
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

        #if SKYPILOT_AGH_COMPANION
        // The AGH user-image policy limits both axes, including portrait displays and tall windows.
        let maxWidthPx = min(maxWidthPx, Int(1456.0 * Double(sourceWidthPx) / Double(sourceHeightPx)))
        #endif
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

    var streamGeneration: UInt64 {
        stateLock.withLockUnchecked { $0.activeStreamGeneration }
    }

    public func setCaptureScope(_ scope: CaptureScope, onInvalidated: @escaping @Sendable () -> Void) {
        stateLock.withLockUnchecked { state in
            Self.revokeStream(&state)
            state.scope = scope
            state.onInvalidated = onInvalidated
            if scope != .desktop { state.systemAudioEnabled = false }
        }
    }

    public func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int = 1440,
        fps: Double = 2.0,
        jpegQuality: Double = 0.72,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        let clampedMaxWidth = max(2, maxWidthPx)
        let clampedFps = max(0.1, min(60.0, fps.isFinite ? fps : 2.0))
        let clampedQuality = max(0.1, min(1.0, jpegQuality.isFinite ? jpegQuality : 0.72))

        let (streamGeneration, scope, stopping) = stateLock.withLockUnchecked { state in
            Self.revokeStream(&state)
            state.excludedWindowIDs = excludedWindowIDs
            state.excludedRevision &+= 1
            state.maxWidthPx = clampedMaxWidth
            state.fps = clampedFps
            state.jpegQuality = clampedQuality
            return (state.activeStreamGeneration, state.scope, state.stopTask)
        }
        await stopping?.value
        guard scope != .awaitingSelection else { throw ScreenStreamCaptureError.singleAppUnavailable }
        guard preflightScreenCapture() else { throw ScreenStreamCaptureError.screenRecordingPermissionRequired }

        let shareable: SCShareableContent
        do {
            shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        } catch {
            if scope != .desktop { throw ScreenStreamCaptureError.singleAppUnavailable }
            throw error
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

        let filter: SCContentFilter
        let geometry: DisplayGeometry
        let displays: [DisplayGeometry]
        let crop = scope.target?.currentCrop()
        if let target = scope.target {
            guard let crop else { throw ScreenStreamCaptureError.singleAppUnavailable }
            geometry = crop.geometry
            displays = [geometry]
            filter = try target.filter(in: shareable, displayID: geometry.id)
        } else {
            displays = shareable.displays.map(Self.resolveDisplayGeometry)
            let mouseID = Self.resolveMouseDisplayID(in: displays, fallbackID: CGMainDisplayID())
            guard let scDisplay = Self.selectTargetDisplay(from: shareable.displays, preferredID: mouseID) else {
                throw ScreenStreamCaptureError.noShareableDisplayAvailable
            }
            geometry = Self.resolveDisplayGeometry(for: scDisplay)
            filter = Self.makeSelfExcludingFilter(
                display: scDisplay, allWindows: shareable.windows, excludedWindowIDs: currentExcluded
            )
        }
        let handler = StreamOutputHandler(
            capturer: self,
            displayID: geometry.id,
            fallbackGeometry: geometry,
            streamGeneration: streamGeneration
        )

        let built = try buildLiveStream(
            filter: filter,
            geometry: geometry,
            maxWidthPx: clampedMaxWidth,
            fps: clampedFps,
            requestAudio: currentSystemAudioEnabled,
            crop: crop,
            handler: handler
        )
        var activeNewStream = built.stream

        let installResult = stateLock.withLockUnchecked { state -> (installed: Bool, displacedStream: SCStream?) in
            guard state.activeStreamGeneration == streamGeneration else {
                return (false, nil)
            }
            let displaced = state.stream
            state.allDisplayGeometries = displays
            state.mouseDisplayID = geometry.id
            state.crop = crop
            state.scopedFilter = crop == nil ? nil : filter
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
                if scope != .desktop { throw ScreenStreamCaptureError.singleAppUnavailable }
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
            if state.appliedConfigRevision == 0 {
                state.capturesSystemAudio = startedStream === built.stream && built.capturesAudio
            }
            let excludedSync: (UInt64, Set<CGWindowID>)? =
                scope == .desktop && state.excludedRevision != capturedExcludedRevision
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
                activeDisplayID: geometry.id
            )
        }

        if let pendingConfigTask = postStartCheck.pendingConfigTask {
            await pendingConfigTask.value
        }

        publishSharing()
        startRefreshLoop(expectedGeneration: streamGeneration, target: scope.target)
    }

    public func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {
        let snapshot = stateLock.withLockUnchecked {
            state -> (SCStream?, UInt64, UInt64, CGDirectDisplayID?) in
            state.excludedWindowIDs = windowIDs
            state.excludedRevision &+= 1
            let displayID = state.outputHandler?.displayID ?? state.currentGeometry?.id
            return (state.scope == .desktop ? state.stream : nil, state.activeStreamGeneration, state.excludedRevision, displayID)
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

        let updatedFilter = Self.makeSelfExcludingFilter(
            display: scDisplay,
            allWindows: shareable.windows,
            excludedWindowIDs: windowIDs
        )
        let update = stateLock.withLockUnchecked { state -> Task<Void, Never>? in
            guard state.activeStreamGeneration == expectedGeneration,
                  state.stream === expectedStream, state.scope == .desktop, !state.isSwitchingDisplay,
                  state.outputHandler?.displayID == scDisplay.displayID,
                  state.excludedRevision == expectedRevision else { return nil }
            let previous = state.configUpdateChainTask
            let task = Task {
                await previous?.value
                try? await expectedStream.updateContentFilter(updatedFilter)
            }
            state.configUpdateChainTask = task
            return task
        }
        await update?.value
    }

    /// Updates the normalized `0..1000` AI cursor coordinates to composite onto outbound model frames
    /// (matching Skydive's `skydive.compositeVideoCursor` / `ModelCursor`), while keeping the physical
    /// user display completely untouched.
    public func updateModelCursorNormalizedPosition(_ point: NormalizedPoint?) {
        stateLock.withLockUnchecked { state in
            if state.modelCursorNormalizedPoint != point { state.frameGate.recordInput() }
            state.modelCursorNormalizedPoint = point
        }
    }

    public func setCompositeModelCursorEnabled(_ enabled: Bool) {
        stateLock.withLockUnchecked { state in
            state.compositeModelCursor = enabled
        }
    }

    public func setSharingHandler(_ handler: @escaping @Sendable (Bool, Bool) -> Void) {
        stateLock.withLockUnchecked { $0.onSharing = handler }
    }

    private func publishSharing() {
        let (handler, screen, audio) = stateLock.withLockUnchecked {
            ($0.onSharing, $0.stream != nil, $0.capturesSystemAudio && $0.systemAudioEnabled)
        }
        handler?(screen, audio)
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
            guard state.scope == .desktop else { return nil }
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
        crop: SingleAppCrop? = nil,
        handler: StreamOutputHandler
    ) throws -> (stream: SCStream, audioAttached: Bool, capturesAudio: Bool) {
        if requestAudio && crop == nil {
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

        let videoOnlyConfig = crop?.configuration(maxWidthPx: maxWidthPx, fps: fps) ?? Self.makeStreamConfiguration(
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
        if crop != nil { return (videoStream, false, false) }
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
                guard state.activeStreamGeneration == expectedGeneration, state.scope == .desktop,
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
            let applied = (try? await snapshot.stream.updateConfiguration(updatedConfig)) != nil

            let shouldContinue = stateLock.withLockUnchecked { state -> Bool in
                guard state.activeStreamGeneration == expectedGeneration,
                      state.stream === snapshot.stream
                else {
                    return false
                }
                if applied { state.capturesSystemAudio = effectiveCapturesAudio }
                state.appliedConfigRevision = max(state.appliedConfigRevision, snapshot.revision)
                return state.configRevision > state.appliedConfigRevision
            }
            if !shouldContinue {
                publishSharing()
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

    public func switchActiveDisplay(displayID: UInt32, isPeeking: Bool) async -> CapturedScreenFrame? {
        await captureNow(periodic: false, switchTarget: (displayID, isPeeking))?.frame
    }

    public func captureNow() async -> CapturedScreenFrame? {
        await captureNow(periodic: false)?.frame
    }

    public func captureReticle(at point: NormalizedPoint, in display: DisplayGeometry, generation: Int) async -> Data? {
        await captureNow(periodic: false, reticle: (point, display, generation))?.reticle
    }

    static func reticleCrop(_ maskedImage: CIImage, at point: NormalizedPoint, in display: DisplayGeometry) -> CIImage {
        let target = CoordinateMapper.toScreenPoint(point, in: display)
        let x = ((target.x - display.originX) * display.scaleFactor).rounded()
        let y = ((target.y - display.originY) * display.scaleFactor).rounded()
        let extent = CGRect(x: 0, y: 0, width: 320, height: 240)
        let centered = maskedImage.transformed(by: CGAffineTransform(
            translationX: 160 - x, y: 120 - (maskedImage.extent.height - y)
        )).composited(over: CIImage(color: .black)).cropped(to: extent)
        let magenta = CIImage(color: CIColor(red: 1, green: 0, blue: 1))
        let horizontal = magenta.cropped(to: CGRect(x: 144, y: 118, width: 32, height: 4))
        let vertical = magenta.cropped(to: CGRect(x: 158, y: 104, width: 4, height: 32))
        return horizontal.composited(over: vertical.composited(over: centered))
    }

    public func invalidatePendingFrames() -> Int {
        stateLock.withLockUnchecked { state in
            state.frameOrder.invalidate(at: .now)
            state.latestFrame = nil
            state.frameGate.recordInput()
            return state.frameCounter
        }
    }

    private struct CaptureResult {
        var frame: CapturedScreenFrame?
        var reticle: Data?
    }

    private func captureNow(
        periodic: Bool,
        expectedGeneration: UInt64? = nil,
        switchTarget: (displayID: UInt32, isPeeking: Bool)? = nil,
        reticle: (point: NormalizedPoint, display: DisplayGeometry, generation: Int)? = nil
    ) async -> CaptureResult? {
        guard let snapshot = stateLock.withLockUnchecked({ state -> State? in
            guard !state.isSwitchingDisplay else { return nil }
            if let expectedGeneration, state.activeStreamGeneration != expectedGeneration { return nil }
            if state.scope != .desktop {
                guard state.crop != nil, state.stream != nil, switchTarget == nil else { return nil }
            }
            if switchTarget != nil {
                guard state.stream != nil, state.outputHandler != nil else { return nil }
                state.isSwitchingDisplay = true
            }
            return state
        }) else { return nil }
        defer {
            if switchTarget != nil {
                stateLock.withLockUnchecked { state in
                    if state.activeStreamGeneration == snapshot.activeStreamGeneration {
                        state.isSwitchingDisplay = false
                        if state.excludedRevision != snapshot.excludedRevision, let stream = state.stream {
                            let generation = state.activeStreamGeneration
                            let revision = state.excludedRevision
                            let excluded = state.excludedWindowIDs
                            let displayID = state.outputHandler?.displayID
                            Task {
                                await self.pushExcludedFilterIfCurrent(
                                    expectedStream: stream, expectedGeneration: generation,
                                    expectedRevision: revision, windowIDs: excluded, activeDisplayID: displayID
                                )
                            }
                        }
                    }
                }
            }
        }

        var cachedFrame: CaptureResult? {
            guard snapshot.scope == .desktop, !periodic, switchTarget == nil, reticle == nil else { return nil }
            return stateLock.withLockUnchecked { state in
                guard state.activeStreamGeneration == snapshot.activeStreamGeneration else { return nil }
                return state.latestFrame.map { CaptureResult(frame: $0) }
            }
        }
        if let cachedFrame, let cachedAt = snapshot.frameGate.publishedAt,
           ContinuousClock.now - cachedAt < .milliseconds(40) {
            return cachedFrame
        }

        if let reticle {
            guard snapshot.stream != nil, snapshot.displayGeneration == reticle.generation,
                  snapshot.currentGeometry == reticle.display else { return nil }
        }
        let allGeometries: [DisplayGeometry]
        let geometry: DisplayGeometry
        let mouseDisplayID: CGDirectDisplayID
        let filter: SCContentFilter
        let configuration: SCStreamConfiguration
        if snapshot.scope != .desktop {
            guard let crop = snapshot.crop, let scopedFilter = snapshot.scopedFilter,
                  validate(snapshot.scope, crop: crop, generation: snapshot.activeStreamGeneration) else { return nil }
            geometry = crop.geometry
            allGeometries = [geometry]
            mouseDisplayID = geometry.id
            filter = scopedFilter
            configuration = crop.configuration(maxWidthPx: snapshot.maxWidthPx, fps: snapshot.fps)
        } else {
            guard snapshot.stream != nil || preflightScreenCapture() else { return nil }
            let preferredDisplayID = switchTarget?.displayID ?? snapshot.outputHandler?.displayID ?? snapshot.currentGeometry?.id
            guard let shareable = try? await SCShareableContent.excludingDesktopWindows(
                false,
                onScreenWindowsOnly: false
            ),
            let scDisplay = Self.selectTargetDisplay(from: shareable.displays, preferredID: preferredDisplayID)
            else {
                return cachedFrame
            }

            allGeometries = shareable.displays.map(Self.resolveDisplayGeometry)
            geometry = Self.resolveDisplayGeometry(for: scDisplay)
            mouseDisplayID = Self.resolveMouseDisplayID(in: allGeometries, fallbackID: geometry.id)

            if switchTarget != nil {
                await refreshSecondaryThumbnailsOnce(
                    shareable: shareable,
                    activeDisplayID: geometry.id,
                    excludedWindowIDs: snapshot.excludedWindowIDs,
                    expectedGeneration: snapshot.activeStreamGeneration
                )
            }

            filter = Self.makeSelfExcludingFilter(
                display: scDisplay,
                allWindows: shareable.windows,
                excludedWindowIDs: snapshot.excludedWindowIDs
            )
            let effectiveCaptureMaxW = allGeometries.count >= 2
                ? MultiDisplayLayout.defaultMaxLargeDimensionPx
                : snapshot.maxWidthPx
            configuration = makeScreenshotConfiguration(
                geometry: geometry,
                maxWidthPx: effectiveCaptureMaxW,
                fps: snapshot.fps
            )
        }

        if let reticle {
            guard geometry == reticle.display else { return nil }
            configuration.width = Int((geometry.widthPoints * geometry.scaleFactor).rounded())
            configuration.height = Int((geometry.heightPoints * geometry.scaleFactor).rounded())
        }

        guard streamGeneration == snapshot.activeStreamGeneration else { return nil }
        let capturedInstant = ContinuousClock.now
        let captureNtpMs = Self.currentNtpMilliseconds()
        guard let cgImage = try? await SCScreenshotManager.captureImage(
            contentFilter: filter,
            configuration: configuration
        ) else {
            return cachedFrame
        }

        guard streamGeneration == snapshot.activeStreamGeneration,
              let redactor = await secureFields.snapshot(for: allGeometries, targetPID: snapshot.scope.target?.pid),
              let safeImage = redactor.redact(cgImage, on: geometry, context: ciContext) else { return nil }
        // Crops share the active filter and secure-field mask. Never publish them as full frames.
        if let reticle {
            let crop = Self.reticleCrop(CIImage(cgImage: safeImage), at: reticle.point, in: geometry)
            guard let encoded = MultiDisplayCompositor.encodeJPEGWithinBudget(
                ciImage: crop, ciContext: ciContext, initialQuality: 0.9, maxBytes: Self.maxRealtimeJPEGBytes
            ), validate(snapshot.scope, crop: snapshot.crop, generation: snapshot.activeStreamGeneration),
            stateLock.withLockUnchecked({ state in
                state.activeStreamGeneration == snapshot.activeStreamGeneration && state.stream === snapshot.stream
                    && state.crop == snapshot.crop
                    && (snapshot.scope == .desktop || state.frameOrder.isFresh(capturedInstant))
                    && state.displayGeneration == snapshot.displayGeneration && !state.isSwitchingDisplay
                    && state.excludedRevision == snapshot.excludedRevision
            }) else { return nil }
            return CaptureResult(reticle: encoded.jpegData)
        }
        let thumbnailsSnapshot = stateLock.withLockUnchecked { $0.secondaryThumbnails }

        let layout: MultiDisplayLayout?
        let baseCIImage: CIImage
        if allGeometries.count >= 2 {
            let mdLayout = MultiDisplayLayout(
                displays: allGeometries,
                activeDisplayID: geometry.id,
                mouseDisplayID: mouseDisplayID,
                isPeekingDisplay: switchTarget?.isPeeking ?? snapshot.isPeekingDisplay
            )
            layout = mdLayout
            guard let compositeCG = MultiDisplayCompositor.renderCompositeImage(
                activeImage: safeImage,
                layout: mdLayout,
                thumbnails: redactor.redact(thumbnailsSnapshot, in: mdLayout, context: ciContext),
                nowUptime: ProcessInfo.processInfo.systemUptime
            ) else { return cachedFrame }
            baseCIImage = CIImage(cgImage: compositeCG)
        } else {
            layout = nil
            baseCIImage = CIImage(cgImage: safeImage)
        }

        guard let candidate = evaluateFrame(baseCIImage, geometry: geometry, layout: layout,
                                            at: capturedInstant, force: !periodic) else { return nil }
        let cursorToComposite = snapshot.compositeModelCursor && switchTarget?.isPeeking != false
            ? snapshot.modelCursorNormalizedPoint : nil
        let ciImage = Self.compositeModelCursor(onto: baseCIImage, normalizedPoint: cursorToComposite)
        guard let encoded = MultiDisplayCompositor.encodeJPEGWithinBudget(
            ciImage: ciImage,
            ciContext: ciContext,
            initialQuality: snapshot.jpegQuality,
            maxBytes: Self.maxRealtimeJPEGBytes
        ) else {
            return cachedFrame
        }

        if switchTarget != nil {
            await snapshot.configUpdateChainTask?.value
            guard let stream = snapshot.stream, !Task.isCancelled else { return nil }
            do {
                try await stream.updateContentFilter(filter)
            } catch {
                return nil
            }
            // Drain samples queued against the old filter before changing their display label.
            sampleQueue.sync {}
        }

        guard validate(snapshot.scope, crop: snapshot.crop, generation: snapshot.activeStreamGeneration) else { return nil }
        return stateLock.withLockUnchecked { state in
            guard state.activeStreamGeneration == snapshot.activeStreamGeneration,
                  state.stream === snapshot.stream, state.crop == snapshot.crop,
                  state.displayGeneration == snapshot.displayGeneration,
                  state.isSwitchingDisplay == snapshot.isSwitchingDisplay
            else { return nil }
            state.allDisplayGeometries = allGeometries
            state.mouseDisplayID = mouseDisplayID
            if let switchTarget {
                state.outputHandler?.updateTargetDisplay(displayID: geometry.id, fallbackGeometry: geometry)
                state.isPeekingDisplay = switchTarget.isPeeking
                state.mouseDisplayIDAtPeekStart = switchTarget.isPeeking ? mouseDisplayID : nil
                state.modelCursorNormalizedPoint = cursorToComposite
            }
            guard state.frameOrder.commit(capturedInstant) else { return nil }
            let meta = Self.advanceSequenceLocked(&state, geometry: geometry, layout: layout)
            let delta = state.frameGate.publish(candidate)
            var captured = CapturedScreenFrame(
                frameId: meta.frameId,
                captureNtpMs: captureNtpMs,
                displayGeneration: meta.displayGeneration,
                geometry: geometry,
                widthPx: encoded.widthPx,
                heightPx: encoded.heightPx,
                jpegData: encoded.jpegData,
                multiDisplayLayout: layout,
                changedRect: delta.changedRect,
                busyAnimation: delta.busyAnimation,
                captureScope: state.scope
            )
            captured.focus = redactor.focus
            state.latestFrame = captured
            if switchTarget != nil {
                _ = scheduleSerializedConfigSyncLocked(&state, expectedGeneration: snapshot.activeStreamGeneration)
            }
            return CaptureResult(frame: captured)
        }
    }

    private static func revokeStream(_ state: inout State) {
        state.activeStreamGeneration &+= 1
        state.frameOrder.invalidate(at: .now)
        state.configUpdateChainTask?.cancel()
        state.secondaryThumbnailTask?.cancel()
        state.exitSource?.cancel()
        state.exitSource = nil
        if let stream = state.stream {
            state.stopTask = Task { try? await stream.stopCapture() }
        }
        state.stream = nil
        state.outputHandler = nil
        state.audioOutputAttached = false
        state.capturesSystemAudio = false
        state.configRevision = 0
        state.appliedConfigRevision = 0
        state.configUpdateChainTask = nil
        state.secondaryThumbnailTask = nil
        state.secondaryThumbnails.removeAll()
        state.isSwitchingDisplay = false
        state.isPeekingDisplay = false
        state.mouseDisplayIDAtPeekStart = nil
        state.modelCursorNormalizedPoint = nil
        state.onFrame = nil
        state.latestFrame = nil
        state.frameGate = FrameChangeGate()
        state.crop = nil
        state.scopedFilter = nil
        state.currentGeometry = nil
        state.currentOrderedDisplays = nil
        state.allDisplayGeometries = []
        state.mouseDisplayID = nil
    }

    public func stop() async {
        let task = stateLock.withLockUnchecked { state in
            Self.revokeStream(&state)
            return state.stopTask
        }
        publishSharing()
        await task?.value
    }

    // MARK: - Internal Frame Sequence & Sample Buffer Handling

    func allocateFrameMetadata(
        for geometry: DisplayGeometry,
        layout: MultiDisplayLayout? = nil
    ) -> (frameId: Int, displayGeneration: Int) {
        stateLock.withLockUnchecked { state in
            Self.advanceSequenceLocked(&state, geometry: geometry, layout: layout)
        }
    }

    private static func advanceSequenceLocked(
        _ state: inout State,
        geometry: DisplayGeometry,
        layout: MultiDisplayLayout?
    ) -> (frameId: Int, displayGeneration: Int) {
        state.frameCounter += 1

        if state.displayGeneration == 0
            || state.currentGeometry != geometry
            || state.currentOrderedDisplays != layout?.orderedDisplays
            || state.isSwitchingDisplay {
            state.displayGeneration += 1
            state.frameGate = FrameChangeGate()
            state.currentGeometry = geometry
            state.currentOrderedDisplays = layout?.orderedDisplays
        }

        return (frameId: state.frameCounter, displayGeneration: state.displayGeneration)
    }

    private func validate(_ scope: CaptureScope, crop: SingleAppCrop?, generation: UInt64) -> Bool {
        guard let target = scope.target else { return scope == .desktop }
        guard let current = target.currentCrop() else {
            handleStreamDidStop(streamGeneration: generation)
            return false
        }
        return current == crop
    }

    func handleStreamDidStop(streamGeneration: UInt64) {
        let invalidated = stateLock.withLockUnchecked { state -> (@Sendable () -> Void)? in
            guard state.activeStreamGeneration == streamGeneration else { return nil }
            Self.revokeStream(&state)
            guard state.scope.target != nil else { return nil }
            state.scope = .awaitingSelection
            return state.onInvalidated
        }
        publishSharing()
        invalidated?()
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
                  state.scope == .desktop, state.systemAudioEnabled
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
              let info = Self.frameInfo(from: sampleBuffer), Self.shouldAcceptFrameStatus(info.status),
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        else {
            return
        }

        let arrival = ContinuousClock.now
        let receivedNtpMs = Self.currentNtpMilliseconds()
        let (capturedInstant, captureNtpMs) = Self.streamCaptureTime(
            displayTime: info.displayTime, hostTime: CMClockGetTime(CMClockGetHostTimeClock()),
            receivedAt: arrival, receivedNtpMs: receivedNtpMs
        )
        let source = CIImage(cvPixelBuffer: imageBuffer)
        guard stateLock.withLockUnchecked({ state in
            guard state.activeStreamGeneration == streamGeneration, !state.isSwitchingDisplay,
                  state.outputHandler?.displayID == displayID else { return false }
            if let crop = state.crop {
                guard crop.geometry == fallbackGeometry, let time = info.displayTime, time > 0 else { return false }
            }
            return state.frameOrder.offer(StreamSample(
                source: source, scope: state.scope, crop: state.crop, displays: state.allDisplayGeometries, displayID: displayID,
                fallbackGeometry: fallbackGeometry, streamGeneration: streamGeneration,
                generation: state.displayGeneration, capturedInstant: capturedInstant, captureNtpMs: captureNtpMs
            ))
        }) else { return }
        Task {
            while let sample = stateLock.withLockUnchecked({ $0.frameOrder.nextSample() }) {
                guard validate(sample.scope, crop: sample.crop, generation: sample.streamGeneration),
                      let redactor = await secureFields.snapshot(for: sample.displays, targetPID: sample.scope.target?.pid) else { continue }
                processScreenImage(sample.source, scope: sample.scope, crop: sample.crop, redactor: redactor, displayID: sample.displayID,
                                   fallbackGeometry: sample.fallbackGeometry, streamGeneration: sample.streamGeneration,
                                   generation: sample.generation, capturedInstant: sample.capturedInstant,
                                   captureNtpMs: sample.captureNtpMs)
            }
        }
    }

    // Compare the privacy-filtered desktop, excluding our own animated pointer.
    private func evaluateFrame(
        _ image: CIImage, geometry: DisplayGeometry, layout: MultiDisplayLayout?,
        at instant: ContinuousClock.Instant, force: Bool = false
    ) -> FrameChangeGate.Candidate? {
        let luma = FrameChangeGate.luma(of: image, context: ciContext)
        return stateLock.withLockUnchecked { state in
            let changedDisplay = state.currentGeometry != geometry || state.currentOrderedDisplays != layout?.orderedDisplays
            return state.frameGate.evaluate(luma, at: instant, force: force || changedDisplay)
        }
    }

    private func processScreenImage(
        _ source: CIImage,
        scope: CaptureScope,
        crop: SingleAppCrop?,
        redactor: SecureFieldRedactor,
        displayID: CGDirectDisplayID,
        fallbackGeometry: DisplayGeometry,
        streamGeneration: UInt64,
        generation: Int,
        capturedInstant: ContinuousClock.Instant,
        captureNtpMs: Int64
    ) {
        let snapshot = stateLock.withLockUnchecked {
            state -> (
                Double,
                NormalizedPoint?,
                [DisplayGeometry],
                Bool,
                [UInt32: DisplayThumbnailSnapshot]
            )? in
            guard state.activeStreamGeneration == streamGeneration,
                  state.displayGeneration == generation,
                  !state.isSwitchingDisplay, state.stream != nil, state.outputHandler?.displayID == displayID else {
                return nil
            }
            let cursorPt = state.compositeModelCursor ? state.modelCursorNormalizedPoint : nil
            return (
                state.jpegQuality,
                cursorPt,
                state.allDisplayGeometries,
                state.isPeekingDisplay,
                state.secondaryThumbnails
            )
        }
        guard let (jpegQuality, cursorToComposite, cachedDisplays, isPeeking, thumbnails) = snapshot else {
            return
        }

        let liveGeometry = crop?.geometry ?? Self.resolveLiveDisplayGeometry(
            displayID: displayID,
            fallback: fallbackGeometry
        )
        var effectiveDisplays = cachedDisplays
        if let idx = effectiveDisplays.firstIndex(where: { $0.id == liveGeometry.id }) {
            effectiveDisplays[idx] = liveGeometry
        } else if !effectiveDisplays.isEmpty {
            effectiveDisplays.append(liveGeometry)
        }
        let liveMouseDisplayID = crop?.geometry.id ?? Self.resolveMouseDisplayID(
            in: effectiveDisplays.isEmpty ? [liveGeometry] : effectiveDisplays,
            fallbackID: liveGeometry.id
        )

        guard let rawCIImage = redactor.redact(source, on: liveGeometry) else { return }
        let layout: MultiDisplayLayout?
        let baseCIImage: CIImage
        if effectiveDisplays.count >= 2 {
            guard let activeCG = ciContext.createCGImage(
                rawCIImage,
                from: rawCIImage.extent
            ) else { return }
            let mdLayout = MultiDisplayLayout(
                displays: effectiveDisplays,
                activeDisplayID: liveGeometry.id,
                mouseDisplayID: liveMouseDisplayID,
                isPeekingDisplay: isPeeking
            )
            layout = mdLayout
            guard let compositeCG = MultiDisplayCompositor.renderCompositeImage(
                activeImage: activeCG,
                layout: mdLayout,
                thumbnails: redactor.redact(thumbnails, in: mdLayout, context: ciContext),
                nowUptime: ProcessInfo.processInfo.systemUptime
            ) else { return }
            baseCIImage = CIImage(cgImage: compositeCG)
        } else {
            layout = nil
            baseCIImage = rawCIImage
        }

        guard let candidate = evaluateFrame(baseCIImage, geometry: liveGeometry, layout: layout,
                                            at: capturedInstant) else { return }
        let ciImage = Self.compositeModelCursor(onto: baseCIImage, normalizedPoint: cursorToComposite)
        guard let encoded = MultiDisplayCompositor.encodeJPEGWithinBudget(
            ciImage: ciImage,
            ciContext: ciContext,
            initialQuality: jpegQuality,
            maxBytes: Self.maxRealtimeJPEGBytes
        ) else {
            return
        }

        guard validate(scope, crop: crop, generation: streamGeneration) else { return }
        let outcome = stateLock.withLockUnchecked {
            state -> (
                callback: (@Sendable (CapturedScreenFrame) -> Void),
                frame: CapturedScreenFrame
            )? in
            guard state.activeStreamGeneration == streamGeneration,
                  state.stream != nil, state.crop == crop,
                  state.displayGeneration == generation,
                  !state.isSwitchingDisplay, state.outputHandler?.displayID == displayID,
                  let callback = state.onFrame, state.frameOrder.commit(capturedInstant)
            else {
                return nil
            }

            state.mouseDisplayID = liveMouseDisplayID
            let previousGeometry = state.currentGeometry
            let meta = Self.advanceSequenceLocked(&state, geometry: liveGeometry, layout: layout)
            let delta = state.frameGate.publish(candidate)
            var frame = CapturedScreenFrame(
                frameId: meta.frameId,
                captureNtpMs: captureNtpMs,
                displayGeneration: meta.displayGeneration,
                geometry: liveGeometry,
                widthPx: encoded.widthPx,
                heightPx: encoded.heightPx,
                jpegData: encoded.jpegData,
                multiDisplayLayout: layout,
                changedRect: delta.changedRect,
                busyAnimation: delta.busyAnimation,
                captureScope: state.scope
            )
            frame.focus = redactor.focus
            state.latestFrame = frame

            if crop == nil, let previousGeometry,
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

    static func streamCaptureTime(
        displayTime: UInt64?, hostTime: CMTime, receivedAt: ContinuousClock.Instant, receivedNtpMs: Int64
    ) -> (instant: ContinuousClock.Instant, ntpMs: Int64) {
        guard let displayTime, displayTime > 0 else { return (receivedAt, receivedNtpMs) }
        // WindowServer displayTime is in mach ticks. Count a partial millisecond as queued time.
        let age = hostTime - CMClockMakeHostTimeFromSystemUnits(displayTime)
        let delay = max(0, age.convertScale(1_000, method: .roundTowardPositiveInfinity).value)
        return (receivedAt - .milliseconds(delay), receivedNtpMs - delay)
    }

    private static func frameInfo(from sampleBuffer: CMSampleBuffer) -> (status: Int?, displayTime: UInt64?)? {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(
            sampleBuffer,
            createIfNecessary: false
        ) as? [[AnyHashable: Any]],
        let first = attachments.first
        else {
            return nil
        }
        let rawValue = first[SCStreamFrameInfo.status.rawValue] ?? first[SCStreamFrameInfo.status]
        let displayTime = first[SCStreamFrameInfo.displayTime.rawValue] ?? first[SCStreamFrameInfo.displayTime]
        return ((rawValue as? NSNumber)?.intValue, displayTime as? UInt64)
    }

    private static func selectTargetDisplay(
        from displays: [SCDisplay],
        preferredID: CGDirectDisplayID?
    ) -> SCDisplay? {
        guard !displays.isEmpty else {
            return nil
        }
        if let preferredID {
            return displays.first(where: { $0.displayID == preferredID })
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

    func makeSecondaryThumbnailConfiguration(
        geometry: DisplayGeometry,
        maxThumbnailWidthPx: Int = 360
    ) -> SCStreamConfiguration {
        Self.makeStreamConfiguration(
            geometry: geometry,
            maxWidthPx: maxThumbnailWidthPx,
            fps: 0.5,
            capturesSystemAudio: false
        )
    }

    private func startRefreshLoop(expectedGeneration: UInt64, target: SingleAppTarget?) {
        let newTask = Task.detached(priority: .utility) { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                if let target {
                    await self.refreshSingleApp(target, generation: expectedGeneration)
                    try? await Task.sleep(for: .milliseconds(200), clock: .continuous)
                    continue
                }
                await self.pollDisplaysAndRefreshSecondaryThumbnails(expectedGeneration: expectedGeneration)
                let last = self.stateLock.withLockUnchecked { $0.frameGate.publishedAt }
                let deadline = (last ?? .now) + FrameChangeGate.heartbeat
                let next = deadline > .now ? deadline : .now + FrameChangeGate.heartbeat
                try? await Task.sleep(until: next, clock: .continuous)
            }
        }

        let oldTask = stateLock.withLockUnchecked { state -> Task<Void, Never>? in
            guard state.activeStreamGeneration == expectedGeneration else {
                newTask.cancel()
                return nil
            }
            if let target {
                let exit = DispatchSource.makeProcessSource(identifier: target.pid, eventMask: .exit)
                exit.setEventHandler { [weak self] in
                    self?.handleStreamDidStop(streamGeneration: expectedGeneration)
                }
                state.exitSource = exit
                exit.activate()
            }
            let prev = state.secondaryThumbnailTask
            state.secondaryThumbnailTask = newTask
            return prev
        }
        oldTask?.cancel()
    }

    private func refreshSingleApp(_ target: SingleAppTarget, generation: UInt64) async {
        guard let crop = target.currentCrop() else {
            handleStreamDidStop(streamGeneration: generation)
            return
        }
        let snapshot = stateLock.withLockUnchecked { state -> State? in
            guard state.activeStreamGeneration == generation, state.stream != nil else { return nil }
            if state.crop != crop {
                state.isSwitchingDisplay = true
            } else if !state.frameGate.heartbeatDue(at: .now) {
                return nil
            }
            return state
        }
        guard let snapshot, let stream = snapshot.stream, var filter = snapshot.scopedFilter else { return }
        if snapshot.crop != crop {
            do {
                if snapshot.crop?.geometry.id != crop.geometry.id {
                    let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                    filter = try target.filter(in: shareable, displayID: crop.geometry.id)
                    try await stream.updateContentFilter(filter)
                }
                try await stream.updateConfiguration(crop.configuration(maxWidthPx: snapshot.maxWidthPx, fps: snapshot.fps))
            } catch {
                handleStreamDidStop(streamGeneration: generation)
                return
            }
            // Discard samples queued under the old crop before changing coordinate systems.
            sampleQueue.sync {}
            stateLock.withLockUnchecked { state in
                guard state.activeStreamGeneration == generation else { return }
                state.outputHandler?.updateTargetDisplay(displayID: crop.geometry.id, fallbackGeometry: crop.geometry)
                state.frameOrder.invalidate(at: .now)
                state.frameGate = FrameChangeGate()
                state.latestFrame = nil
                state.currentGeometry = nil
                state.modelCursorNormalizedPoint = nil
                state.allDisplayGeometries = [crop.geometry]
                state.scopedFilter = filter
                state.crop = crop
                state.isSwitchingDisplay = false
            }
        }
        guard let frame = await captureNow(periodic: true, expectedGeneration: generation)?.frame else { return }
        let callback = stateLock.withLockUnchecked { state in
            state.activeStreamGeneration == generation && state.latestFrame?.frameId == frame.frameId ? state.onFrame : nil
        }
        callback?(frame)
    }

    static func followDisplayID(
        activeDisplayID: UInt32,
        mouseID: UInt32,
        peekStartMouseID: UInt32?,
        displays: [DisplayGeometry],
        fullScreenBounds: CGRect? = nil
    ) -> UInt32? {
        guard displays.contains(where: { $0.id == activeDisplayID }) else { return mouseID }
        if let peekStartMouseID {
            return mouseID == peekStartMouseID ? nil : mouseID
        }
        let preferred = fullScreenBounds.flatMap { MultiDisplayCompositor.primaryDisplayID(for: $0, in: displays) } ?? mouseID
        return preferred == activeDisplayID ? nil : preferred
    }

    private func pollDisplaysAndRefreshSecondaryThumbnails(expectedGeneration: UInt64) async {
        let currentState = stateLock.withLockUnchecked {
            state -> (
                activeDisplayID: CGDirectDisplayID,
                displayGeneration: Int,
                excluded: Set<CGWindowID>,
                peekStartMouseID: CGDirectDisplayID?
            )? in
            guard state.activeStreamGeneration == expectedGeneration,
                  state.stream != nil, !state.isSwitchingDisplay,
                  let handler = state.outputHandler
            else {
                return nil
            }
            return (
                handler.displayID,
                state.displayGeneration,
                state.excludedWindowIDs,
                state.mouseDisplayIDAtPeekStart
            )
        }
        guard let currentState,
              let shareable = try? await SCShareableContent.excludingDesktopWindows(
                  false,
                  onScreenWindowsOnly: false
              ),
              !shareable.displays.isEmpty
        else {
            return
        }

        let geometries = shareable.displays.map(Self.resolveDisplayGeometry)
        let mouseID = Self.resolveMouseDisplayID(in: geometries, fallbackID: geometries[0].id)

        let shouldFollowMouseToID = Self.followDisplayID(
            activeDisplayID: currentState.activeDisplayID,
            mouseID: mouseID,
            peekStartMouseID: currentState.peekStartMouseID,
            displays: geometries,
            fullScreenBounds: geometries.count > 1 && currentState.peekStartMouseID == nil
                ? AXWindowInspector.focusedFullScreenBounds() : nil
        )

        let stillCurrent = stateLock.withLockUnchecked { state -> Bool in
            guard state.activeStreamGeneration == expectedGeneration,
                  state.displayGeneration == currentState.displayGeneration,
                  !state.isSwitchingDisplay else { return false }
            if shouldFollowMouseToID == nil {
                state.allDisplayGeometries = geometries
                state.mouseDisplayID = mouseID
            }
            return true
        }
        guard stillCurrent else { return }

        let frame: CapturedScreenFrame?
        if let followID = shouldFollowMouseToID {
            frame = await switchActiveDisplay(displayID: followID, isPeeking: false)
        } else {
            await refreshSecondaryThumbnailsOnce(
                shareable: shareable,
                activeDisplayID: currentState.activeDisplayID,
                excludedWindowIDs: currentState.excluded,
                expectedGeneration: expectedGeneration
            )
            // ScreenCaptureKit suppresses complete samples while the large view is idle.
            let needsFrame = stateLock.withLockUnchecked { state -> Bool in
                guard state.activeStreamGeneration == expectedGeneration,
                      state.displayGeneration == currentState.displayGeneration,
                      !state.isSwitchingDisplay else { return false }
                if (state.currentOrderedDisplays?.count ?? 1) != geometries.count { return true }
                if state.frameGate.heartbeatDue(at: .now) { return true }
                guard geometries.count >= 2, let last = state.frameGate.publishedAt else { return false }
                return ContinuousClock.now - last >= .seconds(1 / state.fps)
            }
            guard needsFrame else { return }
            frame = await captureNow(periodic: true)?.frame
        }
        guard let frame else { return }
        let callback = stateLock.withLockUnchecked { state in
            state.activeStreamGeneration == expectedGeneration && state.latestFrame?.frameId == frame.frameId
                ? state.onFrame : nil
        }
        callback?(frame)
    }

    private func refreshSecondaryThumbnailsOnce(
        shareable: SCShareableContent,
        activeDisplayID: CGDirectDisplayID,
        excludedWindowIDs: Set<CGWindowID>,
        expectedGeneration: UInt64
    ) async {
        guard shareable.displays.count >= 2 else { return }

        let displays = shareable.displays.map(Self.resolveDisplayGeometry)
        var freshSnapshots: [UInt32: DisplayThumbnailSnapshot] = [:]
        for scDisplay in shareable.displays where scDisplay.displayID != activeDisplayID {
            if Task.isCancelled || streamGeneration != expectedGeneration { return }
            let geometry = Self.resolveDisplayGeometry(for: scDisplay)
            let filter = Self.makeSelfExcludingFilter(
                display: scDisplay,
                allWindows: shareable.windows,
                excludedWindowIDs: excludedWindowIDs
            )
            let thumbConfig = makeSecondaryThumbnailConfiguration(geometry: geometry)
            if let cgImage = try? await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: thumbConfig
            ), streamGeneration == expectedGeneration,
               let redactor = await secureFields.snapshot(for: displays),
               let safeImage = redactor.redact(cgImage, on: geometry, context: ciContext) {
                freshSnapshots[scDisplay.displayID] = DisplayThumbnailSnapshot(
                    displayID: scDisplay.displayID,
                    image: safeImage,
                    capturedAtUptime: ProcessInfo.processInfo.systemUptime
                )
            }
        }

        guard !freshSnapshots.isEmpty else { return }
        let activeIDs = Set(shareable.displays.map(\.displayID))
        stateLock.withLockUnchecked { state in
            guard state.activeStreamGeneration == expectedGeneration else { return }
            state.secondaryThumbnails = state.secondaryThumbnails.filter { activeIDs.contains($0.key) }
            for (id, snap) in freshSnapshots {
                state.secondaryThumbnails[id] = snap
            }
        }
    }

    private static func resolveMouseDisplayID(
        in displays: [DisplayGeometry],
        fallbackID: CGDirectDisplayID
    ) -> CGDirectDisplayID {
        guard !displays.isEmpty,
              let mouseLocation = CGEvent(source: nil)?.location,
              mouseLocation.x.isFinite,
              mouseLocation.y.isFinite
        else {
            return fallbackID
        }

        for display in displays {
            let rect = CGRect(
                x: display.originX,
                y: display.originY,
                width: display.widthPoints,
                height: display.heightPoints
            )
            if rect.contains(mouseLocation) {
                return display.id
            }
        }
        return fallbackID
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
    private let targetLock: OSAllocatedUnfairLock<(displayID: CGDirectDisplayID, fallbackGeometry: DisplayGeometry)>
    private let streamGeneration: UInt64

    var displayID: CGDirectDisplayID {
        targetLock.withLock { $0.displayID }
    }

    var fallbackGeometry: DisplayGeometry {
        targetLock.withLock { $0.fallbackGeometry }
    }

    init(
        capturer: ScreenStreamCapturer,
        displayID: CGDirectDisplayID,
        fallbackGeometry: DisplayGeometry,
        streamGeneration: UInt64
    ) {
        self.capturer = capturer
        self.targetLock = OSAllocatedUnfairLock(initialState: (displayID, fallbackGeometry))
        self.streamGeneration = streamGeneration
        super.init()
    }

    func updateTargetDisplay(displayID: CGDirectDisplayID, fallbackGeometry: DisplayGeometry) {
        targetLock.withLock { state in
            state = (displayID, fallbackGeometry)
        }
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        switch type {
        case .screen:
            let target = targetLock.withLock { $0 }
            capturer?.handleSampleBuffer(
                sampleBuffer,
                displayID: target.displayID,
                fallbackGeometry: target.fallbackGeometry,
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
