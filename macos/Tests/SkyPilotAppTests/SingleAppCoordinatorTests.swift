import AppKit
import Foundation
import Testing
import os
@testable import SkyPilotApp
import SkyPilotCapture
import SkyPilotControl
import SkyPilotProtocol

private final class ScopedCapturer: ScreenCapturing, SingleAppCapturing, @unchecked Sendable {
    private let lock = NSLock()
    private var scope = CaptureScope.desktop
    private var invalidated: (@Sendable () -> Void)?
    private var frames: (@Sendable (CapturedScreenFrame) -> Void)?
    private var starts: [CaptureScope] = []
    private var audio = false
    var beforeAudioChange: (@Sendable (Bool) async -> Void)?
    var failStart = false
    var emit: (@Sendable (CapturedScreenFrame) -> Void)? { lock.withLock { frames } }
    var invalidate: (@Sendable () -> Void)? { lock.withLock { invalidated } }
    var started: [CaptureScope] { lock.withLock { starts } }
    var capturesAudio: Bool { lock.withLock { audio } }

    func setCaptureScope(_ scope: CaptureScope, onInvalidated: @escaping @Sendable () -> Void) {
        lock.withLock {
            self.scope = scope
            invalidated = onInvalidated
        }
    }

    func start(
        excludedWindowIDs: Set<CGWindowID>, maxWidthPx: Int, fps: Double, jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        if failStart { throw ScreenStreamCaptureError.screenRecordingPermissionRequired }
        lock.withLock {
            starts.append(scope)
            frames = onFrame
        }
    }

    func setSystemAudioEnabled(_ enabled: Bool) async {
        await beforeAudioChange?(enabled)
        lock.withLock { audio = enabled }
    }
    func stop() async { lock.withLock { frames = nil } }
    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {}
    func captureNow() async -> CapturedScreenFrame? { nil }
}

@MainActor
@Suite("Single-app session privacy", .serialized)
struct SingleAppCoordinatorTests {
    private let target = SingleAppTarget(pid: 4321, startTime: 123, windowID: 87, bundleIdentifier: "test.app")
    private let crop = DisplayGeometry(id: 1, originX: 45, originY: 90, widthPoints: 500, heightPoints: 300, scaleFactor: 2)
    private let desktop = DisplayGeometry(id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2)
    private let screen = ScopedCapturer()
    private let transport = MockWebSocketTransport()
    private let executor = MockDesktopActionExecutor()
    private let defaults = UserDefaults(suiteName: "tests.singleApp.\(UUID())")!

    private func makeCoordinator(using actions: (any DesktopActionExecuting)? = nil) -> SessionCoordinator {
        let coordinator = SessionCoordinator(
            initialDisplayGeometry: desktop, transportFactory: { [transport] in transport },
            voiceEngine: MockVoiceAudioController(), actionExecutor: actions ?? executor, screenCapturer: screen,
            userDefaults: defaults, safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            axInspector: { _ in Issue.record("Unscoped AX read"); return "unscoped" },
            installHardwareEventTap: false
        )
        coordinator.cursorPanel.alphaValue = 0
        coordinator.currentSingleApp = { [target] in target }
        coordinator.targetGeometry = { [crop] _ in crop }
        coordinator.foregroundPID = { [target] in target.pid }
        coordinator.referenceWindow = { [target] in (target.pid, target.windowID, .zero) }
        coordinator.frontmostBundleId = { "com.apple.Safari" }
        coordinator.isTopmost = { _, _, _ in true }
        coordinator.raiseOpenedApplication = { _, _ in Issue.record("Raised an app while locked"); return false }
        return coordinator
    }

    private func frame(_ id: Int, _ scope: CaptureScope, _ geometry: DisplayGeometry) -> CapturedScreenFrame {
        CapturedScreenFrame(
            frameId: id, captureNtpMs: 10, displayGeneration: 1, geometry: geometry,
            widthPx: 500, heightPx: 300, jpegData: Data([1]), captureScope: scope
        )
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(2)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        try #require(condition())
    }

