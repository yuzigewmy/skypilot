import CoreFoundation
import CoreGraphics
import Foundation
import os
import SkyPilotProtocol

/// Magic `"SKYD"` user-data tag stamped on all synthetic `CGEvent`s posted by SkyPilot.
public let kSkyPilotSyntheticEventTag: Int64 = 0x534B5944

public struct QuietPeriodConfiguration: Sendable, Equatable {
    public var pointerSeconds: TimeInterval
    public var keyboardSeconds: TimeInterval
    public var clickSeconds: TimeInterval
    public var escapeSeconds: TimeInterval
    public var jitterThresholdPoints: Double

    public init(
        pointerSeconds: TimeInterval = 0.6,
        keyboardSeconds: TimeInterval = 0.8,
        clickSeconds: TimeInterval = 1.0,
        escapeSeconds: TimeInterval = 1.2,
        jitterThresholdPoints: Double = 2.5
    ) {
        self.pointerSeconds = pointerSeconds
        self.keyboardSeconds = keyboardSeconds
        self.clickSeconds = clickSeconds
        self.escapeSeconds = escapeSeconds
        self.jitterThresholdPoints = jitterThresholdPoints
    }

    public func quietDuration(for scope: InterruptionScope) -> TimeInterval {
        switch scope {
        case .pointer:
            return max(0.0, pointerSeconds.isFinite ? pointerSeconds : 0.0)
        case .keyboard:
            return max(0.0, keyboardSeconds.isFinite ? keyboardSeconds : 0.0)
        case .click:
            return max(0.0, clickSeconds.isFinite ? clickSeconds : 0.0)
        case .escape:
            return max(0.0, escapeSeconds.isFinite ? escapeSeconds : 0.0)
        }
    }
}

public struct FocusRoutingSnapshot: Sendable, Equatable {
    public let launcherIsKey: Bool
    public let frontmostPID: pid_t?
    public let exemptClickScreenRects: [CGRect]
    package var dragHandles: [UUID: CGRect] = [:]
    public fileprivate(set) var aiBackgroundTargetPID: pid_t?

    public init(launcherIsKey: Bool, frontmostPID: pid_t?, exemptClickScreenRects: [CGRect] = []) {
        self.launcherIsKey = launcherIsKey
        self.frontmostPID = frontmostPID
        self.exemptClickScreenRects = exemptClickScreenRects
    }

    fileprivate var exemptsKeyboard: Bool {
        launcherIsKey || (aiBackgroundTargetPID != nil && frontmostPID != aiBackgroundTargetPID)
    }
}

private final class TapCallbackContext: @unchecked Sendable {
    weak var monitor: PhysicalInputMonitor?
    var tapPort: CFMachPort?

    init(monitor: PhysicalInputMonitor) {
        self.monitor = monitor
    }
}

