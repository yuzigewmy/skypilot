import Carbon
import Foundation

private final class HotKeyCallbackContext: @unchecked Sendable {
    weak var monitor: GlobalHotKeyMonitor?

    init(monitor: GlobalHotKeyMonitor) {
        self.monitor = monitor
    }
}

private func globalHotKeyCarbonCallback(
    nextHandler: EventHandlerCallRef?,
    event: EventRef?,
    userData: UnsafeMutableRawPointer?
) -> OSStatus {
    guard let event, let userData else {
        return OSStatus(eventNotHandledErr)
    }

    var hotKeyID = EventHotKeyID()
    let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
    )
    guard status == noErr else {
        return OSStatus(eventNotHandledErr)
    }

    let context = Unmanaged<HotKeyCallbackContext>.fromOpaque(userData).takeUnretainedValue()
    if context.monitor?.dispatchHotKey(signature: hotKeyID.signature, id: hotKeyID.id) == true {
        return noErr
    }
    return OSStatus(eventNotHandledErr)
}

/// Registers system-wide Carbon global hotkeys:
/// - `Option + Space` (`id = 1`): Toggle floating `LauncherPanel`
/// - `Command + Shift + .` (`id = 2`): Emergency stop all AI actions & flush voice audio
public final class GlobalHotKeyMonitor: @unchecked Sendable {
    public static let hotKeySignature: OSType = 0x534B_5950 // "SKYP"
    public static let toggleLauncherHotKeyID: UInt32 = 1
    public static let emergencyStopHotKeyID: UInt32 = 2

    private let lock = NSLock()
    private var eventHandlerRef: EventHandlerRef?
    private var toggleHotKeyRef: EventHotKeyRef?
    private var emergencyStopHotKeyRef: EventHotKeyRef?
    private var retainedContextPtr: UnsafeMutableRawPointer?

    private var onToggleLauncher: (@Sendable () -> Void)?
    private var onEmergencyStop: (@Sendable () -> Void)?

    public var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return eventHandlerRef != nil
    }

    public init() {}

    deinit {
        stop()
    }

    @discardableResult
    public func start(
        onToggleLauncher: @escaping @Sendable () -> Void,
        onEmergencyStop: @escaping @Sendable () -> Void
    ) -> Bool {
        lock.lock()
        stopLocked()
        self.onToggleLauncher = onToggleLauncher
        self.onEmergencyStop = onEmergencyStop

        let context = HotKeyCallbackContext(monitor: self)
        let retained = Unmanaged.passRetained(context)
        let rawPtr = retained.toOpaque()

        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )

        var installedHandler: EventHandlerRef?
        let handlerStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            globalHotKeyCarbonCallback,
            1,
            &eventSpec,
            rawPtr,
            &installedHandler
        )

        guard handlerStatus == noErr, let installedHandler else {
            retained.release()
            lock.unlock()
            return false
        }

        self.eventHandlerRef = installedHandler
        self.retainedContextPtr = rawPtr

        let toggleID = EventHotKeyID(
            signature: Self.hotKeySignature,
            id: Self.toggleLauncherHotKeyID
        )
        var toggleRef: EventHotKeyRef?
        let toggleStatus = RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey),
            toggleID,
            GetApplicationEventTarget(),
            0,
            &toggleRef
        )
        if toggleStatus == noErr {
            self.toggleHotKeyRef = toggleRef
        }

        let stopID = EventHotKeyID(
            signature: Self.hotKeySignature,
            id: Self.emergencyStopHotKeyID
        )
        var stopRef: EventHotKeyRef?
        let stopStatus = RegisterEventHotKey(
            UInt32(kVK_ANSI_Period),
            UInt32(cmdKey | shiftKey),
            stopID,
            GetApplicationEventTarget(),
            0,
            &stopRef
        )
        if stopStatus == noErr {
            self.emergencyStopHotKeyRef = stopRef
        }

        let registeredAny = (toggleStatus == noErr || stopStatus == noErr)
        if !registeredAny {
            stopLocked()
        }
        lock.unlock()
        return registeredAny
    }

    public func stop() {
        lock.lock()
        stopLocked()
        lock.unlock()
    }

    /// Testable hotkey router invoked by Carbon `kEventHotKeyPressed` when `signature == "SKYP"`.
    @discardableResult
    public func dispatchHotKey(signature: OSType, id: UInt32) -> Bool {
        guard signature == Self.hotKeySignature else {
            return false
        }

        let callback: (@Sendable () -> Void)? = {
            lock.lock()
            defer { lock.unlock() }
            switch id {
            case Self.toggleLauncherHotKeyID:
                return onToggleLauncher
            case Self.emergencyStopHotKeyID:
                return onEmergencyStop
            default:
                return nil
            }
        }()

        guard let callback else {
            return false
        }
        callback()
        return true
    }

    private func stopLocked() {
        if let toggleRef = toggleHotKeyRef {
            UnregisterEventHotKey(toggleRef)
            toggleHotKeyRef = nil
        }
        if let stopRef = emergencyStopHotKeyRef {
            UnregisterEventHotKey(stopRef)
            emergencyStopHotKeyRef = nil
        }
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
            eventHandlerRef = nil
        }
        if let rawPtr = retainedContextPtr {
            retainedContextPtr = nil
            Unmanaged<HotKeyCallbackContext>.fromOpaque(rawPtr).release()
        }
        onToggleLauncher = nil
        onEmergencyStop = nil
    }
}
