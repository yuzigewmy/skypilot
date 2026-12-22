import CoreGraphics
import Foundation
import os
import SkyPilotProtocol
import Testing
@testable import SkyPilotControl

@Suite("Hold, release, angle and background focus")
struct HoldReleaseAndBackgroundFocusTests {
    private let display = DisplayGeometry(
        id: 1, widthPoints: 1001, heightPoints: 1001, scaleFactor: 2
    )
    private let point = NormalizedPoint(x: 510, y: 320)

    @Test("Hold checks the actual target and never bypasses secure input or dangerous shortcuts")
    @MainActor
    func holdSafety() throws {
        let action = try JSONDecoder().decode(DesktopAction.self, from: Data(
            #"{"kind":"hold","point":{"x":510,"y":320},"keys":["Return"]}"#.utf8
        ))
        #expect(SafetyGuard.targetScreenPoints(for: action, in: display) == [CGPoint(x: 510, y: 320)])
        func evaluate(_ bundle: String? = nil, title: String? = nil, secure: Bool = false) -> SafetyDecision {
            SafetyGuard.evaluateLive(action: action, in: display) { location in
                WindowContextSnapshot(
                    bundleID: "com.apple.TextEdit", windowTitle: nil, secureInputActive: secure,
                    targetPointBundleID: location == nil ? nil : bundle,
                    targetPointWindowTitle: location == nil ? nil : title
                )
            }
        }
        #expect(evaluate() == .allow)
        #expect(evaluate("com.apple.Terminal") == .requireConfirm(reason: "Execute command in terminal"))
        #expect(evaluate(secure: true) == .block(reason: "macOS Secure Input is active"))
        #expect(evaluate("com.apple.Passwords") == .block(reason: "Blocked sensitive application: com.apple.Passwords"))
        #expect(evaluate(title: "Incognito") == .block(reason: "Private/Incognito window is blocked (Incognito)"))
    }

    @Test("An unfocused secure field blocks hold even when global Secure Input is off")
    @MainActor
    func unfocusedPasswordField() {
        let decision = SafetyGuard.evaluateLive(
            action: .hold(point: point, keys: ["a"]), in: display,
            contextProvider: { location in
                WindowContextSnapshot(
                    bundleID: "com.apple.TextEdit", windowTitle: nil, secureInputActive: false,
                    targetPointBundleID: "com.apple.Safari", frontmostPID: 10,
                    targetPointPID: location == nil ? nil : 72
                )
            },
            secureFieldAtPoint: { pid, location in
                #expect(pid == 72)
                #expect(location == CGPoint(x: 510, y: 320))
                return true
            }
        )
        #expect(decision == .block(reason: "Secure text field at target point"))
    }

    @Test("Held destructive chords require confirmation, including combined and alternate key names")
    func holdChords() {
        let context = WindowContextSnapshot(bundleID: nil, windowTitle: nil, secureInputActive: false)
        for keys in [["Cmd+q"], ["RightCommand", "Delete"], ["⌘", "⌫"]] {
            guard case .requireConfirm = SafetyGuard.evaluate(
                action: .hold(point: point, keys: keys), context: context
            ) else {
                Issue.record("Unconfirmed destructive hold \(keys)")
                return
            }
        }
    }

    private struct Delivery: Sendable, Equatable {
        let pid: pid_t?
        let type: CGEventType
        let code: Int64
        let location: CGPoint
        let flags: CGEventFlags

        init(_ pid: pid_t?, _ event: CGEvent) {
            self.pid = pid
            type = event.type
            location = event.location
            flags = event.flags
            code = event.getIntegerValueField(.keyboardEventKeycode)
            #expect(event.getIntegerValueField(.eventSourceUserData) == kSkyPilotSyntheticEventTag)
        }
    }

    private final class Recorder: Sendable {
        let events = OSAllocatedUnfairLock(initialState: [Delivery]())
        var deliveries: [Delivery] { events.withLock { $0 } }

