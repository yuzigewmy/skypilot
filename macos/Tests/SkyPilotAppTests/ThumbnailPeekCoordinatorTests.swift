import AppKit
import CoreGraphics
import CoreMedia
import Foundation
import os
import Testing
@testable import SkyPilotApp
import SkyPilotCapture
import SkyPilotControl
import SkyPilotOverlay
import SkyPilotProtocol

// MARK: - Minimal Legacy Mock Compiling via ScreenCapturing Default Extension

private final class LegacyMinimalScreenCapturerMock: ScreenCapturing, @unchecked Sendable {
    func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int,
        fps: Double,
        jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {}
    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {}
    func captureNow() async -> CapturedScreenFrame? { nil }
    func stop() async {}
}

// MARK: - Multi-Display Peek Spy Capturer

private final class MultiDisplaySpyScreenCapturer: ScreenCapturing, @unchecked Sendable {
    struct SwitchCall: Equatable, Sendable {
        let displayID: UInt32
        let isPeeking: Bool
    }

    private let lock = NSLock()
    private var frameHandler: (@Sendable (CapturedScreenFrame) -> Void)?
    private var _switchCalls: [SwitchCall] = []
    private var _cursorUpdates: [NormalizedPoint?] = []
    var nextPeekFrameProvider: (@Sendable (UInt32, Bool) async -> CapturedScreenFrame?)?
    var stubbedCaptureNowFrame: CapturedScreenFrame?

    var switchCalls: [SwitchCall] {
        lock.withLock { _switchCalls }
    }

    var cursorUpdates: [NormalizedPoint?] {
        lock.withLock { _cursorUpdates }
    }

    func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int,
        fps: Double,
        jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        lock.withLock {
            frameHandler = onFrame
        }
    }

    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {}

    func updateModelCursorNormalizedPosition(_ point: NormalizedPoint?) {
        lock.withLock {
            _cursorUpdates.append(point)
        }
    }

    func switchActiveDisplay(displayID: UInt32, isPeeking: Bool) async -> CapturedScreenFrame? {
        let provider = lock.withLock { () -> (@Sendable (UInt32, Bool) async -> CapturedScreenFrame?)? in
            _switchCalls.append(SwitchCall(displayID: displayID, isPeeking: isPeeking))
            return nextPeekFrameProvider
        }
        let frame = await provider?(displayID, isPeeking)
        if let frame {
            lock.withLock { stubbedCaptureNowFrame = frame }
        }
        return frame
    }

    func captureNow() async -> CapturedScreenFrame? {
        lock.withLock { stubbedCaptureNowFrame }
    }

    func stop() async {
        lock.withLock { frameHandler = nil }
    }

    func emitFrame(_ frame: CapturedScreenFrame) {
        let cb = lock.withLock { frameHandler }
        cb?(frame)
    }
}

private final class RecordingActionExecutor: DesktopActionExecuting, @unchecked Sendable {
    struct RecordedExecution: Equatable, Sendable {
        let action: DesktopAction
        let display: DisplayGeometry
    }

    private let lock = NSLock()
    private var _executions: [RecordedExecution] = []

    var executions: [RecordedExecution] {
        lock.withLock { _executions }
    }

    func execute(
        _ action: DesktopAction,
        in display: DisplayGeometry,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        if let pt = SafetyGuard.targetScreenPoints(for: action, in: display).first {
            await cursorUpdater(pt, 0.0, true)
            await cursorUpdater(pt, 0.0, false)
        }
        lock.withLock {
            _executions.append(RecordedExecution(action: action, display: display))
        }
    }

    func emergencyReleaseAllHeldInputs() {}
}

