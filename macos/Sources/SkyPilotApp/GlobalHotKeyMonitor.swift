import Carbon
import SkyPilotShortcut

/// Local fallback for Option+Space. The emergency stop is always owned by the main application.
@MainActor
public final class GlobalHotKeyMonitor {
    public static let hotKeySignature = CarbonHotKey.signature
    public static let toggleLauncherHotKeyID = CarbonHotKey.toggleID
    public static let emergencyStopHotKeyID = CarbonHotKey.stopID

    typealias Action = @MainActor () -> Void
    typealias Register = @MainActor (UInt32, @escaping Action) -> Action?
    private let register: Register
    private var unregister: [UInt32: Action] = [:]
    private var onToggleLauncher: Action?
    private var onEmergencyStop: Action?

    public var isRunning: Bool { !unregister.isEmpty }

    public init() {
        register = CarbonHotKey.register
    }

    init(register: @escaping Register) {
        self.register = register
    }

    isolated deinit {
        stop()
    }

    @discardableResult
    public func start(
        onToggleLauncher: @escaping @MainActor () -> Void,
        onEmergencyStop: @escaping @MainActor () -> Void,
        helperOwnsToggle: Bool = false
    ) -> Bool {
        stop()
        self.onToggleLauncher = onToggleLauncher
        self.onEmergencyStop = onEmergencyStop
        unregister[Self.emergencyStopHotKeyID] = register(Self.emergencyStopHotKeyID, onEmergencyStop)
        setHelperOwnsToggle(helperOwnsToggle)
        return isRunning
    }

    func setHelperOwnsToggle(_ owned: Bool) {
        let id = Self.toggleLauncherHotKeyID
        if owned {
            unregister.removeValue(forKey: id)?()
        } else if unregister[id] == nil, let onToggleLauncher {
            unregister[id] = register(id, onToggleLauncher)
        }
    }

    public func stop() {
        for cancel in unregister.values { cancel() }
        unregister.removeAll()
        onToggleLauncher = nil
        onEmergencyStop = nil
    }

    @discardableResult
    public func dispatchHotKey(signature: OSType, id: UInt32) -> Bool {
        guard signature == Self.hotKeySignature, unregister[id] != nil else { return false }
        if id == Self.toggleLauncherHotKeyID {
            onToggleLauncher?()
        } else {
            onEmergencyStop?()
        }
        return true
    }
}
