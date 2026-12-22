import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import SkyPilotProtocol

public struct WindowContextSnapshot: Sendable, Equatable {
    public let bundleID: String?
    public let windowTitle: String?
    public let secureInputActive: Bool
    public let targetPointBundleID: String?
    public let targetPointWindowTitle: String?
    public let frontmostPID: pid_t?
    public let targetPointPID: pid_t?

    public init(
        bundleID: String?,
        windowTitle: String?,
        secureInputActive: Bool,
        targetPointBundleID: String? = nil,
        targetPointWindowTitle: String? = nil,
        frontmostPID: pid_t? = nil,
        targetPointPID: pid_t? = nil
    ) {
        self.bundleID = bundleID
        self.windowTitle = windowTitle
        self.secureInputActive = secureInputActive
        self.targetPointBundleID = targetPointBundleID
        self.targetPointWindowTitle = targetPointWindowTitle
        self.frontmostPID = frontmostPID
        self.targetPointPID = targetPointPID
    }
}

public enum SafetyDecision: Sendable, Equatable {
    case allow
    case block(reason: String)
    case requireConfirm(reason: String)
}

public enum SafetyGuard {
    package static let browserBundleIDs: Set<String> = [
        "com.apple.safari", "com.google.chrome", "company.thebrowser.browser",
        "com.microsoft.edgemac", "com.brave.browser", "org.mozilla.firefox"
    ]

    static func matchesBrowser(_ required: String, frontmost: String?) -> Bool {
        frontmost == required && browserBundleIDs.contains(required.lowercased())
    }

    public static let blockedBundleIDs: Set<String> = [
        "com.1password.1password",
        "com.1password.safari",
        "com.bitwarden.desktop",
        "com.apple.keychainaccess",
        "com.apple.Passwords",
        "com.apple.SecurityAgent",
        "com.apple.LocalAuthenticationRemoteService",
        "com.lastpass.LastPass",
        "com.dashlane.dashlanephonefinal",
        "com.nordsec.nordpass",
        "me.proton.pass.electron",
        "me.proton.pass.catalyst"
    ]

    public static let terminalBundleIDs: Set<String> = [
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "dev.warp.Warp-Stable",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "com.github.wez.wezterm"
    ]

    public static let privateBrowsingTitleMarkers: [String] = [
        "Private Browsing",
        "Incognito",
        "InPrivate",
        "隱私瀏覽模式",
        "隐私浏览",
        "无痕",
        "シークレット モード",
        "シークレットモード",
        "プライベートブラウジング",
        "시크릿 모드",
        "Navigation privée",
        "Navegación privada",
        "Navigazione anonima",
        "Privates Surfen",
        "Инкогнито"
    ]

    private static let normalizedBlockedBundleIDs: Set<String> = Set(
        blockedBundleIDs.map { $0.lowercased() }
    )

    private static let normalizedTerminalBundleIDs: Set<String> = Set(
        terminalBundleIDs.map { $0.lowercased() }
    )

    private static let multilineConfirmBundleIDs: Set<String> = [
        "com.apple.scripteditor2", "com.apple.scripteditor", "com.apple.ichat", "com.apple.messages",
        "com.tinyspeck.slackmacgap", "com.hnc.discord", "com.tencent.xinwechat", "com.tencent.weworkmac",
        "com.tencent.qq", "com.bytedance.lark", "com.larksuite.lark", "com.alibaba.dingtalkmac",
        "com.microsoft.teams", "com.microsoft.teams2", "ru.keepcoder.telegram", "org.telegram.desktop",
        "net.whatsapp.whatsapp", "org.whispersystems.signal-desktop"
    ]

