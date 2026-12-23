import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// A nil PID is an identified foreground window. An unresolved point must never
/// fall back to typing in whichever app happens to own the keyboard.
public struct WindowTargetResolver: Sendable {
    public struct ClickStack: Sendable {
        let topPID: pid_t?
        let targetPID: pid_t?
        var topWindowID: CGWindowID? = nil

        func matches(pid: pid_t, windowID: CGWindowID?) -> Bool {
            topPID == pid && targetPID == pid && (windowID == nil || topWindowID == windowID)
        }
    }

    let clickStack: (@Sendable (CGPoint) -> ClickStack)?
    let activateAndRaise: @MainActor @Sendable (pid_t) -> Void
    let backgroundClickPID: @MainActor @Sendable (CGPoint, ClickStack?) throws -> pid_t?
    let backgroundPID: @MainActor @Sendable (CGPoint) throws -> pid_t?
    let focusForTyping: @Sendable (pid_t, CGPoint, Bool) throws -> Void
    let foregroundPID: @MainActor @Sendable () -> pid_t?
    let frontmostApplication: @MainActor @Sendable () -> (pid: pid_t, bundleID: String?)?
    let focusedField: @MainActor @Sendable (pid_t) -> AXUIElement?
    let fieldAtPoint: @MainActor @Sendable (pid_t, CGPoint) -> AXUIElement?
    var pressCatalystField: @MainActor @Sendable (AXUIElement, AXUIElement) -> Bool = { field, container in
        guard SafetyGuard.copyAXStringAttribute(kAXSubroleAttribute as CFString, from: container) == "iOSContentGroup",
              let role = SafetyGuard.copyAXStringAttribute(kAXRoleAttribute as CFString, from: field),
              role == kAXTextFieldRole || role == kAXTextAreaRole else { return false }
        var child = field
        for _ in 0..<16 {
            guard let parent = SafetyGuard.copyAXElementAttribute(kAXParentAttribute as CFString, from: child) else { break }
            if CFEqual(parent, container) {
                return AXUIElementPerformAction(field, kAXPressAction as CFString) == .success
            }
            child = parent
        }
        return false
    }

    public init(
        backgroundPID: (@MainActor @Sendable (CGPoint) throws -> pid_t?)? = nil,
        focusForTyping: @escaping @Sendable (pid_t, CGPoint, Bool) throws -> Void = WindowTargetResolver.focus,
        foregroundPID: @escaping @MainActor @Sendable () -> pid_t? = {
            NSWorkspace.shared.frontmostApplication?.processIdentifier
        },
        frontmostApplication: @escaping @MainActor @Sendable () -> (pid: pid_t, bundleID: String?)? = {
            NSWorkspace.shared.frontmostApplication.map { ($0.processIdentifier, $0.bundleIdentifier) }
        },
        focusedField: @escaping @MainActor @Sendable (pid_t) -> AXUIElement? = WindowTargetResolver.currentField,
        fieldAtPoint: @escaping @MainActor @Sendable (pid_t, CGPoint) -> AXUIElement? = WindowTargetResolver.editableField,
        clickStack: (@Sendable (CGPoint) -> ClickStack)? = nil,
        activateAndRaise: @escaping @MainActor @Sendable (pid_t) -> Void = { _ = WindowTargetResolver.raiseApplication(pid: $0) }
    ) {
        self.clickStack = clickStack
        self.activateAndRaise = activateAndRaise
        self.backgroundPID = backgroundPID ?? WindowTargetResolver.resolve
        self.backgroundClickPID = { point, stack in
            if let backgroundPID { return try backgroundPID(point) }
            // SafetyGuard also inspects windows behind untitled system menus. They are not click targets.
            guard let pid = stack?.targetPID, stack?.topPID == pid else { return nil }
            return Self.backgroundTarget(pid: pid, frontmostPID: foregroundPID())
        }
        self.focusForTyping = focusForTyping
        self.foregroundPID = foregroundPID
        self.frontmostApplication = frontmostApplication
        self.focusedField = focusedField
        self.fieldAtPoint = fieldAtPoint
    }

    package static func isTopmost(pid: pid_t, at point: CGPoint, windowID: CGWindowID?) -> Bool {
        clickStack(at: point).matches(pid: pid, windowID: windowID)
    }