private func physicalInputEventTapCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else {
        return Unmanaged.passUnretained(event)
    }

    let context = Unmanaged<TapCallbackContext>.fromOpaque(userInfo).takeUnretainedValue()

    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tapPort = context.tapPort {
            CGEvent.tapEnable(tap: tapPort, enable: true)
        }
        return Unmanaged.passUnretained(event)
    }

    guard let monitor = context.monitor else {
        return Unmanaged.passUnretained(event)
    }

    let userData = event.getIntegerValueField(.eventSourceUserData)
    if PhysicalInputMonitor.isSyntheticSkyPilotEvent(userData: userData) {
        return Unmanaged.passUnretained(event)
    }

    let now = ProcessInfo.processInfo.systemUptime

    switch type {
    case .keyDown:
        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        _ = monitor.recordKeyDownEvent(
            userData: userData,
            keyCode: keyCode,
            flags: event.flags,
            now: now
        )

    case .flagsChanged:
        _ = monitor.recordObservedEvent(
            userData: userData,
            scope: .keyboard,
            deltaPoints: 10.0,
            now: now
        )

    case .leftMouseDown:
        _ = monitor.recordMouseClickEvent(
            userData: userData,
            button: .left,
            isDown: true,
            location: event.location,
            flags: event.flags,
            now: now
        )

    case .leftMouseUp:
        _ = monitor.recordMouseClickEvent(
            userData: userData,
            button: .left,
            isDown: false,
            location: event.location,
            now: now
        )

    case .rightMouseDown:
        _ = monitor.recordMouseClickEvent(
            userData: userData,
            button: .right,
            isDown: true,
            location: event.location,
            now: now
        )

    case .otherMouseDown:
        _ = monitor.recordMouseClickEvent(
            userData: userData,
            button: .middle,
            isDown: true,
            location: event.location,
            now: now
        )

    case .mouseMoved:
        let dx = event.getDoubleValueField(.mouseEventDeltaX)
        let dy = event.getDoubleValueField(.mouseEventDeltaY)
        let delta = hypot(dx, dy)
        _ = monitor.recordPointerMoveEvent(
            userData: userData,
            location: event.location,
            deltaPoints: delta,
            now: now
        )

    case .leftMouseDragged:
        let dx = event.getDoubleValueField(.mouseEventDeltaX)
        let dy = event.getDoubleValueField(.mouseEventDeltaY)
        let delta = hypot(dx, dy)
        _ = monitor.recordMouseDragEvent(
            userData: userData,
            button: .left,
            location: event.location,
            deltaPoints: delta,
            now: now
        )

    case .rightMouseDragged:
        let dx = event.getDoubleValueField(.mouseEventDeltaX)
        let dy = event.getDoubleValueField(.mouseEventDeltaY)
        let delta = hypot(dx, dy)
        _ = monitor.recordMouseDragEvent(
            userData: userData,
            button: .right,
            location: event.location,
            deltaPoints: delta,
            now: now
        )

    case .otherMouseDragged:
        let dx = event.getDoubleValueField(.mouseEventDeltaX)
        let dy = event.getDoubleValueField(.mouseEventDeltaY)
        let delta = hypot(dx, dy)
        _ = monitor.recordMouseDragEvent(
            userData: userData,
            button: .middle,
            location: event.location,
            deltaPoints: delta,
            now: now
        )

    case .scrollWheel:
        let ptY = event.getDoubleValueField(.scrollWheelEventPointDeltaAxis1)
        let ptX = event.getDoubleValueField(.scrollWheelEventPointDeltaAxis2)
        let lineY = Double(event.getIntegerValueField(.scrollWheelEventDeltaAxis1))
        let delta = max(hypot(ptX, ptY), abs(lineY) * 10.0)
        _ = monitor.recordObservedEvent(
            userData: userData,
            scope: .pointer,
            deltaPoints: delta,
            now: now
        )

    default:
        break
    }

    return Unmanaged.passUnretained(event)
}

/// Monitors physical human HID events via a `.listenOnly` `CGEventTap` on a dedicated background
/// `CFRunLoop` thread, filtering out SkyPilot's own `0x534B5944`-tagged synthetic events and
/// short-lived `CGWarpMouseCursorPosition` parked-pointer restoration moves.
public final class PhysicalInputMonitor: @unchecked Sendable {
    public static let tabKeyCode: Int64 = 48
    public static let escapeKeyCode: Int64 = 53
    private static let confirmPillHitTolerancePoints: CGFloat = 4.0
    private static let confirmPillDragTolerancePoints: CGFloat = 8.0
    private static let maxPendingExpectedWarps: Int = 8

    private struct ConfirmationGate: Sendable {
        var isActive: Bool = false
        var pillScreenFrame: CGRect?
    }

    private struct ExpectedCursorWarp: Sendable {
        let targetPoint: CGPoint
        let expiresAt: TimeInterval
        let tolerancePoints: Double
    }

    private struct TapSessionHandle: @unchecked Sendable {
        var sessionID: UInt64 = 0
        var tapPort: CFMachPort?
        var tapRunLoop: CFRunLoop?
        var tapThread: Thread?
        var isStopped: Bool = false
    }