        func executor(
            monitor: PhysicalInputMonitor? = nil,
            pid: pid_t? = 72,
            frontmostBundleID: String? = nil,
            focus: @escaping @Sendable (pid_t, CGPoint, Bool) throws -> Void = { _, _, _ in }
        ) -> DesktopActionExecutor {
            DesktopActionExecutor(
                backend: CGEventPostingBackend(
                    cursorLocationProvider: { CGPoint(x: 30, y: 40) },
                    warpHandler: { _, _ in Issue.record("Unexpected physical cursor warp") },
                    eventSink: { [events] event in
                        let delivery = Delivery(nil, event)
                        events.withLock { $0.append(delivery) }
                    },
                    targetedEventSink: { [events] event, pid in
                        let delivery = Delivery(pid, event)
                        events.withLock { $0.append(delivery) }
                    }
                ),
                periodSubstitutionGuard: PeriodSubstitutionGuard(store: InMemoryDefaultsStore()),
                inputMonitor: monitor,
                windowTargetResolver: WindowTargetResolver(
                    backgroundPID: { _ in pid }, focusForTyping: focus,
                    frontmostApplication: { pid.map { ($0, frontmostBundleID) } }
                ),
                preserveUserCursor: false,
                sleepBetweenFrames: false,
                isInputMethodActiveProvider: { true }
            )
        }
    }

