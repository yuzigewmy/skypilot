import AppKit
import Foundation
import Testing
import os
@testable import SkyPilotApp
import SkyPilotCapture
import SkyPilotControl
import SkyPilotProtocol

@Suite("LiveTyping and InkPreview", .serialized)
@MainActor
struct LiveTypingAndInkPreviewTests {
    private let display = DisplayGeometry(id: 1, widthPoints: 1000, heightPoints: 800, scaleFactor: 2)
    private let socket = MockWebSocketTransport()
    private let screen = MockScreenCapturer()
    private let executor = MockDesktopActionExecutor()
    private let monitor = PhysicalInputMonitor()

    private func start(
        _ decision: SafetyDecision = .allow, backend: (any DesktopActionExecuting)? = nil,
        evaluator: (any SafetyEvaluating)? = nil, companion: Bool = false
    ) async throws -> SessionCoordinator {
        let transport = socket
        let coordinator = SessionCoordinator(
            companion: companion ? (SessionCoordinator.defaultGatewayURL, "fixture") : nil,
            initialDisplayGeometry: display, transportFactory: { transport },
            voiceEngine: MockVoiceAudioController(), actionExecutor: backend ?? executor,
            screenCapturer: screen, inputMonitor: monitor, safetyEvaluator: evaluator ?? ClosureSafetyEvaluator { _, _ in decision },
            installHardwareEventTap: false
        )
        coordinator.frontmostBundleId = { nil }
        try await coordinator.startSession()
        return coordinator
    }

    private func frame(_ id: Int = 1, generation: Int = 1, layout: MultiDisplayLayout? = nil) {
        screen.emitFrame(CapturedScreenFrame(
            frameId: id, captureNtpMs: Int64(id), displayGeneration: generation, geometry: display,
            widthPx: 1000, heightPx: 800, jpegData: Data([1]), multiDisplayLayout: layout
        ))
    }