    private struct State: Sendable {
        var quietUntil: TimeInterval = -.infinity
        var onHumanInterruption: (@Sendable (InterruptionScope) -> Void)?
        var expectedWarps: [ExpectedCursorWarp] = []
        var confirmationGate = ConfirmationGate()
        var draggedHandle: UUID?
        var focus = FocusRoutingSnapshot(launcherIsKey: false, frontmostPID: nil)
        var nextSessionID: UInt64 = 0
        var session = TapSessionHandle()
    }

    public let configuration: QuietPeriodConfiguration
    private let state: OSAllocatedUnfairLock<State>
    private let lifecycleLock = NSLock()

    public init(
        configuration: QuietPeriodConfiguration = QuietPeriodConfiguration(),
        onHumanInterruption: (@Sendable (InterruptionScope) -> Void)? = nil
    ) {
        self.configuration = configuration
        self.state = OSAllocatedUnfairLock(
            initialState: State(onHumanInterruption: onHumanInterruption)
        )
    }

    deinit {
        stop()
    }

    public static func isSyntheticSkyPilotEvent(userData: Int64) -> Bool {
        userData == kSkyPilotSyntheticEventTag
    }

    public static func scopeForKeyCode(_ keyCode: Int64) -> InterruptionScope {
        keyCode == escapeKeyCode ? .escape : .keyboard
    }

    public func setInterruptionHandler(_ handler: (@Sendable (InterruptionScope) -> Void)?) {
        state.withLock { $0.onHumanInterruption = handler }
    }

    @MainActor
    public func updateFocusRoutingSnapshot(_ snapshot: FocusRoutingSnapshot) {
        let activatedTarget = state.withLock { state in
            let previous = state.focus
            state.focus = snapshot
            if let id = state.draggedHandle, snapshot.dragHandles[id] == nil { state.draggedHandle = nil }
            state.focus.aiBackgroundTargetPID = previous.aiBackgroundTargetPID
            return previous.aiBackgroundTargetPID != nil
                && previous.aiBackgroundTargetPID == snapshot.frontmostPID
                && (previous.frontmostPID != snapshot.frontmostPID || (previous.launcherIsKey && !snapshot.launcherIsKey))
        }
        if activatedTarget {
            notifyInterruption(.keyboard, now: ProcessInfo.processInfo.systemUptime)
        }
    }

    func setAIBackgroundTargetPID(_ pid: pid_t?) {
        state.withLock { $0.focus.aiBackgroundTargetPID = pid }
    }

    /// Configures the active `ConfirmPill` interaction gate so unmodified `Tab`, pointer movement
    /// toward the pill, and left-clicks inside `pillScreenFrame` (expanded by `4pt`) do not trigger
    /// self-sabotaging `input.nack`s or quiet periods while the user approves/cancels a confirmation.
    public func setConfirmationGate(isActive: Bool, pillScreenFrame: CGRect?) {
        let sanitizedFrame: CGRect? = {
            guard isActive,
                  let rect = pillScreenFrame,
                  rect.origin.x.isFinite,
                  rect.origin.y.isFinite,
                  rect.size.width.isFinite,
                  rect.size.height.isFinite,
                  rect.size.width > 0,
                  rect.size.height > 0
            else {
                return nil
            }
            return rect
        }()

        state.withLock { state in
            state.confirmationGate = ConfirmationGate(
                isActive: isActive,
                pillScreenFrame: sanitizedFrame
            )
        }
    }