    // Keep the normalized command and path boundaries in sync with gateway/src/cua-runner.ts.
    private static let deniedShellPattern =
        #"(?:^|[ /;&|`()<>])(?:(?:sudo|mkfs(?:\.[\w-]+)?|diskutil erase\w*|csrutil disable)(?=$|[ ;&|`()<>])"#
        + #"|dd if=|rm (?:--no-preserve-root )?(?:-rf|-fr|-r -f|-f -r) (?:[^ ;&|`()<>]+ )*"#
        + #"(?:/+\*?|(?:~|\$home|\$\{home\}|/+(?:users|home))(?:/[^ ;&|`()<>]*)?)(?=$|[ ;&|`()<>])"#
        + #"|(?:curl|wget) [^;|]*\| *(?:/[-\w./]+/)?(?:ba|z)?sh(?=$|[ ;&|`()<>]))"#
        + #"|: *\( *\) *\{ *: *\| *: *& *;? *\} *;? *:"#

    private static let axMessagingTimeoutSeconds: Float = 0.2
    private static let axParentWalkDepthLimit = 16

    /// Returns all mapped screen points targeted by an interactive `DesktopAction` (including
    /// `[from] + waypoints + [to]` for `.drag` and `[point]` when non-nil for `.type`).
    public static func targetScreenPoints(
        for action: DesktopAction,
        in display: DisplayGeometry
    ) -> [CGPoint] {
        switch action {
        case let .move(point, _),
             let .click(point, _, _),
             let .hold(point, _, _),
             let .doubleClick(point),
             let .rightClick(point),
             let .scroll(point, _, _),
             let .confirm(_, point, _, _):
            return [CoordinateMapper.toScreenPoint(point, in: display)]

        case let .type(_, point, _, _):
            if let point {
                return [CoordinateMapper.toScreenPoint(point, in: display)]
            }
            return []

        case let .drag(from, to, waypoints):
            var points: [CGPoint] = []
            points.reserveCapacity((waypoints?.count ?? 0) + 2)
            points.append(CoordinateMapper.toScreenPoint(from, in: display))
            if let waypoints {
                points.append(
                    contentsOf: waypoints.map { CoordinateMapper.toScreenPoint($0, in: display) }
                )
            }
            points.append(CoordinateMapper.toScreenPoint(to, in: display))
            return points

        case .hotkey, .authorizeOpen, .release, .angle, .wait, .inspect, .ink, .shape, .platter, .label, .canvas, .canvasList, .clearAnnotations:
            return []
        }
    }

    /// Evaluates `action` across both the frontmost context (`nil`) and every screen point in
    /// `targetScreenPoints(for:in:)`, prioritizing `.block` over `.requireConfirm` over `.allow`.
    @MainActor
    public static func evaluateLive(
        action: DesktopAction,
        in display: DisplayGeometry,
        contextProvider: @MainActor (CGPoint?) -> WindowContextSnapshot = SafetyGuard.captureLiveContext,
        secureFieldAtPoint: (pid_t, CGPoint) -> Bool = WindowTargetResolver.isSecureField
    ) -> SafetyDecision {
        var pendingConfirm: SafetyDecision?

        let front = contextProvider(nil)
        let frontDecision = evaluate(action: action, context: front)
        if case .type = action, isTerminalContext(front) {
            pendingConfirm = .requireConfirm(reason: "Execute command in terminal")
        }
        switch frontDecision {
        case .block:
            return frontDecision
        case .requireConfirm:
            pendingConfirm = frontDecision
        case .allow:
            break
        }

        for point in targetScreenPoints(for: action, in: display) {
            let context = contextProvider(point)
            if case .type = action, isTerminalContext(context) {
                pendingConfirm = .requireConfirm(reason: "Execute command in terminal")
            }
            if action.kind == .hold || action.kind == .type,
               let pid = context.targetPointPID, secureFieldAtPoint(pid, point) {
                return .block(reason: "Secure text field at target point")
            }
            let pointDecision = evaluate(action: action, context: context)
            switch pointDecision {
            case .block:
                return pointDecision
            case .requireConfirm:
                if pendingConfirm == nil {
                    pendingConfirm = pointDecision
                }
            case .allow:
                break
            }
        }

        return pendingConfirm ?? .allow
    }