    @Test("Browser shortcuts recheck the exact foreground app and target only its PID")
    func instantBrowserGuard() async throws {
        let recorder = Recorder()
        let safari = "com.apple.Safari"
        let action = DesktopAction.hotkey(keys: ["Command", "r"], requiredBrowserBundleId: safari)
        func evaluate(_ action: DesktopAction, _ bundle: String?, secure: Bool = false) -> SafetyDecision {
            SafetyGuard.evaluate(action: action, context: WindowContextSnapshot(
                bundleID: bundle, windowTitle: nil, secureInputActive: secure
            ))
        }
        #expect(evaluate(action, safari) == .allow)
        for bundle in [nil, "com.apple.TextEdit", "com.google.Chrome"] {
            #expect(evaluate(action, bundle) != .allow)
            let executor = recorder.executor(frontmostBundleID: bundle)
            await #expect(throws: DesktopActionExecutorError.self) {
                try await executor.execute(action, in: display) { _, _, _ in }
            }
        }
        let fake = "com.apple.Safari.fake"
        #expect(evaluate(.hotkey(keys: ["Command", "r"], requiredBrowserBundleId: fake), fake) != .allow)
        #expect(evaluate(.hotkey(keys: ["Command", "r"]), "com.apple.TextEdit") == .allow)
        #expect(evaluate(.authorizeOpen(appName: "Safari"), "com.apple.Passwords") != .allow)
        #expect(evaluate(.authorizeOpen(appName: "Safari"), safari, secure: true) != .allow)
        #expect(recorder.deliveries.isEmpty)
        try await recorder.executor(frontmostBundleID: safari).execute(action, in: display) { _, _, _ in }
        #expect(recorder.deliveries.map(\.code) == [55, 15, 15, 55])
        #expect(recorder.deliveries.allSatisfy { $0.pid == 72 })
    }

    @Test("Symbolic shortcuts must be standalone and cannot be held or combined with other keys")
    func symbolicChordGuard() async throws {
        let recorder = Recorder()
        let executor = recorder.executor()
        let invalid: [DesktopAction] = [
            .hold(point: point, keys: ["Spotlight"]),
            .hold(point: point, keys: ["Spotlight", "q"]),
            .hotkey(keys: ["Spotlight", "q"])
        ]
        for action in invalid {
            let context = WindowContextSnapshot(bundleID: nil, windowTitle: nil, secureInputActive: false)
            guard case .block = SafetyGuard.evaluate(action: action, context: context) else {
                Issue.record("Unsafe symbolic shortcut allowed")
                return
            }
            await #expect(throws: DesktopActionExecutorError.self) {
                try await executor.execute(action, in: display) { _, _, _ in }
            }
        }
        #expect(recorder.deliveries.isEmpty)
    }

    @Test("Explicit holds guard typing, confirmation, other chords and repeated holds until release")
    func heldGuards() async throws {
        let recorder = Recorder()
        let executor = recorder.executor()
        try await executor.execute(.hold(point: point, button: .right, keys: ["Command"]), in: display) { _, _, _ in }
        let guarded: [DesktopAction] = [
            .type(text: "no", point: point, clearFirst: true),
            .confirm(confirmId: "c1", point: point, title: "Proceed?", timeoutMs: 500),
            .hotkey(keys: ["q"]), .hold(point: point, keys: ["Delete"])
        ]
        for action in guarded {
            await #expect(throws: DesktopActionExecutorError.releaseRequired(action.kind)) {
                try await executor.execute(action, in: display) { _, _, _ in }
            }
        }
        #expect(recorder.deliveries.map(\.type) == [.flagsChanged, .rightMouseDown])
        try await executor.execute(.release, in: display) { _, _, _ in }
        executor.emergencyReleaseAllHeldInputs()
        #expect(recorder.deliveries.map(\.type) == [.flagsChanged, .rightMouseDown, .rightMouseUp, .flagsChanged])
        #expect(recorder.deliveries.allSatisfy { $0.pid == 72 })
        try await executor.execute(.hotkey(keys: ["Spotlight"]), in: display) { _, _, _ in }
        #expect(recorder.deliveries.suffix(4).allSatisfy { $0.pid == nil })
    }

    @Test("Emergency release synchronously routes every up event to the originating app or HID")
    func emergencyRelease() async throws {
        for pid: pid_t? in [nil, 72] {
            let recorder = Recorder()
            let executor = recorder.executor(pid: pid)
            try await executor.execute(
                .hold(point: point, button: .left, keys: ["Shift", "a"]), in: display
            ) { _, _, _ in }
            executor.emergencyReleaseAllHeldInputs()
            executor.emergencyReleaseAllHeldInputs()
            #expect(recorder.deliveries.map(\.type) == [.flagsChanged, .keyDown, .leftMouseDown, .leftMouseUp, .keyUp, .flagsChanged])
            #expect(recorder.deliveries.suffix(2).map(\.code) == [0, 56])
            #expect(recorder.deliveries.allSatisfy { $0.pid == pid })
        }
    }

    @Test("Mouse holds drag on move with held modifiers and reject a repeated down, confirm or symbolic hotkey")
    func heldDrag() async throws {
        let recorder = Recorder()
        let executor = recorder.executor()
        let hold = DesktopAction.hold(point: point, button: .right, keys: ["Shift"])
        try await executor.execute(hold, in: display) { _, _, _ in }
        await #expect(throws: DesktopActionExecutorError.mouseButtonAlreadyHeld) {
            try await executor.execute(hold, in: display) { _, _, _ in }
        }
        let end = NormalizedPoint(x: 730, y: 640)
        try await executor.execute(.move(point: end), in: display) { _, _, _ in }
        try await executor.execute(.release, in: display) { _, _, _ in }
        let drags = recorder.deliveries.filter { $0.type == .rightMouseDragged }
        #expect(drags.count > 1)
        #expect(drags.allSatisfy { $0.pid == 72 && $0.flags.contains(.maskShift) })
        #expect(recorder.deliveries.last { $0.type == .rightMouseUp }?.location == CGPoint(x: 730, y: 640))
        try await executor.execute(.hold(point: point, button: .middle), in: display) { _, _, _ in }
        await #expect(throws: DesktopActionExecutorError.symbolicHotkeyWhileHeld) {
            try await executor.execute(.hotkey(keys: ["Spotlight"]), in: display) { _, _, _ in }
        }
        await #expect(throws: DesktopActionExecutorError.releaseRequired(.confirm)) {
            try await executor.execute(
                .confirm(confirmId: "c", point: point, title: "?", timeoutMs: 500), in: display
            ) { _, _, _ in }
        }
        try await executor.execute(.release, in: display) { _, _, _ in }
    }

    @Test("Angle persists across move, click and drag without resetting at mouse up")
    func persistentAngle() async throws {
        let recorder = Recorder()
        let executor = recorder.executor()
        let actions: [DesktopAction] = [
            .angle(degrees: -85.5), .move(point: point), .click(point: point),
            .drag(from: point, to: NormalizedPoint(x: 800, y: 100))
        ]
        for action in actions {
            let angles = OSAllocatedUnfairLock(initialState: [Double]())
            try await executor.execute(action, in: display) { _, degrees, _ in
                angles.withLock { $0.append(degrees) }
            }
            #expect(angles.withLock { $0.last } == -85.5)
        }
        await #expect(throws: DesktopActionExecutorError.invalidAngle) {
            try await executor.execute(.angle(degrees: 361), in: display) { _, _, _ in }
        }
    }

    @Test("Background clearing is AX-only and all Unicode, Tab, newline and Return events stay on PID")
    func backgroundClearAndType() async throws {
        let recorder = Recorder()
        let monitor = PhysicalInputMonitor()
        let prepared = OSAllocatedUnfairLock(initialState: false)
        let executor = recorder.executor(monitor: monitor) { pid, point, clearFirst in
            #expect(pid == 72 && point == CGPoint(x: 510, y: 320) && clearFirst)
            #expect(!monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
            prepared.withLock { $0 = true }
        }
        try await executor.execute(
            .type(text: "测🚀\t\nz", point: point, pressEnter: true, clearFirst: true), in: display
        ) { _, _, _ in }
        #expect(prepared.withLock { $0 })
        #expect(recorder.deliveries.count == 12)
        #expect(recorder.deliveries.allSatisfy { $0.pid == 72 })
        #expect(recorder.deliveries.filter { $0.type == .keyDown }.map(\.code).suffix(4) == [48, 36, 255, 36])
        #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
    }

    @Test("Unsupported AX clearing aborts with no global fallback and restores keyboard interruption")
    func refusesGlobalClear() async {
        let recorder = Recorder()
        let monitor = PhysicalInputMonitor()
        let executor = recorder.executor(monitor: monitor) { _, _, clearFirst in
            #expect(clearFirst)
            throw DesktopActionExecutorError.backgroundClearUnavailable
        }
        await #expect(throws: DesktopActionExecutorError.backgroundClearUnavailable) {
            try await executor.execute(
                .type(text: "no", point: point, clearFirst: true), in: display
            ) { _, _, _ in }
        }
        #expect(recorder.deliveries.isEmpty)
        #expect(monitor.recordObservedEvent(userData: 0, scope: .keyboard))
    }

    @Test("Main-actor snapshots exempt launcher, dismiss and background input, preserving Esc and pointer NACK")
    @MainActor
    func scopedInterruptions() async throws {
        let monitor = PhysicalInputMonitor()
        let recorder = Recorder()
        let executor = recorder.executor(monitor: monitor)
        let scopes = OSAllocatedUnfairLock(initialState: [InterruptionScope]())
        monitor.setInterruptionHandler { scope in
            scopes.withLock { $0.append(scope) }
            executor.emergencyReleaseAllHeldInputs()
        }
        defer { monitor.setInterruptionHandler(nil) }
        let launcher = CGRect(x: 100, y: 10, width: 500, height: 80)
        let dismiss = CGRect(x: -500, y: 25, width: 40, height: 20)
        monitor.updateFocusRoutingSnapshot(.init(
            launcherIsKey: true, frontmostPID: 30, exemptClickScreenRects: [launcher, dismiss]
        ))
        for rect in [launcher, dismiss] {
            #expect(!monitor.recordMouseClickEvent(userData: 0, location: CGPoint(x: rect.midX, y: rect.midY)))
        }
        #expect(!monitor.recordKeyDownEvent(userData: 0, keyCode: 0))
        #expect(!monitor.recordObservedEvent(userData: 0, scope: .keyboard))
        #expect(!monitor.isInQuietPeriod())
        #expect(monitor.recordKeyDownEvent(userData: 0, keyCode: PhysicalInputMonitor.escapeKeyCode))
        #expect(monitor.recordPointerMoveEvent(userData: 0, location: .zero, deltaPoints: 42))
        monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: 30))
        try await executor.execute(.hold(point: point, keys: ["Shift"]), in: display) { _, _, _ in }
        #expect(!monitor.recordObservedEvent(userData: 0, scope: .keyboard))
        monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: 72))
        #expect(scopes.withLock { $0 } == [.escape, .pointer, .keyboard])
        #expect(recorder.deliveries.map(\.type) == [.flagsChanged, .flagsChanged])
        #expect(recorder.deliveries.first?.flags.contains(.maskShift) == true)
        #expect(recorder.deliveries.last?.flags.contains(.maskShift) == false)
        #expect(recorder.deliveries.last?.pid == 72)
        monitor.updateFocusRoutingSnapshot(.init(launcherIsKey: false, frontmostPID: 30))
        #expect(monitor.recordObservedEvent(userData: 0, scope: .keyboard))
    }

    @Test("Topmost visible non-self layer-0 window is treated as active target while occluded windows remain background")
    func topmostNonSelfWindowDetection() {
        let bounds = CGRect(x: 0, y: 0, width: 1200, height: 800).dictionaryRepresentation as NSDictionary
        let windows: [[String: Any]] = [
            [
                kCGWindowOwnerPID as String: NSNumber(value: 999),
                kCGWindowLayer as String: NSNumber(value: 25),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: bounds
            ],
            [
                kCGWindowOwnerPID as String: NSNumber(value: 501),
                kCGWindowLayer as String: NSNumber(value: 0),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: bounds
            ],
            [
                kCGWindowOwnerPID as String: NSNumber(value: 602),
                kCGWindowLayer as String: NSNumber(value: 0),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: bounds
            ]
        ]
        #expect(WindowTargetResolver.isTopmostNonSelfWindowOwner(windows, pid: 501, selfPID: 999) == true)
        #expect(WindowTargetResolver.isTopmostNonSelfWindowOwner(windows, pid: 602, selfPID: 999) == false)
    }
}