    /// Registers an expected untagged `.mouseMoved` landing near `targetPoint` caused by
    /// `CGWarpMouseCursorPosition` so parked-cursor restoration does not self-trigger NACKs.
    public func expectCursorWarp(
        to targetPoint: CGPoint,
        windowSeconds: TimeInterval = 0.08,
        tolerancePoints: Double = 4.0,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) {
        guard targetPoint.x.isFinite, targetPoint.y.isFinite else {
            return
        }
        let safeNow = now.isFinite ? now : ProcessInfo.processInfo.systemUptime
        let safeWindow = (windowSeconds.isFinite && windowSeconds > 0.0) ? windowSeconds : 0.08
        let safeTolerance = (tolerancePoints.isFinite && tolerancePoints >= 0.0) ? tolerancePoints : 4.0

        state.withLock { state in
            state.expectedWarps.removeAll { safeNow > $0.expiresAt }
            if state.expectedWarps.count >= Self.maxPendingExpectedWarps {
                state.expectedWarps.removeFirst(state.expectedWarps.count - Self.maxPendingExpectedWarps + 1)
            }
            state.expectedWarps.append(
                ExpectedCursorWarp(
                    targetPoint: targetPoint,
                    expiresAt: safeNow + safeWindow,
                    tolerancePoints: safeTolerance
                )
            )
        }
    }

    /// Evaluates a `.mouseMoved` event against synthetic tagging, expected cursor-warp landing
    /// tolerance, and sub-threshold pointer jitter.
    @discardableResult
    public func recordPointerMoveEvent(
        userData: Int64,
        location: CGPoint,
        deltaPoints: Double,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        if Self.isSyntheticSkyPilotEvent(userData: userData) {
            return false
        }

        let safeNow = now.isFinite ? now : ProcessInfo.processInfo.systemUptime

        let suppressedByGateOrExpectedWarp = state.withLock { state -> Bool in
            if state.confirmationGate.isActive {
                return true
            }
            state.expectedWarps.removeAll { safeNow > $0.expiresAt }
            guard !state.expectedWarps.isEmpty,
                  location.x.isFinite,
                  location.y.isFinite
            else {
                return false
            }
            return state.expectedWarps.contains { warp in
                let distanceToTarget = hypot(
                    Double(location.x - warp.targetPoint.x),
                    Double(location.y - warp.targetPoint.y)
                )
                return distanceToTarget <= warp.tolerancePoints
            }
        }

        if suppressedByGateOrExpectedWarp {
            return false
        }

        return recordObservedEvent(
            userData: userData,
            scope: .pointer,
            deltaPoints: deltaPoints,
            now: safeNow
        )
    }

    /// Pure testable classification helper: ignores synthetic `0x534B5944` events and
    /// sub-threshold pointer jitter; updates quiet-period deadline and invokes `onHumanInterruption`.
    @discardableResult
    public func recordObservedEvent(
        userData: Int64,
        scope: InterruptionScope,
        deltaPoints: Double = 10.0,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        if Self.isSyntheticSkyPilotEvent(userData: userData) {
            return false
        }

        if scope == .pointer {
            guard deltaPoints.isFinite, abs(deltaPoints) >= configuration.jitterThresholdPoints else {
                return false
            }
        }

        if scope == .keyboard, state.withLock({ $0.focus.exemptsKeyboard }) {
            return false
        }
        notifyInterruption(scope, now: now)
        return true
    }

    private func notifyInterruption(_ scope: InterruptionScope, now: TimeInterval) {
        let safeNow = now.isFinite ? now : ProcessInfo.processInfo.systemUptime
        let duration = configuration.quietDuration(for: scope)

        let callback = state.withLock { state -> (@Sendable (InterruptionScope) -> Void)? in
            state.expectedWarps.removeAll()
            if scope == .escape { state.draggedHandle = nil }
            state.quietUntil = max(state.quietUntil, safeNow + duration)
            return state.onHumanInterruption
        }

        callback?(scope)
    }

