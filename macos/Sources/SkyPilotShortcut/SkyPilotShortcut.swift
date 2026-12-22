import Carbon
import Foundation
import Security

@objc package protocol SkyPilotShortcutAgent {
    func attach(reply: @escaping @Sendable (Bool, Int) -> Void)
}

@objc package protocol SkyPilotShortcutClient {
    func toggleLauncher()
}

package enum SkyPilotShortcut {
    package static let serviceName = "dev.skypilot.helper"
    package static let plist = "SkyPilotHelper.plist"
    package static let helperPath = "Contents/SharedSupport/SkyPilotHelper.app"

    // The bundled peer's designated requirement pins a signed identity, or its exact CDHash for ad hoc.
    package static func requirement(for url: URL, identifier: String) -> String? {
        var code: SecStaticCode?
        var requirement: SecRequirement?
        var source: CFString?
        guard Bundle(url: url)?.bundleIdentifier == identifier,
              SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code,
              SecCodeCopyDesignatedRequirement(code, [], &requirement) == errSecSuccess, let requirement,
              SecRequirementCopyString(requirement, [], &source) == errSecSuccess
        else { return nil }
        return source as String?
    }
}

package struct ShortcutRelay {
    package enum Action { case launch, wait, toggle }
    private var pending = 0
    private var launchedPID: pid_t?

    package init() {}

    package mutating func opened(pid: pid_t?) {
        if pending == 0 { return }
        launchedPID = pid
        if pid == nil { pending = 0 }
    }

    package mutating func press(connected: Bool, isRunning: (pid_t) -> Bool = { _ in true }) -> Action {
        if connected { return .toggle }
        if let launchedPID, !isRunning(launchedPID) {
            self.launchedPID = nil
            pending = 0
        }
        pending += 1
        return pending == 1 ? .launch : .wait
    }

    package mutating func attach() -> Int {
        launchedPID = nil
        defer { pending = 0 }
        return pending
    }
}

@MainActor
package final class CarbonHotKey {
    package static let signature: OSType = 0x534B_5950 // "SKYP"
    package static let toggleID: UInt32 = 1
    package static let stopID: UInt32 = 2
    private let id: UInt32
    private let action: @MainActor () -> Void
    private var handler: EventHandlerRef?
    private var key: EventHotKeyRef?

    private init(id: UInt32, action: @escaping @MainActor () -> Void) {
        self.id = id
        self.action = action
    }

    package static func register(
        id: UInt32, action: @escaping @MainActor () -> Void
    ) -> (@MainActor () -> Void)? {
        let owner = CarbonHotKey(id: id, action: action)
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var hotKeyID = EventHotKeyID()
            let status = GetEventParameter(
                event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                nil, MemoryLayout<EventHotKeyID>.size, nil, &hotKeyID
            )
            let owner = Unmanaged<CarbonHotKey>.fromOpaque(context).takeUnretainedValue()
            guard status == noErr, hotKeyID.signature == CarbonHotKey.signature,
                  hotKeyID.id == owner.id else { return OSStatus(eventNotHandledErr) }
            MainActor.assumeIsolated { owner.action() }
            return noErr
        }, 1, &spec, Unmanaged.passUnretained(owner).toOpaque(), &owner.handler)
        guard status == noErr else { return nil }

        let toggle = id == toggleID
        let result = RegisterEventHotKey(
            UInt32(toggle ? kVK_Space : kVK_ANSI_Period),
            UInt32(toggle ? optionKey : cmdKey | shiftKey),
            EventHotKeyID(signature: signature, id: id), GetApplicationEventTarget(),
            toggle ? OptionBits(kEventHotKeyExclusive) : 0, &owner.key
        )
        guard result == noErr else {
            RemoveEventHandler(owner.handler)
            return nil
        }
        return {
            UnregisterEventHotKey(owner.key)
            RemoveEventHandler(owner.handler)
        }
    }
}
