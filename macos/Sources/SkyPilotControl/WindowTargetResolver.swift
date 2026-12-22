import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// A nil PID is an identified foreground window. An unresolved point must never
/// fall back to typing in whichever app happens to own the keyboard.
public struct WindowTargetResolver: Sendable {
    let backgroundPID: @MainActor @Sendable (CGPoint) throws -> pid_t?
    let focusForTyping: @Sendable (pid_t, CGPoint, Bool) throws -> Void
    let foregroundPID: @MainActor @Sendable () -> pid_t?
    let frontmostApplication: @MainActor @Sendable () -> (pid: pid_t, bundleID: String?)?
    let focusedField: @MainActor @Sendable (pid_t) -> AXUIElement?
    let fieldAtPoint: @MainActor @Sendable (pid_t, CGPoint) -> AXUIElement?

    public init(
        backgroundPID: @escaping @MainActor @Sendable (CGPoint) throws -> pid_t? = WindowTargetResolver.resolve,
        focusForTyping: @escaping @Sendable (pid_t, CGPoint, Bool) throws -> Void = WindowTargetResolver.focus,
        foregroundPID: @escaping @MainActor @Sendable () -> pid_t? = {
            NSWorkspace.shared.frontmostApplication?.processIdentifier
        },
        frontmostApplication: @escaping @MainActor @Sendable () -> (pid: pid_t, bundleID: String?)? = {
            NSWorkspace.shared.frontmostApplication.map { ($0.processIdentifier, $0.bundleIdentifier) }
        },
        focusedField: @escaping @MainActor @Sendable (pid_t) -> AXUIElement? = WindowTargetResolver.currentField,
        fieldAtPoint: @escaping @MainActor @Sendable (pid_t, CGPoint) -> AXUIElement? = WindowTargetResolver.editableField
    ) {
        self.backgroundPID = backgroundPID
        self.focusForTyping = focusForTyping
        self.foregroundPID = foregroundPID
        self.frontmostApplication = frontmostApplication
        self.focusedField = focusedField
        self.fieldAtPoint = fieldAtPoint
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
        let selfPID = ProcessInfo.processInfo.processIdentifier
        if NSApp?.keyWindow == nil,
           context.frontmostPID == selfPID,
           isTopmostNonSelfApplicationWindow(pid: pid, selfPID: selfPID) {
            return nil
        }
        // The nonactivating launcher can own keyboard focus without changing frontmostApplication.
        return pid == context.frontmostPID && NSApp?.keyWindow == nil ? nil : pid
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