    static func clickStack(at point: CGPoint) -> ClickStack {
        let windows = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]]
        return clickStack(windows ?? [], at: point, selfPID: getpid())
    }

    static func clickStack(_ windows: [[String: Any]], at point: CGPoint, selfPID: pid_t) -> ClickStack {
        var topPID: pid_t?
        var topWindowID: CGWindowID?
        for info in windows {
            guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid > 0, pid != selfPID, (info[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let raw = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw), bounds.contains(point) else { continue }
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.int32Value ?? 0
            if topPID == nil {
                topPID = pid
                topWindowID = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value
                // A menu or Dock click has no application-window target behind it.
                if [CGWindowLevelKey.dockWindow, .mainMenuWindow, .statusWindow, .popUpMenuWindow]
                    .contains(where: { CGWindowLevelForKey($0) == layer }) { break }
            }
            if layer == 0 { return ClickStack(topPID: topPID, targetPID: pid, topWindowID: topWindowID) }
        }
        return ClickStack(topPID: topPID, targetPID: nil, topWindowID: topWindowID)
    }

    @MainActor
    package static func raiseOpenedApplication(appName: String?, urlScheme: String?) -> Bool {
        let workspace = NSWorkspace.shared
        let target: NSRunningApplication?
        if let appName {
            let name = appName.lowercased()
            target = workspace.runningApplications.first { app in
                let bundleName = app.bundleURL?.lastPathComponent.lowercased()
                return app.localizedName?.lowercased() == name || bundleName == name || bundleName == name + ".app"
            }
        } else if let urlScheme, let url = URL(string: "\(urlScheme)://example.invalid"),
                  let handler = workspace.urlForApplication(toOpen: url) {
            target = workspace.runningApplications.first { $0.bundleURL == handler }
        } else {
            return false
        }
        guard let target, target.isFinishedLaunching else { return false }
        return raiseApplication(pid: target.processIdentifier)
    }

    @MainActor
    public static func raiseApplication(pid: pid_t) -> Bool {
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { return false }
        app.activate()
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(element, 0.05)
        guard let window = SafetyGuard.copyAXElementAttribute(kAXFocusedWindowAttribute as CFString, from: element)
            ?? SafetyGuard.copyAXElementAttribute(kAXMainWindowAttribute as CFString, from: element) else { return false }
        AXUIElementSetMessagingTimeout(window, 0.05)
        return AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
    }

    public static func currentField(pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.2)
        guard let field = SafetyGuard.copyAXElementAttribute(kAXFocusedUIElementAttribute as CFString, from: app),
              SafetyGuard.copyAXStringAttribute(kAXSubroleAttribute as CFString, from: field) != kAXSecureTextFieldSubrole
        else { return nil }
        return field
    }

    @MainActor
    public static func resolve(at point: CGPoint) throws -> pid_t? {
        let context = SafetyGuard.captureLiveContext(targetPoint: point)
        guard let pid = context.targetPointPID else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        return backgroundTarget(pid: pid, frontmostPID: context.frontmostPID)
    }

    @MainActor
    private static func backgroundTarget(pid: pid_t, frontmostPID: pid_t?) -> pid_t? {
        let selfPID = ProcessInfo.processInfo.processIdentifier
        if NSApp?.keyWindow == nil,
           frontmostPID == selfPID,
           isTopmostNonSelfApplicationWindow(pid: pid, selfPID: selfPID) {
            return nil
        }
        // The nonactivating launcher can own keyboard focus without changing frontmostApplication.
        return pid == frontmostPID && NSApp?.keyWindow == nil ? nil : pid
    }

    private static func isTopmostNonSelfApplicationWindow(pid: pid_t, selfPID: pid_t) -> Bool {
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return false
        }
        return isTopmostNonSelfWindowOwner(windowList, pid: pid, selfPID: selfPID)
    }

    internal static func isTopmostNonSelfWindowOwner(
        _ windowList: [[String: Any]],
        pid: pid_t,
        selfPID: pid_t
    ) -> Bool {
        for info in windowList {
            guard let ownerNum = info[kCGWindowOwnerPID as String] as? NSNumber else { continue }
            let ownerPID = pid_t(ownerNum.int32Value)
            if ownerPID <= 0 || ownerPID == selfPID { continue }
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer != 0 { continue }
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0.01 { continue }
            guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict),
                  bounds.width >= 16, bounds.height >= 16
            else { continue }
            return ownerPID == pid
        }
        return false
    }

    public static func isSecureField(pid: pid_t, point: CGPoint) -> Bool {
        if case .secure = textField(pid: pid, point: point) { return true }
        return false
    }

    private enum TextField {
        case editable(AXUIElement)
        case secure
        case unavailable
    }

    private static func textField(pid: pid_t, point: CGPoint) -> TextField {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.2)
        AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        var hit: AXUIElement?
        AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit)
        // WebKit and Chromium often return the text child of an editable control.
        for _ in 0..<16 {
            guard let element = hit else { break }
            var owner: pid_t = 0
            guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { break }
            AXUIElementSetMessagingTimeout(element, 0.2)
            let role = SafetyGuard.copyAXStringAttribute(kAXRoleAttribute as CFString, from: element)
            let subrole = SafetyGuard.copyAXStringAttribute(kAXSubroleAttribute as CFString, from: element)
            if subrole == kAXSecureTextFieldSubrole { return .secure }
            var editable: CFTypeRef?
            AXUIElementCopyAttributeValue(element, "AXEditable" as CFString, &editable)
            if role == kAXTextFieldRole || role == kAXTextAreaRole || role == kAXComboBoxRole
                || (editable as? Bool) == true {
                return .editable(element)
            }
            hit = SafetyGuard.copyAXElementAttribute(kAXParentAttribute as CFString, from: element)
        }
        return .unavailable
    }

    public static func editableField(pid: pid_t, point: CGPoint) -> AXUIElement? {
        guard case let .editable(element) = textField(pid: pid, point: point) else { return nil }
        return element
    }

    public static func focus(pid: pid_t, point: CGPoint, clearFirst: Bool) throws {
        guard let element = editableField(pid: pid, point: point),
              AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
        else {
            throw DesktopActionExecutorError.backgroundFocusUnavailable
        }
        if clearFirst {
            try Task.checkCancellation()
            var writable = DarwinBoolean(false)
            let value = kAXValueAttribute as CFString
            guard AXUIElementIsAttributeSettable(element, value, &writable) == .success,
                  writable.boolValue,
                  AXUIElementSetAttributeValue(element, value, "" as CFString) == .success
            else {
                throw DesktopActionExecutorError.backgroundClearUnavailable
            }
        }
    }
}
