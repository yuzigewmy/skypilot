import AppKit
import SkyPilotShortcut

@main
@MainActor
final class SkyPilotHelperMain: NSObject, NSXPCListenerDelegate, SkyPilotShortcutAgent {
    private let listener = NSXPCListener(machServiceName: SkyPilotShortcut.serviceName)
    private let host = Bundle.main.bundleURL.deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
    private var client: NSXPCConnection?
    private var unregister: (@MainActor () -> Void)?
    private var relay = ShortcutRelay()

    static func main() {
        let helper = SkyPilotHelperMain()
        guard let requirement = SkyPilotShortcut.requirement(for: helper.host, identifier: "dev.skypilot.mac") else {
            return
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        helper.listener.setConnectionCodeSigningRequirement(requirement)
        helper.listener.delegate = helper
        helper.register()
        helper.listener.activate()
        withExtendedLifetime(helper) { application.run() }
    }

    private func register() {
        unregister = CarbonHotKey.register(id: CarbonHotKey.toggleID) { [weak self] in self?.press() }
    }

    nonisolated func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: SkyPilotShortcutAgent.self)
        connection.exportedObject = self
        connection.remoteObjectInterface = NSXPCInterface(with: SkyPilotShortcutClient.self)
        let identity = ObjectIdentifier(connection)
        connection.invalidationHandler = { [weak self] in
            Task { @MainActor in
                if self?.client.map(ObjectIdentifier.init) == identity { self?.client = nil }
            }
        }
        connection.activate()
        return true
    }

    nonisolated func attach(reply: @escaping @Sendable (Bool, Int) -> Void) {
        guard let connection = NSXPCConnection.current() else { return }
        Task { @MainActor in
            self.client = connection
            if self.unregister == nil { self.register() }
            reply(self.unregister != nil, self.relay.attach())
        }
    }

    private func press() {
        let action = relay.press(connected: client != nil) { pid in
            NSRunningApplication(processIdentifier: pid)?.bundleURL == host
        }
        switch action {
        case .toggle:
            let proxy = client?.remoteObjectProxyWithErrorHandler { [weak self, weak client] _ in
                Task { @MainActor in
                    if self?.client === client { self?.client = nil }
                    self?.press()
                }
            }
            (proxy as? SkyPilotShortcutClient)?.toggleLauncher()
        case .launch:
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = false
            configuration.createsNewApplicationInstance = false
            configuration.allowsRunningApplicationSubstitution = false
            NSWorkspace.shared.openApplication(at: host, configuration: configuration) { [weak self] app, _ in
                Task { @MainActor in self?.relay.opened(pid: app?.processIdentifier) }
            }
        case .wait:
            break
        }
    }
}