    /// Captures live security state from `Carbon.IsSecureEventInputEnabled()`, the frontmost app,
    /// and (when `targetPoint` is supplied) the topmost visible non-SkyPilot window containing
    /// `targetPoint` so clicking an unfocused background 1Password or Incognito window is caught.
    @MainActor
    public static func captureLiveContext(targetPoint: CGPoint? = nil) -> WindowContextSnapshot {
        let secureActive = IsSecureEventInputEnabled()
        let frontApp = NSWorkspace.shared.frontmostApplication
        let frontPID = frontApp?.processIdentifier
        let frontBundleID = frontApp?.bundleIdentifier
        let selfPID = ProcessInfo.processInfo.processIdentifier
        let axTrusted = AXIsProcessTrusted()

        let windowList = (CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]]) ?? []

        return resolveContextFromWindowList(
            windowList,
            frontPID: frontPID,
            frontBundleID: frontBundleID,
            selfPID: selfPID,
            secureInputActive: secureActive,
            targetPoint: targetPoint,
            bundleIDResolver: { pid in
                NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
            },
            axFocusedTitleResolver: { pid in
                axTrusted ? copyAXFocusedWindowTitle(pid: pid) : nil
            },
            axPointTitleResolver: { point, expectedPID in
                axTrusted ? copyAXWindowTitleAtPoint(point, expectedPID: expectedPID) : nil
            }
        )
    }

    internal static func resolveContextFromWindowList(
        _ windowList: [[String: Any]],
        frontPID: pid_t?,
        frontBundleID: String?,
        selfPID: pid_t,
        secureInputActive: Bool,
        targetPoint: CGPoint?,
        bundleIDResolver: (pid_t) -> String?,
        axFocusedTitleResolver: (pid_t) -> String?,
        axPointTitleResolver: (CGPoint, pid_t?) -> String?
    ) -> WindowContextSnapshot {
        var frontWindowTitle: String?
        if let frontPID {
            var layer0FrontTitle: String?
            var fallbackFrontTitle: String?

            for info in windowList {
                guard let ownerPID = extractPID(from: info), ownerPID == frontPID else {
                    continue
                }
                guard let name = info[kCGWindowName as String] as? String, !name.isEmpty else {
                    continue
                }
                if extractLayer(from: info) == 0 {
                    layer0FrontTitle = name
                    break
                } else if fallbackFrontTitle == nil {
                    fallbackFrontTitle = name
                }
            }

            if let layer0FrontTitle {
                frontWindowTitle = layer0FrontTitle
            } else if let axTitle = axFocusedTitleResolver(frontPID), !axTitle.isEmpty {
                frontWindowTitle = axTitle
            } else {
                frontWindowTitle = fallbackFrontTitle
            }
        }

        var targetBundleID: String?
        var targetWindowTitle: String?
        var hitPID: pid_t?

        if let targetPoint, targetPoint.x.isFinite, targetPoint.y.isFinite {
            var fallbackNonLayer0TargetTitle: String?

            for info in windowList {
                guard let ownerPID = extractPID(from: info), ownerPID != selfPID else {
                    continue
                }
                if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue,
                   alpha <= 0.01
                {
                    continue
                }
                guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                      let bounds = CGRect(dictionaryRepresentation: boundsDict),
                      bounds.width > 0.0,
                      bounds.height > 0.0,
                      bounds.contains(targetPoint)
                else {
                    continue
                }

                let layer = extractLayer(from: info)
                let rawTitle = (info[kCGWindowName as String] as? String) ?? ""

                if hitPID == nil {
                    let candidateBundleID = bundleIDResolver(ownerPID)
                    let isBlockedOwner = candidateBundleID.map {
                        normalizedBlockedBundleIDs.contains($0.lowercased())
                    } ?? false

                    // Skip untitled non-layer-0 system overlays (Dock, WindowManager, status strips)
                    // unless owned by a blocked sensitive bundle ID (e.g. SecurityAgent / LocalAuth).
                    if layer != 0 && rawTitle.isEmpty && !isBlockedOwner {
                        continue
                    }

                    hitPID = ownerPID
                    targetBundleID = candidateBundleID
                    if !rawTitle.isEmpty {
                        if layer == 0 {
                            targetWindowTitle = rawTitle
                            break
                        } else {
                            fallbackNonLayer0TargetTitle = rawTitle
                        }
                    }
                } else if ownerPID == hitPID {
                    if !rawTitle.isEmpty {
                        if layer == 0 {
                            targetWindowTitle = rawTitle
                            break
                        } else if fallbackNonLayer0TargetTitle == nil {
                            fallbackNonLayer0TargetTitle = rawTitle
                        }
                    }
                }
            }

            if targetWindowTitle == nil {
                if let pointAXTitle = axPointTitleResolver(targetPoint, hitPID),
                   !pointAXTitle.isEmpty
                {
                    targetWindowTitle = pointAXTitle
                } else if let fallbackNonLayer0TargetTitle {
                    targetWindowTitle = fallbackNonLayer0TargetTitle
                } else if let hitPID {
                    targetWindowTitle = axFocusedTitleResolver(hitPID)
                }
            }
        }

        return WindowContextSnapshot(
            bundleID: frontBundleID,
            windowTitle: frontWindowTitle,
            secureInputActive: secureInputActive,
            targetPointBundleID: targetBundleID,
            targetPointWindowTitle: targetWindowTitle,
            frontmostPID: frontPID,
            targetPointPID: hitPID
        )
    }

    /// Evaluates a `DesktopAction` against a captured `WindowContextSnapshot`.
    public static func evaluate(
        action: DesktopAction,
        context: WindowContextSnapshot
    ) -> SafetyDecision {
        // Passive visual co-pilot / inspection / synchronization actions remain allowed.
        switch action {
        case .clearAnnotations, .inspect, .ink, .shape, .platter, .label, .canvas, .canvasList, .angle, .release, .wait, .confirm:
            return .allow
        case .move, .click, .doubleClick, .rightClick, .drag, .scroll, .type, .hotkey, .authorizeOpen, .hold:
            break
        }

        // 1. macOS Secure Event Input blocks synthetic keyboard injection.
        if context.secureInputActive {
            switch action {
            case .type, .hotkey, .authorizeOpen, .hold:
                return .block(reason: "macOS Secure Input is active")
            default:
                break
            }
        }

        // 2. Password managers & system authentication agents (frontmost OR target-point window).
        if let blockedID = matchingBlockedBundleID(in: context) {
            return .block(reason: "Blocked sensitive application: \(blockedID)")
        }

        // 3. Localized Private / Incognito browser windows (frontmost OR target-point window).
        if let matchedMarker = matchingPrivateWindowMarker(in: context) {
            return .block(reason: "Private/Incognito window is blocked (\(matchedMarker))")
        }

        if case let .hotkey(_, required?) = action, !matchesBrowser(required, frontmost: context.bundleID) {
            return .block(reason: "The requested browser is not in the foreground.")
        }

        if case let .type(text, _, _, _) = action {
            if normalizeForDeny(text).range(of: deniedShellPattern, options: .regularExpression) != nil {
                return .block(reason: "Dangerous shell command")
            }
            if containsReturn(text), [context.bundleID, context.targetPointBundleID].contains(where: {
                guard let id = $0 else { return false }
                return multilineConfirmBundleIDs.contains(id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
            }) {
                return .requireConfirm(reason: "Type multiple lines in a script or chat app")
            }
        }

        // 4. Submitting commands in Terminal emulators requires interactive confirmation.
        if isTerminalContext(context), isCommandSubmission(action) {
            return .requireConfirm(reason: "Execute command in terminal")
        }

        // 5. Destructive global hotkeys (Cmd+Q, Cmd+Backspace/Delete) require confirmation.
        if KeyCodeMapper.hasInvalidSymbolicHotkey(action) {
            return .block(reason: DesktopActionExecutorError.invalidSymbolicHotkey.description)
        }
        switch action {
        case let .hotkey(keys, _), let .hold(_, _, keys):
            if let destructiveReason = classifyDestructiveHotkey(keys) {
                return .requireConfirm(reason: destructiveReason)
            }
        default:
            break
        }

        return .allow
    }

    // MARK: - Private Classification Helpers

    private static func normalizeForDeny(_ text: String) -> String {
        text.lowercased()
            .replacingOccurrences(of: #"\\(?:\r\n?|\n)?|['"]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\$(?:\{ifs\}|ifs)"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func containsReturn(_ text: String) -> Bool {
        // CRLF is a single Swift Character, so check individual scalars.
        text.unicodeScalars.contains { $0 == "\n" || $0 == "\r" }
    }

    private static func matchingBlockedBundleID(in context: WindowContextSnapshot) -> String? {
        for candidate in [context.bundleID, context.targetPointBundleID] {
            guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else {
                continue
            }
            if normalizedBlockedBundleIDs.contains(raw.lowercased()) {
                return raw
            }
        }
        return nil
    }

    private static func matchingPrivateWindowMarker(in context: WindowContextSnapshot) -> String? {
        for candidateTitle in [context.windowTitle, context.targetPointWindowTitle] {
            guard let title = candidateTitle, !title.isEmpty else {
                continue
            }
            for marker in privateBrowsingTitleMarkers {
                if title.range(of: marker, options: [.caseInsensitive]) != nil {
                    return marker
                }
            }
        }
        return nil
    }

    private static func isTerminalContext(_ context: WindowContextSnapshot) -> Bool {
        for candidate in [context.bundleID, context.targetPointBundleID] {
            guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else {
                continue
            }
            if normalizedTerminalBundleIDs.contains(raw.lowercased()) {
                return true
            }
        }
        return false
    }

    private static func isCommandSubmission(_ action: DesktopAction) -> Bool {
        switch action {
        case let .type(text, _, pressEnter, _):
            return pressEnter || containsReturn(text)

        case let .hotkey(keys, _), let .hold(_, _, keys):
            let tokens = normalizeHotkeyTokens(keys)
            return tokens.contains { token in
                token == "return" || token == "enter" || token == "kp_enter" || token == "numpadenter"
            }

        default:
            return false
        }
    }

    private static func classifyDestructiveHotkey(_ keys: [String]) -> String? {
        let tokens = normalizeHotkeyTokens(keys)
        let commandAliases: Set<String> = [
            "cmd", "command", "meta", "super", "⌘", "leftmeta", "rightmeta", "leftcommand", "rightcommand", "lcmd", "rcmd"
        ]
        let hasCommand = tokens.contains { commandAliases.contains($0) }
        guard hasCommand else {
            return nil
        }

        if tokens.contains("q") {
            return "Destructive hotkey: Cmd+Q"
        }

        let deleteAliases: Set<String> = [
            "backspace", "delete", "forwarddelete", "del", "⌫", "⌦"
        ]
        if tokens.contains(where: { deleteAliases.contains($0) }) {
            return "Destructive hotkey: Cmd+Delete"
        }

        return nil
    }

    private static func normalizeHotkeyTokens(_ keys: [String]) -> [String] {
        var tokens: [String] = []
        for rawKey in keys {
            let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !trimmed.isEmpty else { continue }
            if trimmed.count > 1 && trimmed.contains("+") {
                let parts = trimmed.split(separator: "+").map {
                    $0.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                tokens.append(contentsOf: parts.filter { !$0.isEmpty })
            } else {
                tokens.append(trimmed)
            }
        }
        return tokens
    }

    private static func extractPID(from windowInfo: [String: Any]) -> pid_t? {
        if let pid = windowInfo[kCGWindowOwnerPID as String] as? pid_t {
            return pid
        }
        if let number = windowInfo[kCGWindowOwnerPID as String] as? NSNumber {
            return number.int32Value
        }
        return nil
    }

    private static func extractLayer(from windowInfo: [String: Any]) -> Int {
        if let layer = windowInfo[kCGWindowLayer as String] as? Int {
            return layer
        }
        if let number = windowInfo[kCGWindowLayer as String] as? NSNumber {
            return number.intValue
        }
        return 0
    }

    private static func copyAXWindowTitleAtPoint(
        _ point: CGPoint,
        expectedPID: pid_t?
    ) -> String? {
        let systemWide = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(systemWide, axMessagingTimeoutSeconds)

        var hitElementOpt: AXUIElement?
        let hitErr = AXUIElementCopyElementAtPosition(
            systemWide,
            Float(point.x),
            Float(point.y),
            &hitElementOpt
        )
        guard hitErr == .success, let hitElement = hitElementOpt else {
            return nil
        }

        var hitPID: pid_t = 0
        AXUIElementGetPid(hitElement, &hitPID)
        if hitPID == ProcessInfo.processInfo.processIdentifier {
            return nil
        }
        if let expectedPID, hitPID != 0, hitPID != expectedPID {
            return nil
        }

        AXUIElementSetMessagingTimeout(hitElement, axMessagingTimeoutSeconds)

        // Direct kAXWindowAttribute shortcut if supported by the hit element
        if let windowElem = copyAXElementAttribute(kAXWindowAttribute as CFString, from: hitElement),
           let title = copyAXTitle(from: windowElem)
        {
            return title
        }

        // Walk kAXParentAttribute chain up to the enclosing AXWindow
        var current: AXUIElement? = hitElement
        var depth = 0
        while let element = current, depth < axParentWalkDepthLimit {
            AXUIElementSetMessagingTimeout(element, axMessagingTimeoutSeconds)
            if let role = copyAXStringAttribute(kAXRoleAttribute as CFString, from: element),
               role == (kAXWindowRole as String),
               let title = copyAXTitle(from: element)
            {
                return title
            }
            if let winElem = copyAXElementAttribute(kAXWindowAttribute as CFString, from: element),
               let title = copyAXTitle(from: winElem)
            {
                return title
            }
            current = copyAXElementAttribute(kAXParentAttribute as CFString, from: element)
            depth += 1
        }

        return nil
    }

    private static func copyAXFocusedWindowTitle(pid: pid_t) -> String? {
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, axMessagingTimeoutSeconds)
        guard let windowElement = copyAXElementAttribute(
            kAXFocusedWindowAttribute as CFString,
            from: appElement
        ) else {
            return nil
        }
        return copyAXTitle(from: windowElement)
    }

    static func copyAXElementAttribute(
        _ attribute: CFString,
        from element: AXUIElement
    ) -> AXUIElement? {
        var valueRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute, &valueRef)
        guard err == .success,
              let valueRef,
              CFGetTypeID(valueRef) == AXUIElementGetTypeID()
        else {
            return nil
        }
        let axElem = unsafeDowncast(valueRef as AnyObject, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(axElem, axMessagingTimeoutSeconds)
        return axElem
    }

    static func copyAXStringAttribute(
        _ attribute: CFString,
        from element: AXUIElement
    ) -> String? {
        var valueRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute, &valueRef)
        guard err == .success, let str = valueRef as? String, !str.isEmpty else {
            return nil
        }
        return str
    }

    private static func copyAXTitle(from windowElement: AXUIElement) -> String? {
        copyAXStringAttribute(kAXTitleAttribute as CFString, from: windowElement)
    }
}
