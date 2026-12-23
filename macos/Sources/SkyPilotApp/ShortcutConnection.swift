import AppKit
import ServiceManagement
import SkyPilotShortcut

struct HelperProcessWatch {
    var pid: pid_t?

    mutating func shouldReconnect(activePID: pid_t?, connected: Bool) -> Bool {
        guard !connected, activePID != pid else { return false }
        pid = activePID
        return pid != nil
    }
}

@MainActor
final class ShortcutConnection: NSObject, SkyPilotShortcutClient {
    private static let service = SMAppService.agent(plistName: SkyPilotShortcut.plist)
    private static let toggleReleased = Notification.Name("com.agnesai.skypilot.companion.toggleReleased")
    private let hotKeys: GlobalHotKeyMonitor
    private let notifications: NotificationCenter
    private var companionCanToggle = false {
        didSet {
            if oldValue && !companionCanToggle {
                notifications.post(name: Self.toggleReleased, object: nil)
            }
        }
    }
    private var connection: NSXPCConnection?
    private var applications: NSKeyValueObservation?
    private var helper = HelperProcessWatch()
    private weak var coordinator: SessionCoordinator?

    init(hotKeys: GlobalHotKeyMonitor = GlobalHotKeyMonitor(),
         notifications: NotificationCenter = DistributedNotificationCenter.default()) {
        self.hotKeys = hotKeys
        self.notifications = notifications
    }

    static func unregister() throws {
        if service.status == .enabled { try service.unregister() }
    }

    static func shouldRegister(_ status: SMAppService.Status) -> Bool {
        status == .notRegistered || status == .notFound
    }

    func start(coordinator: SessionCoordinator, launcherShownOnStartup: Bool) {
        self.coordinator = coordinator
        hotKeys.start(
            onToggleLauncher: { [weak coordinator] in coordinator?.toggleLauncher() },
            onEmergencyStop: { [weak coordinator] in coordinator?.emergencyStop() },
            helperOwnsToggle: true
        )
        // LSUIElement launches are only visible in the KVO runningApplications list.
        applications = NSWorkspace.shared.observe(\.runningApplications) { [weak self] _, _ in
            Task { @MainActor in self?.refreshHelper() }
        }
        if coordinator.isCompanion {
            refreshHelper()
            return
        }
        if Bundle.main.bundleIdentifier == SkyPilotMain.expectedBundleID, Self.shouldRegister(Self.service.status) {
            try? Self.service.register()
        }
        connect(launcherShownOnStartup: launcherShownOnStartup)
    }

    func stop() {
        applications?.invalidate()
        applications = nil
        connection?.invalidate()
        connection = nil
        coordinator = nil
        notifications.removeObserver(self, name: Self.toggleReleased, object: nil)
        hotKeys.stop()
        companionCanToggle = false
    }

    private var runningHelperPID: pid_t? {
        NSWorkspace.shared.runningApplications.first {
            $0.bundleIdentifier == SkyPilotShortcut.serviceName && !$0.isTerminated
        }?.processIdentifier
    }

    private func refreshHelper() {
        if coordinator?.isCompanion == true {
            let peers = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }.compactMap(\.bundleIdentifier)
            updateCompanionToggle(peers)
            return
        }
        if applications != nil && helper.shouldReconnect(activePID: runningHelperPID, connected: connection != nil) {
            connect()
        }
    }

    func updateCompanionToggle(_ peers: [String]) {
        let owned = peers.contains(SkyPilotMain.expectedBundleID) || peers.contains(SkyPilotShortcut.serviceName)
        hotKeys.setHelperOwnsToggle(owned)
        companionCanToggle = !owned
    }

    func setHelperOwnsToggle(_ owned: Bool) {
        notifications.removeObserver(self, name: Self.toggleReleased, object: nil)
        if !owned {
            // Subscribe before registering because the companion may still be processing the standalone launch.
            notifications.addObserver(self, selector: #selector(retryToggle(_:)), name: Self.toggleReleased, object: nil)
        }
        hotKeys.setHelperOwnsToggle(owned)
    }

    @objc private func retryToggle(_ notification: Notification) {
        hotKeys.setHelperOwnsToggle(false)
    }

    // Sandboxed launches ignore NSWorkspace arguments. The normal startup show consumes the first press.
    static func remainingToggles(_ pending: Int, launcherShownOnStartup: Bool) -> Int {
        launcherShownOnStartup && pending > 0 ? pending - 1 : pending
    }

    private func connect(launcherShownOnStartup: Bool = false) {
        let url = Bundle.main.bundleURL.appending(path: SkyPilotShortcut.helperPath)
        guard Self.service.status == .enabled,
              let requirement = SkyPilotShortcut.requirement(for: url, identifier: SkyPilotShortcut.serviceName)
        else {
            setHelperOwnsToggle(false)
            return
        }
        helper.pid = runningHelperPID
        setHelperOwnsToggle(true)
        let peer = NSXPCConnection(machServiceName: SkyPilotShortcut.serviceName)
        let identity = ObjectIdentifier(peer)
        connection = peer
        peer.setCodeSigningRequirement(requirement)
        peer.exportedObject = self
        peer.exportedInterface = NSXPCInterface(with: SkyPilotShortcutClient.self)
        peer.remoteObjectInterface = NSXPCInterface(with: SkyPilotShortcutAgent.self)
        let lost: @Sendable () -> Void = { [weak self] in
            Task { @MainActor in
                guard let self, self.connection.map(ObjectIdentifier.init) == identity else { return }
                self.connection?.invalidate()
                self.connection = nil
                self.setHelperOwnsToggle(false)
                // A KeepAlive replacement may already have appeared before the old XPC invalidation.
                self.refreshHelper()
            }
        }
        peer.interruptionHandler = lost
        peer.invalidationHandler = lost
        peer.activate()
        let agent = peer.remoteObjectProxyWithErrorHandler { _ in lost() } as? SkyPilotShortcutAgent
        agent?.attach { [weak self] registered, pending in
            Task { @MainActor in
                guard let self, self.connection.map(ObjectIdentifier.init) == identity else { return }
                self.helper.pid = self.connection?.processIdentifier
                self.setHelperOwnsToggle(registered)
                let count = Self.remainingToggles(pending, launcherShownOnStartup: launcherShownOnStartup)
                for _ in 0..<count { self.coordinator?.toggleLauncher() }
            }
        }
    }

    nonisolated func toggleLauncher() {
        Task { @MainActor in self.coordinator?.toggleLauncher() }
    }
}