    @discardableResult
    public func recordMouseClickEvent(
        userData: Int64,
        button: MouseButton = .left,
        isDown: Bool = true,
        location: CGPoint,
        flags: CGEventFlags = [],
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        if Self.isSyntheticSkyPilotEvent(userData: userData) {
            return false
        }
        let exempt = state.withLock { state in
            if button == .left { state.draggedHandle = nil }
            guard isDown else { return true }
            if let handle = state.focus.dragHandles.first(where: { $0.value.contains(location) }) {
                guard button == .left, flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift]).isEmpty else {
                    return false
                }
                state.draggedHandle = handle.key
                return true
            }
            return state.focus.exemptClickScreenRects.contains { $0.contains(location) }
        }
        if exempt { return false }
        if button == .left, location.x.isFinite, location.y.isFinite {
            let insideActiveConfirmPill = state.withLock { state -> Bool in
                guard state.confirmationGate.isActive,
                      let pillFrame = state.confirmationGate.pillScreenFrame
                else {
                    return false
                }
                return pillFrame
                    .insetBy(
                        dx: -Self.confirmPillHitTolerancePoints,
                        dy: -Self.confirmPillHitTolerancePoints
                    )
                    .contains(location)
            }
            if insideActiveConfirmPill {
                return false
            }
        }

        return recordObservedEvent(
            userData: userData,
            scope: .click,
            deltaPoints: 10.0,
            now: now
        )
    }

    @discardableResult
    public func recordMouseDragEvent(
        userData: Int64,
        button: MouseButton = .left,
        location: CGPoint,
        deltaPoints: Double,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        if Self.isSyntheticSkyPilotEvent(userData: userData) {
            return false
        }
        if button == .left, location.x.isFinite, location.y.isFinite {
            let exemptDrag = state.withLock { state -> Bool in
                if state.draggedHandle != nil { return true }
                guard state.confirmationGate.isActive,
                      let pillFrame = state.confirmationGate.pillScreenFrame
                else {
                    return false
                }
                return pillFrame
                    .insetBy(
                        dx: -Self.confirmPillDragTolerancePoints,
                        dy: -Self.confirmPillDragTolerancePoints
                    )
                    .contains(location)
            }
            if exemptDrag {
                return false
            }
        }
        return recordObservedEvent(
            userData: userData,
            scope: .pointer,
            deltaPoints: deltaPoints,
            now: now
        )
    }

    @discardableResult
    public func recordKeyDownEvent(
        userData: Int64,
        keyCode: Int64,
        flags: CGEventFlags = [],
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        if Self.isSyntheticSkyPilotEvent(userData: userData) {
            return false
        }
        if keyCode == Self.tabKeyCode {
            let blockingModifiers: CGEventFlags = [
                .maskCommand,
                .maskAlternate,
                .maskControl,
                .maskShift
            ]
            if flags.intersection(blockingModifiers).isEmpty,
               state.withLock({ $0.confirmationGate.isActive }) {
                return false
            }
        }
        let scope = Self.scopeForKeyCode(keyCode)
        return recordObservedEvent(userData: userData, scope: scope, deltaPoints: 10.0, now: now)
    }

    public func isInQuietPeriod(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        guard now.isFinite else {
            return false
        }
        return state.withLock { now < $0.quietUntil }
    }

    /// Installs a `.listenOnly` `CGEventTap` at `.cghidEventTap` on a dedicated background
    /// `CFRunLoop` thread. Serialized with `stop()` via `lifecycleLock` + monotonic `sessionID`.
    @discardableResult
    public func start(
        onHumanInterruption: @escaping @Sendable (InterruptionScope) -> Void
    ) -> Bool {
        lifecycleLock.lock()
        defer { lifecycleLock.unlock() }

        stopLocked()

        guard CGPreflightListenEventAccess() else { return false }
        let context = TapCallbackContext(monitor: self)
        let retainedContext = Unmanaged.passRetained(context)
        let rawUserInfo = retainedContext.toOpaque()

        let watchedTypes: [CGEventType] = [
            .mouseMoved,
            .leftMouseDown,
            .leftMouseUp,
            .rightMouseDown,
            .otherMouseDown,
            .leftMouseDragged,
            .rightMouseDragged,
            .otherMouseDragged,
            .scrollWheel,
            .keyDown,
            .flagsChanged
        ]
        var eventMask: CGEventMask = 0
        for eventType in watchedTypes {
            eventMask |= (1 << CGEventMask(eventType.rawValue))
        }

        guard let tapPort = CGEvent.tapCreate(
            tap: .cghidEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: physicalInputEventTapCallback,
            userInfo: rawUserInfo
        ) else {
            retainedContext.release()
            return false
        }

        context.tapPort = tapPort

        guard let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tapPort, 0) else {
            CFMachPortInvalidate(tapPort)
            retainedContext.release()
            return false
        }

        let initialHandle = TapSessionHandle(
            sessionID: 0,
            tapPort: tapPort,
            tapRunLoop: nil,
            tapThread: nil,
            isStopped: false
        )
        let sessionID = state.withLock { state -> UInt64 in
            state.nextSessionID &+= 1
            let assignedID = state.nextSessionID
            state.onHumanInterruption = onHumanInterruption
            var assignedHandle = initialHandle
            assignedHandle.sessionID = assignedID
            state.session = assignedHandle
            return assignedID
        }

        let readySemaphore = DispatchSemaphore(value: 0)
        final class NonSendableTapBox: @unchecked Sendable {
            let sessionID: UInt64
            let tapPort: CFMachPort
            let source: CFRunLoopSource
            let rawUserInfo: UnsafeMutableRawPointer

            init(
                sessionID: UInt64,
                tapPort: CFMachPort,
                source: CFRunLoopSource,
                rawUserInfo: UnsafeMutableRawPointer
            ) {
                self.sessionID = sessionID
                self.tapPort = tapPort
                self.source = source
                self.rawUserInfo = rawUserInfo
            }
        }
        let tapBox = NonSendableTapBox(
            sessionID: sessionID,
            tapPort: tapPort,
            source: runLoopSource,
            rawUserInfo: rawUserInfo
        )

        let thread = Thread { [weak self] in
            let currentRunLoop = CFRunLoopGetCurrent()
            let runLoopBox = TapSessionHandle(
                sessionID: tapBox.sessionID,
                tapPort: nil,
                tapRunLoop: currentRunLoop,
                tapThread: nil,
                isStopped: false
            )

            let shouldEnterRunLoop: Bool = self?.state.withLock { state in
                guard state.session.sessionID == tapBox.sessionID && !state.session.isStopped else {
                    return false
                }
                state.session.tapRunLoop = runLoopBox.tapRunLoop
                return true
            } ?? false

            if shouldEnterRunLoop {
                CFRunLoopAddSource(currentRunLoop, tapBox.source, .commonModes)
                CGEvent.tapEnable(tap: tapBox.tapPort, enable: true)
                readySemaphore.signal()

                CFRunLoopRun()

                CFRunLoopRemoveSource(currentRunLoop, tapBox.source, .commonModes)
            } else {
                readySemaphore.signal()
            }

            Unmanaged<TapCallbackContext>.fromOpaque(tapBox.rawUserInfo).release()
        }
        thread.name = "dev.skypilot.PhysicalInputMonitor"
        thread.qualityOfService = .userInteractive

        let threadBox = TapSessionHandle(
            sessionID: sessionID,
            tapPort: nil,
            tapRunLoop: nil,
            tapThread: thread,
            isStopped: false
        )
        state.withLock { state in
            if state.session.sessionID == sessionID {
                state.session.tapThread = threadBox.tapThread
            }
        }

        thread.start()
        readySemaphore.wait()
        return true
    }

    public func stop() {
        lifecycleLock.lock()
        defer { lifecycleLock.unlock() }
        stopLocked()
    }

    private func stopLocked() {
        let oldSession = state.withLock { state -> TapSessionHandle in
            state.confirmationGate = ConfirmationGate()
            state.focus = FocusRoutingSnapshot(launcherIsKey: false, frontmostPID: nil)
            state.draggedHandle = nil
            var current = state.session
            current.isStopped = true
            state.session = TapSessionHandle(
                sessionID: current.sessionID,
                tapPort: nil,
                tapRunLoop: nil,
                tapThread: nil,
                isStopped: true
            )
            return current
        }

        if let tapPort = oldSession.tapPort {
            CGEvent.tapEnable(tap: tapPort, enable: false)
            CFMachPortInvalidate(tapPort)
        }
        if let runLoop = oldSession.tapRunLoop {
            CFRunLoopStop(runLoop)
        }
    }
}
