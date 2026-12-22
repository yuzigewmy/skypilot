import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// A nil PID is an identified foreground window. An unresolved point must never
/// fall back to typing in whichever app happens to own the keyboard.
public struct WindowTargetResolver: Sendable {
    let backgroundPID: @MainActor @Sendable (CGPoint) throws -> pid_t?
    let focusForTyping: @Sendable (pid_t, CGPoint, Bool) throws -> Void

    public init(
        backgroundPID: @escaping @MainActor @Sendable (CGPoint) throws -> pid_t? = WindowTargetResolver.resolve,
        focusForTyping: @escaping @Sendable (pid_t, CGPoint, Bool) throws -> Void = WindowTargetResolver.focus
    ) {
        self.backgroundPID = backgroundPID
        self.focusForTyping = focusForTyping
    }

    @MainActor
    public static func resolve(at point: CGPoint) throws -> pid_t? {
        let context = SafetyGuard.captureLiveContext(targetPoint: point)
        guard let pid = context.targetPointPID else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        // The nonactivating launcher can own keyboard focus without changing frontmostApplication.
        return pid == context.frontmostPID && NSApp?.keyWindow == nil ? nil : pid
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

    public static func focus(pid: pid_t, point: CGPoint, clearFirst: Bool) throws {
        guard case let .editable(element) = textField(pid: pid, point: point),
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