    private func dispatch(
        _ action: DesktopAction, requiredBundleId: String? = nil, mode: CommandTargetMode? = nil,
        check: DocumentCheck? = nil, basis: Int = 1
    ) async -> CommandResultStatus? {
        let count = transport.sentEnvelopes.count
        transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
            commandId: "action-\(count)", basisFrameId: basis, basisCaptureNtpMs: 10,
            displayGeneration: 1, op: .ready, userConfirmed: true, requiredBundleId: requiredBundleId,
            targetMode: mode, documentCheck: check, action: action
        )))
        return await transport.waitForSentCount(count + 1).last?.commandResultValue?.status
    }

    @Test("Stop disconnects a single-window reconnect while the previous audio change is pending")
    func stopDuringScopeAudioChange() async throws {
        let c = makeCoordinator()
        try await c.startSession()
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        screen.beforeAudioChange = { enabled in
            if enabled {
                started.continuation.yield()
                for await _ in release.stream {}
            }
        }
        c.setSystemAudioEnabled(true)
        for await _ in started.stream { break }
        c.setSingleAppMode(true)
        _ = await transport.waitForSentCount(2)
        let stop = Task { await c.stopSession() }
        try await waitUntil { !transport.isConnected }
        release.continuation.finish()
        await stop.value
        await c.shutdown()
        #expect(screen.started == [.desktop])
        #expect(!c.screenAudioMixer.isEnabled)
    }

    @Test("Capsule switches sessions and rejects late desktop frames, wrong crops, browser history and unscoped input")
    func capsule() async throws {
        let c = makeCoordinator()
        c.setSystemAudioEnabled(true)
        try await c.startSession()
        let lateDesktopFrame = try #require(screen.emit)
        lateDesktopFrame(frame(1, .desktop, desktop))
        #expect(await transport.waitForSentCount(2).last?.mediaFrameValue?.activeBrowser == "com.apple.Safari")
        let menu = try #require(c.launcherPanel.orbView.menu)
        let toggle = try #require(menu.item(withTitle: "限定当前应用"))
        #expect(toggle.state == .off)
        menu.performActionForItem(at: menu.index(of: toggle))
        #expect(toggle.state == .on)
        try await waitUntil { screen.started.count == 2 }
        #expect(screen.started == [.desktop, .singleApp(target)])
        #expect(c.launcherPanel.statusLabel.stringValue.hasPrefix("🔒"))
        #expect(!screen.capturesAudio)
        #expect(!c.screenAudioMixer.isEnabled)
        guard case let .sessionStart(_, display, _, _, singleWindow) = transport.sentEnvelopes.last else {
            Issue.record("Expected a clean session")
            return
        }
        #expect(display == crop)
        #expect(singleWindow == true)
        lateDesktopFrame(frame(3, .desktop, desktop))
        screen.emit?(frame(5, .desktop, desktop))
        screen.emit?(frame(4, .singleApp(target), desktop))
        screen.emit?(frame(1, .singleApp(target), crop))
        let scoped = try #require(await transport.waitForSentCount(4).last?.mediaFrameValue)
        #expect(scoped.frameId == 1)
        #expect(scoped.frontmostBundleId == target.bundleIdentifier)
        #expect(scoped.activeBrowser == nil)
        #expect(scoped.supportsApplicationOpened == true)
        #expect(await dispatch(.authorizeOpen(appName: "Safari")) == .blockedSafety)
        transport.simulateServerEnvelope(.applicationOpened(appName: "Safari", urlScheme: nil))
        c.foregroundPID = { 900 }
        #expect(await dispatch(.type(text: "secret")) == .blockedSafety)
        c.foregroundPID = { [target] in target.pid }
        c.isTopmost = { _, _, _ in false }
        #expect(await dispatch(.click(point: .init(x: 500, y: 500))) == .blockedSafety)
        #expect(executor.executedActions.isEmpty)
        await c.shutdown()
    }

    @Test("A dead lock survives stop and launch, requires explicit reselection, and ignores callbacks from older locks")
    func invalidation() async throws {
        let c = makeCoordinator()
        c.setSingleAppMode(true)
        try await c.startSession()
        let stale = try #require(screen.invalidate)
        await c.stopSession()
        c.targetGeometry = { _ in nil }
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) { try await c.startSession() }
        #expect(!c.hasActiveSession)
        #expect(c.captureScope == .awaitingSelection)
        #expect(c.launcherPanel.statusLabel.stringValue.contains("重新指定窗口"))
        await c.shutdown()

        let relaunched = makeCoordinator()
        #expect(relaunched.captureScope == .awaitingSelection)
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) { try await relaunched.startSession() }
        #expect(screen.started == [.singleApp(target)])
        let menu = try #require(relaunched.launcherPanel.orbView.menu)
        let reselect = try #require(menu.item(withTitle: "重新指定窗口"))
        menu.performActionForItem(at: menu.index(of: reselect))
        try await relaunched.startSession()
        stale()
        try await Task.sleep(for: .milliseconds(15))
        #expect(relaunched.captureScope == .singleApp(target))
        screen.invalidate?()
        try await waitUntil { relaunched.captureScope == .awaitingSelection && !transport.isConnected }
        relaunched.submitTextPrompt("retry")
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) { try await relaunched.startSession() }
        #expect(screen.started == [.singleApp(target), .singleApp(target)])
        relaunched.setSingleAppMode(false)
        try await relaunched.startSession()
        #expect(screen.started.last == .desktop)
        await relaunched.shutdown()
    }

    @Test("Only current target AX and current crops reach the transport, including queued output")
    func scopedInspection() async throws {
        let c = makeCoordinator()
        c.scopedInspector = { [target, crop] baseline, _, geometry, app in
            #expect(geometry == crop)
            #expect(app == target)
            #expect(baseline == nil)
            return ("TREE: scoped", "TREE: scoped", "target", app.bundleIdentifier, [])
        }
        c.setSingleAppMode(true)
        try await c.startSession()
        screen.emit?(frame(1, .singleApp(target), crop))
        _ = await transport.waitForSentCount(2)
        #expect(await dispatch(.inspect()) == .ok)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.axSnapshot == "TREE: scoped")
        c.scopedInspector = { _, _, _, _ in ("foreign", "", "other", "other.bundle", []) }
        #expect(await dispatch(.inspect()) == .skippedStale)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.axSnapshot == nil)

        var reads = 0
        c.targetGeometry = { [crop, desktop] _ in
            reads += 1
            return reads == 1 ? crop : desktop
        }
        let before = transport.sentEnvelopes.count
        screen.emit?(frame(2, .singleApp(target), crop))
        try await waitUntil { reads >= 2 }
        #expect(transport.sentEnvelopes.count == before)
        c.targetGeometry = { _ in nil }
        screen.emit?(frame(3, .singleApp(target), crop))
        try await waitUntil { c.captureScope == .awaitingSelection && !transport.isConnected }
        #expect(transport.sentEnvelopes.count == before)
        await c.shutdown()
    }

    @Test("Document checks use only the authorized foreground body and match the original write")
    func documentReadback() async throws {
        let c = makeCoordinator()
        let calls = OSAllocatedUnfairLock(initialState: 0)
        c.scopedInspector = { _, _, _, app in ("TREE: scoped", "TREE: scoped", "one", app.bundleIdentifier, []) }
        c.documentInspector = { [target, crop] pid, windowID, write, display in
            #expect(display == crop)
            calls.withLock { $0 += 1 }
            #expect(pid == target.pid)
            #expect(windowID == target.windowID)
            if let write {
                #expect(write.ref == "A" && write.offset == 2 && write.text == "next")
            }
            return DocumentInspection(observation: .init(
                ref: "A", bodyFocused: true, writeMatch: write == nil ? nil : "full"
            ), offset: 2)
        }
        c.setSingleAppMode(true)
        try await c.startSession()
        screen.emit?(frame(1, .singleApp(target), crop))
        _ = await transport.waitForSentCount(2)
        #expect(await dispatch(.inspect()) == .ok)
        #expect(calls.withLock { $0 } == 0)
        c.scopedInspector = { _, _, _, _ in
            Issue.record("A local document check should not capture the AX tree")
            return ("", "", nil, nil, nil)
        }
        c.foregroundPID = { 900 }
        _ = await dispatch(.inspect(localOnly: true), check: .init())
        #expect(transport.sentEnvelopes.last?.commandResultValue?.document == nil)
        #expect(calls.withLock { $0 } == 0)
        c.foregroundPID = { [target] in target.pid }
        let check = DocumentCheck(expectedRef: "A")
        #expect(await dispatch(.type(text: "next"), check: .init(expectedRef: "B")) == .skippedStale)
        #expect(await dispatch(.type(text: "next", clearFirst: true), check: check) == .blockedSafety)
        #expect(await dispatch(.type(text: "next", pressEnter: true), check: check) == .blockedSafety)
        #expect(await dispatch(.type(text: "next", point: .init(x: 100, y: 100)), check: check) == .blockedSafety)
        #expect(executor.executedActions.isEmpty)
        screen.emit?(frame(2, .singleApp(target), crop))
        try await waitUntil { transport.sentEnvelopes.last?.mediaFrameValue?.frameId == 2 }
        let writeID = "action-\(transport.sentEnvelopes.count)"
        #expect(await dispatch(.type(text: "next"), check: check, basis: 2) == .ok)
        #expect(executor.executedActions == [.type(text: "next")])
        #expect(await dispatch(.inspect(localOnly: true), check: .init(writeCommandId: writeID), basis: 2) == .ok)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.document?.writeMatch == nil)
        screen.emit?(frame(3, .singleApp(target), crop))
        try await waitUntil { transport.sentEnvelopes.last?.mediaFrameValue?.frameId == 3 }
        #expect(await dispatch(.inspect(localOnly: true), check: .init(writeCommandId: "unrelated"), basis: 3) == .ok)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.document?.writeMatch == nil)
        #expect(await dispatch(.inspect(localOnly: true), check: .init(writeCommandId: writeID), basis: 3) == .ok)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.document?.writeMatch == "full")
        #expect(transport.sentEnvelopes.last?.commandResultValue?.axSnapshot == nil)
        #expect(await dispatch(.inspect(localOnly: true), check: .init(writeCommandId: writeID), basis: 3) == .ok)
        #expect(transport.sentEnvelopes.last?.commandResultValue?.document?.writeMatch == "full")
        await c.shutdown()
    }

    @Test("Restart ignores the previous stream's invalidation even with identical PID and window")
    func restartedStream() async throws {
        let c = makeCoordinator()
        c.setSingleAppMode(true)
        try await c.startSession()
        let oldCallback = try #require(screen.invalidate)
        let oldFrame = try #require(screen.emit)
        await c.stopSession()
        try await c.startSession()
        oldCallback()
        oldFrame(frame(2, .singleApp(target), crop))
        try await Task.sleep(for: .milliseconds(20))
        #expect(c.captureScope == .singleApp(target))
        #expect(transport.sentEnvelopes.compactMap(\.mediaFrameValue).isEmpty)
        await c.shutdown()
    }

    @Test("Saved routine checks the actual foreground app and point owner even in desktop mode")
    func routineTarget() async throws {
        let c = makeCoordinator()
        try await c.startSession()
        screen.emit?(frame(1, .desktop, desktop))
        _ = await transport.waitForSentCount(2)
        let click = DesktopAction.click(point: .init(x: 500, y: 500))
        #expect(await dispatch(click, requiredBundleId: "test.app") == .blockedSafety)
        c.frontmostBundleId = { "test.app" }
        c.isTopmost = { _, _, _ in false }
        #expect(await dispatch(click, requiredBundleId: "test.app") == .blockedSafety)
        #expect(executor.executedActions.isEmpty)
        await c.shutdown()
    }

    @Test("Unpositioned shortcuts and typing stay inside the selected window of the frontmost app")
    func samePIDOtherWindow() async throws {
        let c = makeCoordinator()
        c.setSingleAppMode(true)
        try await c.startSession()
        func observe(_ id: Int, window: CGWindowID, field: Int?) async {
            c.referenceWindow = { [target] in (target.pid, window, .zero) }
            c.focusedFieldID = { _ in field }
            var captured = frame(id, .singleApp(target), crop)
            if let field { captured.focus = FrameFocus(pid: target.pid, windowID: window, fieldID: field) }
            let count = transport.sentEnvelopes.count
            screen.emit?(captured)
            _ = await transport.waitForSentCount(count + 1)
        }
        let refresh = DesktopAction.hotkey(keys: ["Command", "r"])
        let write = DesktopAction.type(text: "append to A")
        for (id, field) in [(1, 92), (3, nil)] {
            await observe(id, window: 88, field: field)
            #expect(await dispatch(refresh, basis: id) == .skippedStale)
            await observe(id + 1, window: 88, field: field)
            #expect(await dispatch(write, basis: id + 1) == .skippedStale)
        }
        #expect(executor.executedActions.isEmpty)
        await observe(5, window: target.windowID, field: 91)
        #expect(await dispatch(refresh, basis: 5) == .ok)
        #expect(await dispatch(write, basis: 5) == .ok)
        #expect(executor.executedActions == [refresh, write])
        await c.shutdown()
    }

    @Test("A same-process window switch after Select All stops Delete with no accessible field")
    func samePIDOtherWindowDuringReplace() async throws {
        let keys = OSAllocatedUnfairLock(initialState: [Int64]())
        let actions = DesktopActionExecutor(
            backend: CGEventPostingBackend(
                eventSink: { _ in Issue.record("Unscoped event") },
                targetedEventSink: { event, _ in
                    let code = event.getIntegerValueField(.keyboardEventKeycode)
                    if event.type == .keyDown { keys.withLock { $0.append(code) } }
                }
            ),
            periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
            windowTargetResolver: WindowTargetResolver(foregroundPID: { [target] in target.pid }, focusedField: { _ in nil }),
            sleepBetweenFrames: false
        )
        let c = makeCoordinator(using: actions)
        c.referenceWindow = { [target] in (target.pid, keys.withLock { $0.isEmpty } ? target.windowID : 88, .zero) }
        c.setSingleAppMode(true)
        try await c.startSession()
        screen.emit?(frame(1, .singleApp(target), crop))
        _ = await transport.waitForSentCount(2)
        #expect(await dispatch(.type(text: "new", clearFirst: true)) == .skippedStale)
        #expect(keys.withLock { $0 } == [0]) // A in Command+A
        await c.shutdown()
    }

    @Test("Document navigation checks the source app before switching, without broadening routine or single-window keys")
    func returnToSource() async throws {
        let c = makeCoordinator()
        try await c.startSession()
        screen.emit?(frame(1, .desktop, desktop))
        _ = await transport.waitForSentCount(2)
        func navigate(_ keys: [String]) async -> CommandResultStatus? {
            await dispatch(.hotkey(keys: keys), requiredBundleId: "test.app", mode: .documentNavigation)
        }
        let back = ["Command", "Tab"]
        #expect(await navigate(back) == .blockedSafety)
        c.frontmostBundleId = { "test.app" }
        #expect(await dispatch(.hotkey(keys: back), requiredBundleId: "test.app") == .blockedSafety)
        #expect(await dispatch(.hotkey(keys: back), mode: .documentNavigation) == .blockedSafety)
        for keys in [["Command", "V"], ["Cmd+Q"], ["NextWindow", "Delete"]] {
            #expect(await navigate(keys) == .blockedSafety)
        }
        #expect(executor.executedActions.isEmpty)
        executor.onExecute = { [target] in
            #expect(DesktopActionExecutor.requiredTarget == nil)
            #expect(DesktopActionExecutor.keyboardFocus?.pid == target.pid)
        }
        for keys in [["SwitchApp"], ["NextWindow"], ["Cmd+Shift+\u{60}"], ["Control", "Tab"]] {
            #expect(await navigate(keys) == .ok)
        }
        let started = OSAllocatedUnfairLock(initialState: false)
        executor.onExecute = { started.withLock { $0 = true } }
        executor.artificialDelayMs = 80
        let switching = Task { await navigate(back) }
        try await waitUntil { started.withLock { $0 } }
        c.applicationActivated(pid: 900)
        #expect(await switching.value == .ok)
        c.setSingleAppMode(true)
        try await waitUntil { screen.started.count == 2 }
        let count = transport.sentEnvelopes.count
        screen.emit?(frame(1, .singleApp(target), crop))
        _ = await transport.waitForSentCount(count + 1)
        #expect(await navigate(back) == .blockedSafety)
        #expect(await navigate(["NextWindow"]) == .blockedSafety)
        #expect(executor.executedActions.count == 5)
        await c.shutdown()
    }

    @Test("Global shortcuts are blocked under a lock while editing shortcuts remain available")
    func scopedShortcuts() async throws {
        let c = makeCoordinator()
        c.setSingleAppMode(true)
        try await c.startSession()
        screen.emit?(frame(1, .singleApp(target), crop))
        _ = await transport.waitForSentCount(2)
        for keys in [["Cmd+Tab"], ["Spotlight"], ["Control", "ArrowLeft"], ["⌘", "Spacebar"], ["ShowDesktop"]] {
            #expect(await dispatch(.hotkey(keys: keys)) == .blockedSafety)
        }
        #expect(await dispatch(.hold(point: .init(x: 500, y: 500), keys: ["rcmd", "Tab"])) == .blockedSafety)
        #expect(executor.executedActions.isEmpty)
        #expect(await dispatch(.hotkey(keys: ["Command", "V"])) == .ok)
        #expect(await dispatch(.hotkey(keys: ["Shift+ArrowLeft"])) == .ok)
        await c.shutdown()
    }

    @Test("Application activation interrupts delayed scoped input and pins the executing target",
          arguments: ["typing", "stream", "scroll", "routine"])
    func focusLoss(_ kind: String) async throws {
        let c = makeCoordinator()
        let routine = kind == "routine"
        c.frontmostBundleId = { [target] in target.bundleIdentifier }
        if !routine { c.setSingleAppMode(true) }
        try await c.startSession()
        screen.emit?(frame(1, routine ? .desktop : .singleApp(target), routine ? desktop : crop))
        _ = await transport.waitForSentCount(2)
        let entered = OSAllocatedUnfairLock(initialState: false)
        executor.artificialDelayMs = 500
        executor.onExecute = { [target] in
            #expect(DesktopActionExecutor.requiredTarget?.pid == target.pid)
            #expect(DesktopActionExecutor.requiredTarget?.windowID == (routine ? nil : target.windowID))
            entered.withLock { $0 = true }
        }
        func send(_ op: DispatchOperation, _ action: DesktopAction) {
            transport.simulateServerEnvelope(.commandDispatch(CommandDispatchPayload(
                commandId: "delayed", basisFrameId: 1, basisCaptureNtpMs: 10, displayGeneration: 1,
                op: op, requiredBundleId: routine ? target.bundleIdentifier : nil, action: action
            )))
        }
        switch kind {
        case "stream":
            send(.begin, .type(text: ""))
            send(.delta, .type(text: "delayed"))
        case "scroll": send(.ready, .scroll(point: .init(x: 500, y: 500), deltaX: 0, deltaY: -10))
        case "routine": send(.ready, .click(point: .init(x: 500, y: 500)))
        default: send(.ready, .type(text: "delayed"))
        }
        try await waitUntil { entered.withLock { $0 } }
        let releases = executor.emergencyReleaseCount
        c.applicationActivated(pid: target.pid)
        #expect(executor.emergencyReleaseCount == releases)
        c.foregroundPID = { 800 }
        c.applicationActivated(pid: 800)
        #expect(executor.emergencyReleaseCount > releases)
        try await waitUntil { transport.sentEnvelopes.contains { $0.commandResultValue?.commandId == "delayed" } }
        #expect(transport.sentEnvelopes.last?.commandResultValue?.status != .ok)
        #expect(executor.executedActions.isEmpty)
        #expect(c.hasActiveSession)
        await c.shutdown()
    }

    @Test("A failed selection or scoped start cannot start desktop permission recovery")
    func failedStart() async throws {
        let c = makeCoordinator()
        c.currentSingleApp = { nil }
        c.setSingleAppMode(true)
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) { try await c.startSession() }
        c.currentSingleApp = { [target] in target }
        screen.failStart = true
        c.setSingleAppMode(true)
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) { try await c.startSession() }
        try await waitUntil { !transport.isConnected }
        #expect(c.captureScope == .awaitingSelection)
        #expect(screen.started.isEmpty)
        await c.shutdown()
    }
}