@Suite("Milestone 2 — Per-Display Annotation Persistence, AI Cursor Projection & Zero-Move Thumbnail Peek Tests")
struct ThumbnailPeekCoordinatorTests {
    private static let display1 = DisplayGeometry(
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    private static let display2 = DisplayGeometry(
        id: 2,
        originX: 1440,
        originY: 0,
        widthPoints: 1920,
        heightPoints: 1080,
        scaleFactor: 2.0
    )

    @Test("ScreenCapturing default extension keeps legacy mocks source-compatible")
    func legacyMockCompilesAndDefaultsSwitchActiveDisplay() async {
        let legacy: any ScreenCapturing = LegacyMinimalScreenCapturerMock()
        let frame = await legacy.switchActiveDisplay(displayID: 2, isPeeking: true)
        #expect(frame == nil)
    }

    enum PeekSource: CaseIterable {
        case missing, wrongDisplay, wrongActiveID, oldGeneration, oldFrameID, emptyJPEG, staleBuffer, validBuffer
    }

    @Test("Peek accepts only a fresh, usable frame of the requested display", arguments: PeekSource.allCases)
    @MainActor
    func peekRequiresMatchingFrame(_ source: PeekSource) async throws {
        let transport = MockWebSocketTransport()
        let capturer = MultiDisplaySpyScreenCapturer()
        let coordinator = SessionCoordinator(
            initialDisplayGeometry: Self.display1,
            transportFactory: { transport },
            voiceEngine: MockVoiceAudioController(),
            actionExecutor: RecordingActionExecutor(),
            screenCapturer: capturer,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        try await coordinator.startSession()
        defer { Task { @MainActor in await coordinator.shutdown() } }
        @Sendable func frame(_ display: DisplayGeometry, id: Int, generation: Int) -> CapturedScreenFrame {
            let layout = MultiDisplayLayout(
                displays: [Self.display1, Self.display2],
                activeDisplayID: display.id,
                isPeekingDisplay: id > 1
            )
            return CapturedScreenFrame(
                frameId: id, captureNtpMs: Int64(id), displayGeneration: generation, geometry: display,
                widthPx: layout.compositeWidthPx, heightPx: layout.compositeHeightPx,
                jpegData: source == .emptyJPEG && id > 1 ? Data() : Data([0xFF, 0xD8, 0xFF, 0xD9]),
                multiDisplayLayout: layout, activeDisplayId: source == .wrongActiveID ? Self.display1.id : display.id
            )
        }
        let initial = frame(Self.display1, id: 1, generation: 1)
        capturer.emitFrame(initial)
        _ = await transport.waitForSentCount(2)
        capturer.nextPeekFrameProvider = { [weak capturer] _, _ in
            switch source {
            case .missing: return nil
            case .wrongDisplay: return frame(Self.display1, id: 2, generation: 2)
            case .wrongActiveID, .emptyJPEG: return frame(Self.display2, id: 2, generation: 2)
            case .oldGeneration: return frame(Self.display2, id: 2, generation: 1)
            case .oldFrameID: return frame(Self.display2, id: 1, generation: 2)
            case .staleBuffer, .validBuffer:
                capturer?.emitFrame(frame(Self.display2, id: 2, generation: source == .validBuffer ? 2 : 1))
                capturer?.emitFrame(frame(Self.display1, id: 3, generation: 3))
                // An ordered event acknowledges that the coordinator has processed both callbacks.
                transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                    commandId: "barrier", basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1,
                    op: .ready, action: .clearAnnotations(targetId: nil)
                )))
                _ = await transport.waitForSentCount(3)
                return nil
            }
        }
        let point = try #require(initial.multiDisplayLayout?.thumbnails[1].normalizedCenter)
        transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "peek", basisFrameId: 1, basisCaptureNtpMs: 1, displayGeneration: 1,
            op: .ready, action: .click(point: point, button: .left)
        )))

        let sent = await transport.waitForSentCount(source == .validBuffer ? 5 : source == .staleBuffer ? 4 : 3)
        let result = try #require(sent.compactMap(\.commandResultValue).first { $0.commandId == "peek" })
        if source == .validBuffer {
            #expect(result.status == .ok)
            #expect(result.newDisplayGeneration == 2)
            #expect(sent[3].commandResultValue == result)
            #expect(sent.compactMap(\.mediaFrameValue).map(\.frameId) == [1, 2])
            #expect(coordinator.currentDisplayGeometry == Self.display2)
        } else {
            #expect(result.status == .error)
            #expect(result.newDisplayGeneration == nil)
            #expect(sent.compactMap(\.mediaFrameValue).map(\.frameId) == [1])
            #expect(coordinator.currentDisplayGeneration == 1)
            #expect(coordinator.currentDisplayGeometry == Self.display1)
        }
    }

    @Test("Hold uses the large view, rejects strip targets and releases through interruption and generation changes")
    @MainActor
    func holdRoutingAndCleanup() async throws {
        let monitor = PhysicalInputMonitor()
        let transport = MockWebSocketTransport()
        let capturer = MultiDisplaySpyScreenCapturer()
        let posted = OSAllocatedUnfairLock(initialState: [CGEventType]())
        let appPID = getpid()
        let executor = DesktopActionExecutor(
            backend: CGEventPostingBackend(
                cursorLocationProvider: { nil },
                warpHandler: { _, _ in Issue.record("Unexpected warp") },
                eventSink: { _ in Issue.record("Unexpected HID event") },
                targetedEventSink: { event, pid in
                    #expect(pid == appPID)
                    let type = event.type
                    posted.withLock { $0.append(type) }
                }
            ),
            periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor,
            windowTargetResolver: WindowTargetResolver(backgroundPID: { _ in appPID }),
            sleepBetweenFrames: false
        )
        let coordinator = SessionCoordinator(
            initialDisplayGeometry: Self.display1, transportFactory: { transport },
            voiceEngine: MockVoiceAudioController(), actionExecutor: executor, screenCapturer: capturer,
            inputMonitor: monitor, safetyEvaluator: ClosureSafetyEvaluator { action, _ in
                if case let .hold(point, _, keys) = action {
                    #expect(point == NormalizedPoint(x: 500, y: 500))
                    if keys == ["Return"] { return .requireConfirm(reason: "Terminal") }
                }
                return .allow
            }, installHardwareEventTap: false
        )
        try await coordinator.startSession()
        defer { Task { @MainActor in await coordinator.shutdown() } }
        let layout = MultiDisplayLayout(displays: [Self.display1, Self.display2], activeDisplayID: 1)
        let center = layout.activeDisplayCGPointToCompositeNormalized(CGPoint(x: 720, y: 450))
        func emitFrame(_ generation: Int) {
            capturer.emitFrame(CapturedScreenFrame(
                frameId: generation, captureNtpMs: 10, displayGeneration: generation, geometry: Self.display1,
                widthPx: layout.compositeWidthPx, heightPx: layout.compositeHeightPx,
                jpegData: Data([0xFF]), multiDisplayLayout: layout
            ))
        }
        func dispatch(_ id: String, _ action: DesktopAction, generation: Int = 1) async throws -> CommandResultPayload {
            let count = transport.sentEnvelopes.count
            transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: id, basisFrameId: generation, basisCaptureNtpMs: 10, displayGeneration: generation,
                op: .ready, action: action
            )))
            let sent = await transport.waitForSentCount(count + 1)
            return try #require(sent.compactMap(\.commandResultValue).first { $0.commandId == id })
        }

        emitFrame(1)
        _ = await transport.waitForSentCount(2)
        let strip = try #require(layout.thumbnails.last?.normalizedCenter)
        #expect(try await dispatch("strip", .hold(point: strip, button: .left)).status == .error)
        #expect(posted.withLock { $0.isEmpty })
        let hold = DesktopAction.hold(point: center, keys: ["a"])
        #expect(try await dispatch("h1", hold).status == .ok)
        let confirm = try await dispatch("confirm", .confirm(confirmId: "c", point: center, title: "?", timeoutMs: 500))
        #expect(confirm.detail == "Use release before confirm.")
        #expect(coordinator.cursorPanel.activeConfirmationID == nil)
        _ = try await dispatch("r1", .release)
        #expect(try await dispatch("h2", hold).status == .ok)
        emitFrame(2)
        _ = await transport.waitForSentCount(8)
        #expect(posted.withLock { $0 } == [.keyDown, .keyUp, .keyDown, .keyUp])
        #expect(try await dispatch("mouse", .hold(point: center, button: .left), generation: 2).status == .ok)
        #expect(try await dispatch("held-strip", .move(point: strip), generation: 2).status == .error)
        let local = try await dispatch("terminal", .hold(point: center, keys: ["Return"]), generation: 2)
        #expect(local.detail == "Use release before confirm.")
        #expect(coordinator.cursorPanel.activeConfirmationID == nil)
        _ = try await dispatch("mouse-up", .release, generation: 2)
        #expect(posted.withLock { Array($0.suffix(2)) } == [.leftMouseDown, .leftMouseUp])
        #expect(try await dispatch("h3", hold, generation: 2).status == .ok)
        monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: nil))
        #expect(!monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
        NSWorkspace.shared.notificationCenter.post(
            name: NSWorkspace.didActivateApplicationNotification, object: nil,
            userInfo: [NSWorkspace.applicationUserInfoKey: NSRunningApplication.current]
        )
        #expect(posted.withLock { $0.last } == .keyUp)
        let afterActivation = await transport.waitForSentCount(14)
        #expect(afterActivation.contains {
            if case .inputNack(_, .keyboard, _, _) = $0 { return true }
            return false
        })
        #expect(try await dispatch("stale-release", .release).status == .ok)
        #expect(try await dispatch("stale-wait", .wait(milliseconds: 0)).status == .ok)
        try await executor.execute(hold, in: Self.display1) { _, _, _ in }
        #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode))
        #expect(posted.withLock { $0.last } == .keyUp)
        _ = await transport.waitForSentCount(17)
        try await executor.execute(hold, in: Self.display1) { _, _, _ in }
        transport.simulateUnexpectedDisconnect()
        for _ in 0..<100 where coordinator.hasActiveSession {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(!coordinator.hasActiveSession)
        #expect(posted.withLock { $0.last } == .keyUp)
    }

    @Test("Drawings persist per display across DesktopAnnotationOverlay snapshotsByDisplayID switches")
    @MainActor
    func drawingsPersistPerDisplayAcrossPeekSwitches() {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }

        // 1. Attach to Display 1 and draw ink + platter
        overlay.attachToDisplay(Self.display1, primaryScreenHeight: 900)
        overlay.apply(
            .ink(
                id: "d1_ink",
                tool: .pen,
                points: [NormalizedPoint(x: 200, y: 200), NormalizedPoint(x: 400, y: 300)],
                colorHex: "#00B4FF",
                lineWidth: 4.0
            ),
            in: Self.display1
        )
        overlay.apply(
            .platter(
                id: "d1_platter",
                rect: NormalizedRect(x1: 500, y1: 150, x2: 820, y2: 320),
                title: "Display 1 Guide",
                body: "Stay on Display 1"
            ),
            in: Self.display1
        )
        #expect(overlay.activeAnnotationIDs == ["d1_ink", "d1_platter"])
        #expect(overlay.snapshotsByDisplayID[Self.display1.id]?.orderedIDs == ["d1_ink", "d1_platter"])

        // 2. Switch / peek to Display 2 -> Display 2 starts clean while Display 1 snapshot stays intact
        overlay.attachToDisplay(Self.display2, primaryScreenHeight: 900)
        #expect(overlay.activeAnnotationCount == 0)
        #expect(overlay.snapshotsByDisplayID[Self.display1.id]?.orderedIDs == ["d1_ink", "d1_platter"])

        // 3. Draw on Display 2
        overlay.apply(
            .label(
                id: "d2_label",
                point: NormalizedPoint(x: 350, y: 400),
                text: "Display 2 Note",
                style: "headline",
                colorHex: "#FFD60A",
                emphasized: true
            ),
            in: Self.display2
        )
        #expect(overlay.activeAnnotationIDs == ["d2_label"])
        #expect(overlay.snapshotsByDisplayID[Self.display2.id]?.orderedIDs == ["d2_label"])

        // 4. Switch back to Display 1 -> restores Display 1's ink + platter intact!
        overlay.attachToDisplay(Self.display1, primaryScreenHeight: 900)
        #expect(overlay.activeAnnotationCount == 2)
        #expect(overlay.activeAnnotationIDs == ["d1_ink", "d1_platter"])

        // 5. Switch to Display 2 again -> Display 2's label is also still intact!
        overlay.attachToDisplay(Self.display2, primaryScreenHeight: 900)
        #expect(overlay.activeAnnotationIDs == ["d2_label"])
    }

    @Test("Zero-Move Thumbnail Peek handshake, stripBackground guidance, Large View unprojection, and skew-free AI cursor compositing")
    @MainActor
    func zeroMoveThumbnailPeekAndCompositeCursorProjection() async throws {
        let transport = MockWebSocketTransport()
        let voice = MockVoiceAudioController()
        let executor = RecordingActionExecutor()
        let capturer = MultiDisplaySpyScreenCapturer()
        let suiteName = "dev.skypilot.tests.m2.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787/v1/session")!,
            initialDisplayGeometry: Self.display1,
            transportFactory: { transport },
            voiceEngine: voice,
            actionExecutor: executor,
            screenCapturer: capturer,
            userDefaults: defaults,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        defer { Task { @MainActor in await coordinator.shutdown() } }

        try await coordinator.startSession()
        _ = await transport.waitForSentCount(1) // session.start

        // Emit multi-display frame 1 (Display 1 active + mouse on Display 1)
        let layoutGen1 = MultiDisplayLayout(
            displays: [Self.display1, Self.display2],
            activeDisplayID: Self.display1.id,
            mouseDisplayID: Self.display1.id,
            isPeekingDisplay: false
        )
        let frame1 = CapturedScreenFrame(
            frameId: 1,
            captureNtpMs: 1_700_000_001_000,
            displayGeneration: 1,
            geometry: Self.display1,
            widthPx: layoutGen1.compositeWidthPx,
            heightPx: layoutGen1.compositeHeightPx,
            jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9]),
            multiDisplayLayout: layoutGen1
        )
        capturer.stubbedCaptureNowFrame = frame1
        capturer.emitFrame(frame1)

        let afterInitialFrame = await transport.waitForSentCount(2)
        #expect(afterInitialFrame[1].mediaFrameValue?.displays?.count == 2)
        #expect(afterInitialFrame[1].mediaFrameValue?.activeDisplayId == 1)
        #expect(afterInitialFrame[1].mediaFrameValue?.mouseDisplayId == 1)
        #expect(afterInitialFrame[1].mediaFrameValue?.isPeekingDisplay == false)

        // Draw an annotation on Display 1 before peeking Display 2
        coordinator.annotationOverlay.apply(
            .label(id: "d1_note", point: NormalizedPoint(x: 200, y: 200), text: "On Display 1"),
            in: Self.display1
        )
        #expect(coordinator.annotationOverlay.activeAnnotationIDs == ["d1_note"])

        // 1. Move to vertical center of Display 1 in Large View (projected center y = 429) ->
        //    proves action unprojects to local (500, 500) AND AI cursor compositing projects back to (500, 429) (NOT 500)!
        let projectedCenterD1 = layoutGen1.activeDisplayCGPointToCompositeNormalized(CGPoint(x: 720, y: 450))
        #expect(projectedCenterD1 == NormalizedPoint(x: 500, y: 429))

        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_move_d1_center",
                    basisFrameId: 1,
                    basisCaptureNtpMs: 1_700_000_001_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .move(point: projectedCenterD1)
                )
            )
        )
        _ = await transport.waitForSentCount(3)
        #expect(executor.executions.count == 1)
        #expect(executor.executions[0].display == Self.display1)
        #expect(executor.executions[0].action == .move(point: NormalizedPoint(x: 500, y: 500)))
        let lastCompositeCursor = try #require(capturer.cursorUpdates.compactMap { $0 }.last)
        #expect(lastCompositeCursor == projectedCenterD1)
        #expect(lastCompositeCursor.y == 429)

        // 2. Click on .stripBackground -> zero mouse move + exact Skydive guidance message!
        let executionsBeforeStripBg = executor.executions.count
        let stripBgPoint = NormalizedPoint(x: 4, y: 995)
        #expect(layoutGen1.classifyNormalizedPoint(stripBgPoint) == .stripBackground)

        let countBeforeStripBg = transport.sentEnvelopes.count
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_click_strip_bg",
                    basisFrameId: 1,
                    basisCaptureNtpMs: 1_700_000_001_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .click(point: stripBgPoint, button: .left)
                )
            )
        )
        let afterStripBg = await transport.waitForSentCount(countBeforeStripBg + 1)
        #expect(executor.executions.count == executionsBeforeStripBg)
        let stripBgRes = try #require(
            afterStripBg.compactMap(\.commandResultValue).first { $0.commandId == "cmd_click_strip_bg" }
        )
        #expect(
            stripBgRes.detail
                == "Move to a thumbnail and click to peek at that display, or move inside the large view."
        )

        transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "drag_through_strip", basisFrameId: 1, basisCaptureNtpMs: 1_700_000_001_000,
            displayGeneration: 1, op: .ready,
            action: .drag(from: projectedCenterD1, to: NormalizedPoint(x: 700, y: 400), waypoints: [stripBgPoint])
        )))
        let afterDrag = await transport.waitForSentCount(afterStripBg.count + 1)
        #expect(afterDrag.last?.commandResultValue?.status == .error)
        #expect(executor.executions.count == executionsBeforeStripBg)

        // 3. Click on Display 2's thumbnail -> ZERO mouse move, calls switchActiveDisplay(displayID: 2, isPeeking: true),
        //    swaps DesktopAnnotationOverlay to Display 2, sends command.result(newDisplayGeneration: 2) FIRST,
        //    and delivers fresh media.frame(displayGeneration: 2) SECOND!
        let layoutGen2 = MultiDisplayLayout(
            displays: [Self.display1, Self.display2],
            activeDisplayID: Self.display2.id,
            mouseDisplayID: Self.display1.id,
            isPeekingDisplay: true
        )
        let frame2 = CapturedScreenFrame(
            frameId: 2,
            captureNtpMs: 1_700_000_002_000,
            displayGeneration: 2,
            geometry: Self.display2,
            widthPx: layoutGen2.compositeWidthPx,
            heightPx: layoutGen2.compositeHeightPx,
            jpegData: Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0xFF, 0xD9]),
            multiDisplayLayout: layoutGen2
        )
        capturer.nextPeekFrameProvider = { [weak capturer] targetID, isPeeking in
            guard targetID == Self.display2.id, isPeeking else { return nil }
            #expect(capturer?.cursorUpdates.last == .some(nil))
            return frame2
        }

        let tile2Center = layoutGen1.thumbnails[1].normalizedCenter
        #expect(layoutGen1.classifyNormalizedPoint(tile2Center) == .thumbnail(displayID: 2, index: 1))

        let beforePreparation = transport.sentEnvelopes.count
        transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "prepare", basisFrameId: 1, basisCaptureNtpMs: 1_700_000_001_000,
            displayGeneration: 1, op: .ready, action: .move(point: tile2Center)
        )))
        let prepared = await transport.waitForSentCount(beforePreparation + 1)
        #expect(prepared.last?.commandResultValue?.status == .ok)
        #expect(executor.executions.count == executionsBeforeStripBg)
        #expect(capturer.switchCalls.isEmpty)
        #expect(capturer.cursorUpdates.last == .some(projectedCenterD1))
        let countBeforePeek = transport.sentEnvelopes.count
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_peek_d2",
                    basisFrameId: 1,
                    basisCaptureNtpMs: 1_700_000_001_000,
                    displayGeneration: 1,
                    op: .ready,
                    action: .click(point: tile2Center, button: .left)
                )
            )
        )

        let afterPeek = await transport.waitForSentCount(countBeforePeek + 2)
        // Zero physical/executor mouse move!
        #expect(executor.executions.count == executionsBeforeStripBg)
        #expect(capturer.switchCalls == [.init(displayID: 2, isPeeking: true)])

        // Overlay swapped to Display 2 (clean canvas) while preserving Display 1's "d1_note" in snapshotsByDisplayID[1]!
        #expect(coordinator.currentDisplayGeometry == Self.display2)
        #expect(coordinator.annotationOverlay.activeAnnotationCount == 0)
        #expect(coordinator.annotationOverlay.snapshotsByDisplayID[Self.display1.id]?.orderedIDs == ["d1_note"])

        // Verify strict causal ordering: command.result(newDisplayGeneration: 2) arrives BEFORE media.frame(gen: 2)
        let peekResultIdx = try #require(
            afterPeek.firstIndex { $0.commandResultValue?.commandId == "cmd_peek_d2" }
        )
        let peekFrameIdx = try #require(
            afterPeek.firstIndex { $0.mediaFrameValue?.displayGeneration == 2 }
        )
        #expect(peekResultIdx < peekFrameIdx)
        #expect(afterPeek[peekResultIdx].commandResultValue?.status == .ok)
        #expect(afterPeek[peekResultIdx].commandResultValue?.newDisplayGeneration == 2)
        #expect(afterPeek[peekFrameIdx].mediaFrameValue?.activeDisplayId == 2)
        #expect(afterPeek[peekFrameIdx].mediaFrameValue?.isPeekingDisplay == true)

        // 4. Subsequent click inside peeked Display 2's Large View unprojects onto Display 2 and executes!
        let projectedD2Center = layoutGen2.activeDisplayCGPointToCompositeNormalized(
            CGPoint(x: 1440 + 960, y: 540)
        )
        guard case let .largeView(expectedUnprojectedD2Center) = layoutGen2.classifyNormalizedPoint(projectedD2Center) else {
            Issue.record("Expected projectedD2Center to classify inside .largeView")
            return
        }
        #expect(expectedUnprojectedD2Center.x == 500)
        #expect(abs(expectedUnprojectedD2Center.y - 500) <= 1)

        let countBeforeD2Click = transport.sentEnvelopes.count
        transport.simulateServerEnvelope(
            .commandDispatch(
                CommandDispatchPayload(
                    commandId: "cmd_click_on_d2",
                    basisFrameId: 2,
                    basisCaptureNtpMs: 1_700_000_002_000,
                    displayGeneration: 2,
                    op: .ready,
                    action: .click(point: projectedD2Center, button: .left)
                )
            )
        )
        let afterD2Click = await transport.waitForSentCount(countBeforeD2Click + 1)
        #expect(executor.executions.count == executionsBeforeStripBg + 1)
        let d2Exec = try #require(executor.executions.last)
        #expect(d2Exec.display == Self.display2)
        #expect(d2Exec.action == .click(point: expectedUnprojectedD2Center, button: .left))
        let d2ClickRes = try #require(
            afterD2Click.compactMap(\.commandResultValue).first { $0.commandId == "cmd_click_on_d2" }
        )
        #expect(d2ClickRes.status == .ok)
    }
}