    private func send(
        _ op: DispatchOperation, _ action: DesktopAction, id: String = "stream", basis: Int = 1,
        userConfirmed: Bool? = nil
    ) {
        socket.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: id, basisFrameId: basis, basisCaptureNtpMs: 1, displayGeneration: 1,
            op: op, userConfirmed: userConfirmed, action: action
        )))
    }

    private var results: [CommandResultPayload] { socket.sentEnvelopes.compactMap(\.commandResultValue) }

    private var typed: String {
        executor.executedActions.map {
            if case let .type(text, _, _, _) = $0 { return text }
            return ""
        }.joined()
    }

    private func waitFor(_ predicate: () -> Bool) async throws {
        for _ in 0..<200 {
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        try #require(predicate())
    }

    @Test("A preview cannot follow a switch to another editor in the same window")
    func stolenFocusDuringPreview() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        coordinator.foregroundPID = { 71 }
        coordinator.referenceWindow = { (71, 22, .zero) }
        coordinator.focusedFieldID = { _ in 33 }
        var captured = CapturedScreenFrame(frameId: 1, captureNtpMs: 1, displayGeneration: 1,
            geometry: display, widthPx: 1000, heightPx: 800, jpegData: Data([1]))
        captured.focus = FrameFocus(pid: 71, windowID: 22, fieldID: 33)
        screen.emitFrame(captured)
        send(.begin, .type(text: ""))
        send(.delta, .type(text: "上"))
        try await waitFor { typed == "上" }
        coordinator.focusedFieldID = { _ in 44 }
        send(.ready, .type(text: "上海"))
        try await waitFor { !results.isEmpty }
        #expect(typed == "上")
        #expect(results.first?.status == .skippedStale)
        #expect(results.first?.partialTypedText == "上")
    }

    @Test("Ordered deltas survive ordinary frames and full ready consumes the exact UTF-8 prefix once")
    func orderedDeltas() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.begin, .type(text: ""))
        send(.delta, .type(text: "🚀e"))
        try await waitFor { typed == "🚀e" }
        frame(2)
        send(.delta, .type(text: "\u{301}"))
        frame(3)
        send(.ready, .type(text: "🚀e\u{301}!"))
        send(.ready, .type(text: "🚀e\u{301}!"))
        try await waitFor { !results.isEmpty }
        #expect(Array(typed.utf8) == Array("🚀e\u{301}!".utf8))
        #expect(results.map(\.status) == [.ok])
        let completed = try #require(results.first?.actionCompletedAtNtpMs)
        let sent = try #require(socket.sentEnvelopes.compactMap(\.mediaFrameValue).first?.sentAtNtpMs)
        #expect(completed >= sent)
    }

    @Test("All physical interruptions report the exact posted prefix once",
          arguments: [InterruptionScope.pointer, .keyboard, .click, .escape])
    func interruptions(_ scope: InterruptionScope) async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.begin, .type(text: ""))
        send(.delta, .type(text: "e\u{301}🚀"))
        try await waitFor { !typed.isEmpty }
        monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: nil))
        #expect(monitor.recordObservedEvent(userData: 0, scope: scope, deltaPoints: 100))
        send(.cancelled, .type(text: ""))
        send(.ready, .type(text: "e\u{301}🚀more", pressEnter: true))
        try await waitFor { !results.isEmpty }
        let result = try #require(socket.sentEnvelopes.first { $0.commandResultValue != nil })
        let data = try JSONEncoder().encode(result)
        let wire = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(wire["partialTypedText"] as? String == "e\u{301}🚀")
        #expect(try JSONDecoder().decode(ClientEnvelope.self, from: data) == result)
        #expect(typed == "e\u{301}🚀")
        #expect(results.count == 1)
    }

    @Test("Secure input and Terminal preflight defer every speculative character until complete validation")
    func safetyPreflight() async throws {
        for decision in [SafetyDecision.block(reason: "secure"), .requireConfirm(reason: "Terminal")] {
            let coordinator = try await start(decision)
            frame()
            let id = decision == .block(reason: "secure") ? "blocked" : "terminal"
            send(.begin, .type(text: ""), id: id)
            send(.delta, .type(text: "echo"), id: id)
            send(.ready, .type(text: "echo"), id: id)
            if id == "terminal" {
                try await waitFor { coordinator.cursorPanel.activeConfirmationID == "local_terminal" }
                #expect(typed.isEmpty)
                coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
            }
            try await waitFor { results.contains { $0.commandId == id } }
            #expect(results.last?.status == (id == "terminal" ? .ok : .blockedSafety))
            await coordinator.shutdown()
        }
        #expect(typed == "echo")
    }

    @MainActor
    private final class TypingSafety: SafetyEvaluating {
        var bundleID = "com.apple.Terminal"
        var secure = false

        func evaluate(action: DesktopAction, in display: DisplayGeometry) -> SafetyDecision {
            SafetyGuard.evaluateLive(action: action, in: display, contextProvider: { _ in
                WindowContextSnapshot(bundleID: bundleID, windowTitle: nil, secureInputActive: secure)
            })
        }
    }

    @Test("Companion typing skips local prompts but still blocks Secure Input", arguments: [false, true], [false, true])
    func companionTyping(_ streaming: Bool, _ secure: Bool) async throws {
        let safety = TypingSafety()
        safety.secure = secure
        let coordinator = try await start(evaluator: safety, companion: true)
        defer { Task { await coordinator.shutdown() } }
        frame()
        if streaming {
            send(.begin, .type(text: ""))
            send(.delta, .type(text: "one"))
        }
        send(.ready, .type(text: "one\ntwo"))
        try await waitFor { !results.isEmpty || coordinator.cursorPanel.activeConfirmationID != nil }
        #expect(coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(results.map(\.status) == [secure ? .blockedSafety : .ok])
        #expect(typed == (secure ? "" : "one\ntwo"))
    }

    @Test("Prior approval cannot release blocked text or a streamed prefix", arguments: [false, true])
    func hardDenyTyping(_ streaming: Bool) async throws {
        let coordinator = try await start(evaluator: TypingSafety())
        defer { Task { await coordinator.shutdown() } }
        frame()
        if streaming {
            send(.begin, .type(text: ""))
            send(.delta, .type(text: "s\\u"))
            send(.delta, .type(text: "do"))
        }
        send(.ready, .type(text: #"s\udo${IFS}example"#, pressEnter: !streaming, clearFirst: !streaming),
             userConfirmed: true)
        try await waitFor { !results.isEmpty }
        #expect(results.map(\.status) == [.blockedSafety])
        #expect(coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(executor.executedActions.isEmpty)
    }

    @Test("Chat approval cannot authorize secure input or a terminal command", arguments: [false, true], [false, true])
    func recheckApprovedTyping(_ streaming: Bool, _ secure: Bool) async throws {
        let safety = TypingSafety()
        safety.bundleID = "com.apple.iChat"
        let coordinator = try await start(evaluator: safety)
        defer { Task { await coordinator.shutdown() } }
        frame()
        if streaming { send(.begin, .type(text: "")) }
        send(.ready, .type(text: "one\rtwo"))
        try await waitFor { coordinator.cursorPanel.activeConfirmationID != nil }
        if secure { safety.secure = true }
        else { safety.bundleID = "com.apple.Terminal" }
        coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        try await waitFor { !results.isEmpty }
        #expect(results.map(\.status) == [.blockedSafety])
        #expect(executor.executedActions.isEmpty)
    }

    @Test("A no-point approval stays with the original app, while targeted background typing remains valid",
          arguments: [false, true], [false, true])
    func approvalTarget(_ streaming: Bool, _ background: Bool) async throws {
        let coordinator = try await start(.requireConfirm(reason: "Review"))
        defer { Task { await coordinator.shutdown() } }
        coordinator.frontmostBundleId = { "com.apple.iChat" }
        frame()
        let point = background ? NormalizedPoint(x: 100, y: 100) : nil
        if streaming { send(.begin, .type(text: "", point: point)) }
        send(.ready, .type(text: "one\rtwo", point: point))
        try await waitFor { coordinator.cursorPanel.activeConfirmationID != nil }
        coordinator.frontmostBundleId = { "com.tinyspeck.slackmacgap" }
        coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        try await waitFor { !results.isEmpty }
        #expect(results.first?.status == (background ? .ok : .blockedSafety))
        #expect(typed == (background ? "one\rtwo" : ""))
    }

    @Test("No pending field may be cleared or submitted by a delta")
    func invalidUpdates() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        send(.begin, .type(text: ""), id: "missing")
        frame()
        send(.begin, .type(text: ""), id: "future", basis: 2)
        send(.begin, .type(text: ""))
        send(.begin, .ink(points: []), id: "overlap")
        send(.delta, .type(text: "wrong stream"), id: "wrong")
        send(.delta, .type(text: "unsafe\n", pressEnter: true, clearFirst: true))
        try await waitFor { results.count == 5 }
        #expect(Set(results.map(\.commandId)) == ["missing", "future", "overlap", "wrong", "stream"])
        #expect(results.allSatisfy { $0.status != .ok })
        #expect(executor.executedActions.isEmpty)
    }

    @Test("Server cancellation can still stop ready while its last burst is queued")
    func cancelQueuedReady() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.begin, .type(text: ""))
        send(.delta, .type(text: "first"))
        try await waitFor { typed == "first" }
        executor.artificialDelayMs = 250
        send(.delta, .type(text: "second"))
        send(.ready, .type(text: "firstsecond!"))
        send(.cancelled, .type(text: ""))
        try await waitFor { !results.isEmpty }
        #expect(results.map(\.status) == [.cancelledByUser])
        #expect(results.first?.partialTypedText == "first")
        #expect(typed == "first")
    }

    @Test("Deferred ready keeps the complete ordinary action after safety approval",
          arguments: [
            DesktopAction.type(text: "submit", pressEnter: true),
            .type(text: "replace", clearFirst: true),
            .type(text: "\n")
          ])
    func ordinaryReadyGate(_ action: DesktopAction) async throws {
        let coordinator = try await start(.requireConfirm(reason: "Review complete action"))
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.ready, action)
        try await waitFor { !results.isEmpty || coordinator.cursorPanel.activeConfirmationID != nil }
        #expect(typed.isEmpty)
        #expect(coordinator.cursorPanel.activeConfirmationID == "local_stream")
        coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        try await waitFor { !results.isEmpty }
        #expect(results.first?.status == .ok)
        #expect(executor.executedActions == [action])
    }

    @Test("Live terminal detection includes empty speculative text for Terminal and iTerm2")
    func liveTerminal() {
        for app in ["com.apple.Terminal", "com.googlecode.iterm2"] {
            let decision = SafetyGuard.evaluateLive(
                action: .type(text: ""), in: display, contextProvider: { _ in
                    WindowContextSnapshot(bundleID: app, windowTitle: nil, secureInputActive: false)
                }
            )
            #expect(decision == .requireConfirm(reason: "Execute command in terminal"))
        }
    }

    @Test("Late newline needs confirmation and consumes only the untyped suffix")
    func lateNewline() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.begin, .type(text: ""))
        send(.delta, .type(text: "e"))
        send(.ready, .type(text: "e\u{301}\r\nnext"))
        try await waitFor { coordinator.cursorPanel.activeConfirmationID != nil }
        #expect(typed == "e")
        coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        try await waitFor { results.last?.status == .ok }
        #expect(Array(typed.utf8) == Array("e\u{301}\r\nnext".utf8))
    }

    @Test("Incremental ink points are visible before ready and cancelled on a display switch")
    func inkPreview() async throws {
        let coordinator = try await start()
        defer { Task { await coordinator.shutdown() } }
        frame()
        let points = [NormalizedPoint(x: 10, y: 20), NormalizedPoint(x: 300, y: 900)]
        let overlay = coordinator.annotationOverlay
        func stroke(_ id: String) -> DesktopAction? { overlay.snapshotsByDisplayID[1]?.actionsByID[id] }
        send(.begin, .ink(points: []))
        send(.delta, .ink(points: [points[0]]))
        frame(2)
        send(.delta, .ink(points: [points[1]]))
        try await waitFor { stroke("stream") == .ink(id: "stream", points: points) }
        send(.ready, .ink(points: points))
        try await waitFor { results.last?.status == .ok }
        #expect(overlay.activeAnnotationIDs == ["stream"])
        send(.begin, .ink(points: []), id: "next")
        send(.delta, .ink(points: points), id: "next")
        try await waitFor { stroke("next") != nil }
        frame(3, generation: 2)
        try await waitFor { results.count == 2 }
        #expect(overlay.activeAnnotationIDs == ["stream"])
        #expect(results.last?.status == .skippedStale)
    }

    enum KeyInterruption: CaseIterable { case escape, changedFocus, lostFocusOnReady }

    @Test("Every key-down rechecks the field, records the actual prefix and releases the key",
          arguments: KeyInterruption.allCases)
    func interruptedKeyDown(_ interruption: KeyInterruption) async throws {
        let monitor = self.monitor
        let events = OSAllocatedUnfairLock(initialState: [CGEventType]())
        let realExecutor = DesktopActionExecutor(
            backend: CGEventPostingBackend(
                cursorLocationProvider: { nil }, warpHandler: { _, _ in Issue.record("Unexpected warp") },
                eventSink: { _ in Issue.record("Unexpected global event") },
                targetedEventSink: { event, _ in
                    let kind = event.type
                    events.withLock { $0.append(kind) }
                    if kind == .keyDown && interruption == .escape { monitor.recordObservedEvent(userData: 0, scope: .escape) }
                }
            ),
            periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor, windowTargetResolver: WindowTargetResolver(
                foregroundPID: { 12345 }, focusedField: { pid in
                    if events.withLock({ $0.isEmpty }) { return AXUIElementCreateApplication(pid) }
                    return interruption == .changedFocus ? AXUIElementCreateApplication(67) : nil
                }
            )
        )
        let coordinator = try await start(backend: realExecutor)
        defer { Task { await coordinator.shutdown() } }
        frame()
        send(.begin, .type(text: ""))
        if interruption != .lostFocusOnReady { send(.delta, .type(text: "猫e\u{301}")) }
        send(.ready, .type(text: "猫e\u{301}"))
        try await waitFor { !results.isEmpty }
        #expect(results.map(\.status) == [interruption == .escape ? .cancelledByUser : .error])
        #expect(results.first?.partialTypedText == "猫")
        #expect(events.withLock { $0 } == [.keyDown, .keyUp])
    }

    @Test("Coordinate typing pins the original field before approval and verifies focus afterward", arguments: [true, false])
    func pointIdentity(_ replacedBeforeApproval: Bool) async throws {
        let changed = OSAllocatedUnfairLock(initialState: false)
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        let resolver = WindowTargetResolver(
            backgroundPID: { _ in 42 },
            focusForTyping: { _, _, _ in attempts.withLock { $0 += 1 } },
            focusedField: { _ in AXUIElementCreateApplication(43) },
            fieldAtPoint: { _, _ in AXUIElementCreateApplication(changed.withLock { $0 } ? 43 : 42) }
        )
        let realExecutor = DesktopActionExecutor(
            backend: CGEventPostingBackend(
                cursorLocationProvider: { nil }, warpHandler: { _, _ in Issue.record("Unexpected warp") },
                eventSink: { _ in Issue.record("Unexpected global event") },
                targetedEventSink: { _, _ in Issue.record("Wrong focused field") }
            ),
            periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor, windowTargetResolver: resolver
        )
        let coordinator = try await start(.requireConfirm(reason: "Review"), backend: realExecutor)
        defer { Task { await coordinator.shutdown() } }
        let point = NormalizedPoint(x: 100, y: 200)
        frame()
        send(.begin, .type(text: "", point: point))
        send(.delta, .type(text: "a", point: point))
        send(.ready, .type(text: "ab", point: point))
        try await waitFor { coordinator.cursorPanel.activeConfirmationID != nil }
        #expect(attempts.withLock { $0 } == 0)
        changed.withLock { $0 = replacedBeforeApproval }
        coordinator.cursorPanel.resolveActiveConfirmation(approved: true)
        try await waitFor { !results.isEmpty }
        #expect(results.first?.status == .error)
        #expect(results.first?.partialTypedText == "")
        #expect(attempts.withLock { $0 } == (replacedBeforeApproval ? 0 : 1))
    }

    @Test("Foreground and background typing stay pinned to their PID and field", arguments: [true, false])
    func pinnedTargets(_ background: Bool) async throws {
        let pid: pid_t = 12345
        let front = OSAllocatedUnfairLock(initialState: pid)
        let focused = OSAllocatedUnfairLock(initialState: [CGPoint]())
        let posted = OSAllocatedUnfairLock(initialState: [pid_t]())
        let backend = CGEventPostingBackend(
            cursorLocationProvider: { nil },
            warpHandler: { _, _ in Issue.record("Unexpected cursor warp") },
            eventSink: { _ in Issue.record("Unexpected global event") },
            targetedEventSink: { event, target in
                if event.type == .keyDown { posted.withLock { $0.append(target) } }
            }
        )
        let resolver = WindowTargetResolver(
            backgroundPID: { _ in background ? pid : nil },
            focusForTyping: { target, point, clear in
                #expect(target == pid && !clear)
                focused.withLock { $0.append(point) }
            },
            foregroundPID: { front.withLock { $0 } },
            focusedField: { AXUIElementCreateApplication($0) },
            fieldAtPoint: { pid, _ in AXUIElementCreateApplication(pid) }
        )
        let realExecutor = DesktopActionExecutor(
            backend: backend, periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor, windowTargetResolver: resolver, sleepBetweenFrames: false
        )
        let coordinator = try await start(backend: realExecutor)
        defer { Task { await coordinator.shutdown() } }
        let other = DisplayGeometry(id: 2, originX: 1000, widthPoints: 1000, heightPoints: 800, scaleFactor: 2)
        let layout = MultiDisplayLayout(displays: [display, other], activeDisplayID: 1)
        let point = background ? layout.activeDisplayCGPointToCompositeNormalized(CGPoint(x: 500, y: 400)) : nil
        frame(layout: layout)
        send(.begin, .type(text: "", point: point))
        send(.delta, .type(text: "ab", point: point))
        try await waitFor { posted.withLock { $0.count == 2 } }
        front.withLock { $0 += 1 }
        send(.delta, .type(text: "cd", point: point))
        send(.ready, .type(text: "abcde", point: point))
        try await waitFor { !results.isEmpty }
        #expect(posted.withLock { $0 } == Array(repeating: pid, count: background ? 5 : 2))
        let expectedPoint = CoordinateMapper.toScreenPoint(.init(x: 500, y: 500), in: display)
        #expect(focused.withLock { $0 } == (background ? [expectedPoint] : []))
        #expect(results.last?.status == (background ? .ok : .error))
    }

    enum BackgroundEnd: CaseIterable {
        case ready, activated, cancelled, error, teardown, escape, pointer, waiting, deferred, lateConfirmation
    }

    @Test("Background keyboard routing spans live typing gaps and ends with the stream",
          arguments: BackgroundEnd.allCases)
    func backgroundRouting(_ end: BackgroundEnd) async throws {
        let posted = OSAllocatedUnfairLock(initialState: 0)
        let backend = CGEventPostingBackend(
            cursorLocationProvider: { nil }, warpHandler: { _, _ in Issue.record("Unexpected warp") },
            eventSink: { _ in Issue.record("Unexpected global event") },
            targetedEventSink: { event, pid in
                #expect(pid == 42)
                if event.type == .keyUp { posted.withLock { $0 += 1 } }
            }
        )
        let realExecutor = DesktopActionExecutor(
            backend: backend, periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor, windowTargetResolver: WindowTargetResolver(
                backgroundPID: { _ in 42 }, focusForTyping: { _, _, _ in }, foregroundPID: { 30 },
                focusedField: { AXUIElementCreateApplication($0) },
                fieldAtPoint: { pid, _ in AXUIElementCreateApplication(pid) }
            ), sleepBetweenFrames: false
        )
        let decision: SafetyDecision = end == .deferred ? .requireConfirm(reason: "Review") : .allow
        let coordinator = try await start(decision, backend: realExecutor)
        defer { Task { await coordinator.shutdown() } }
        let point = NormalizedPoint(x: 100, y: 200)
        let unrelated = FocusRoutingSnapshot(launcherIsKey: false, frontmostPID: 30)
        monitor.updateFocusRoutingSnapshot(unrelated)
        frame()
        send(.begin, .type(text: "", point: point))
        if end == .deferred || end == .waiting {
            frame(2)
            try await waitFor { socket.sentEnvelopes.contains { $0.mediaFrameValue?.frameId == 2 } }
            #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: 0) == (end == .deferred))
            return
        }
        send(.delta, .type(text: "a", point: point))
        try await waitFor { posted.withLock { $0 == 1 } }
        // The executor is idle between SSE bursts, with no more keys pending.
        _ = await realExecutor.currentCursorAngleDegrees
        monitor.updateFocusRoutingSnapshot(unrelated)
        switch end {
        case .ready:
            #expect(!monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
            send(.ready, .type(text: "ab", point: point))
        case .activated:
            monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: 42))
        case .cancelled: send(.cancelled, .type(text: "", point: point))
        case .error: send(.delta, .type(text: "\n", point: point))
        case .teardown: await coordinator.stopSession()
        case .escape: #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode))
        case .pointer: #expect(monitor.recordPointerMoveEvent(userData: 0, location: .zero, deltaPoints: 100))
        case .lateConfirmation:
            send(.ready, .type(text: "a\n", point: point))
            try await waitFor { coordinator.cursorPanel.activeConfirmationID != nil }
            #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
        case .waiting, .deferred: return
        }
        if end != .teardown {
            try await waitFor { !results.isEmpty }
            if end == .ready { #expect(results.first?.status == .ok) }
            if end == .activated {
                #expect(results.first?.status == .skippedStale)
                #expect(results.first?.partialTypedText == "a")
                try await waitFor {
                    socket.sentEnvelopes.contains {
                        if case .inputNack(_, .keyboard, _, _) = $0 { return true }
                        return false
                    }
                }
            }
        }
        #expect(posted.withLock { $0 } == (end == .ready ? 2 : 1))
        monitor.updateFocusRoutingSnapshot(unrelated)
        #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
    }

    @Test("Secure AX hit at an unfocused point blocks typing before activation")
    func secureField() {
        let decision = SafetyGuard.evaluateLive(
            action: .type(text: "", point: .init(x: 100, y: 200)), in: display,
            contextProvider: { _ in WindowContextSnapshot(
                bundleID: "test", windowTitle: nil, secureInputActive: false, targetPointPID: 42
            ) },
            secureFieldAtPoint: { _, _ in true }
        )
        #expect(decision == .block(reason: "Secure text field at target point"))
    }

    @Test("Foreground web control clicks once and streams mapped and IME text to their respective destinations", arguments: [false, true])
    func foregroundWebControlClickFallbackDuringLiveTyping(_ imeActive: Bool) async throws {
        let recorded = OSAllocatedUnfairLock(initialState: [CGEventType]())
        let backend = CGEventPostingBackend(
            cursorLocationProvider: { CGPoint(x: 100, y: 100) },
            warpHandler: { _, _ in },
            eventSink: { event in
                let kind = event.type
                if kind == .keyDown || kind == .keyUp { #expect(!imeActive) }
                recorded.withLock { $0.append(kind) }
            },
            targetedEventSink: { event, pid in
                #expect(imeActive && pid == 501)
                #expect(event.getIntegerValueField(.keyboardEventKeycode) == DesktopTextLayout.unmappedUnicodeKeyCode)
                let kind = event.type
                recorded.withLock { $0.append(kind) }
            }
        )
        let resolver = WindowTargetResolver(
            backgroundPID: { _ in nil },
            foregroundPID: { 501 },
            focusedField: { _ in nil },
            fieldAtPoint: { _, _ in nil }
        )
        let realExecutor = DesktopActionExecutor(
            backend: backend,
            periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            inputMonitor: monitor,
            windowTargetResolver: resolver,
            preserveUserCursor: false,
            sleepBetweenFrames: false,
            isInputMethodActiveProvider: { imeActive }
        )
        let coordinator = try await start(backend: realExecutor)
        defer { Task { await coordinator.shutdown() } }
        let point = NormalizedPoint(x: 120, y: 580)
        frame()
        send(.begin, .type(text: "", point: point))
        send(.delta, .type(text: "Agnes", point: point))
        send(.delta, .type(text: "harness", point: point))
        send(.ready, .type(text: "Agnesharness", point: point))
        try await waitFor { !results.isEmpty }
        #expect(results.map(\.status) == [.ok])
        let posted = recorded.withLock { $0 }
        #expect(posted.filter { $0 == .leftMouseDown }.count == 1)
        #expect(posted.filter { $0 == .leftMouseUp }.count == 1)
        #expect(posted.filter { $0 == .keyDown }.count == "Agnesharness".count)
    }
}
