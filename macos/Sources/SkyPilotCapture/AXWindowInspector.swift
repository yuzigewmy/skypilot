import AppKit
import ApplicationServices
import Foundation
import os

public enum AXWindowInspector {
    struct ManualAXCacheKey: Hashable, Sendable {
        let pid: pid_t
        let launchTime: TimeInterval?
    }

    private static let messagingTimeoutSeconds: Float = 0.4
    private static let inspectionWallClockBudget: Duration = .milliseconds(1200)

    private static let passiveNoiseActions: Set<String> = [
        "AXScrollToVisible",
        "AXShowDefaultUI"
    ]

    private static let electronOrChromiumBundlePrefixes: [String] = [
        "com.google.chrome",
        "org.chromium.",
        "com.microsoft.edgemac",
        "com.microsoft.vscode",
        "com.brave.browser",
        "company.thebrowser.browser",
        "com.operasoftware.",
        "com.vivaldi.",
        "com.todesktop.",
        "com.tinyspeck.slackmacgap",
        "com.hnc.discord",
        "notion.id",
        "md.obsidian",
        "com.figma.desktop",
        "com.linear",
        "com.spotify.client",
        "com.postmanlabs.mac",
        "dev.zed."
    ]

    private static let activatedManualAXCache = OSAllocatedUnfairLock<Set<ManualAXCacheKey>>(initialState: [])

    // MARK: - Public API

    public static func inspectFrontmostApplication(
        previousSnapshot: String? = nil,
        maxDepth: Int = 20,
        maxNodes: Int = 1200
    ) -> String {
        inspectFrontmostApplicationWithBaseline(
            previousSnapshot: previousSnapshot,
            maxDepth: maxDepth,
            maxNodes: maxNodes
        ).wireOutput
    }

    public static func inspectFrontmostApplicationWithBaseline(
        previousSnapshot: String? = nil,
        maxDepth: Int = 20,
        maxNodes: Int = 1200
    ) -> (wireOutput: String, newTreeBaseline: String) {
        let preservedBaseline = previousSnapshot ?? ""

        guard AXIsProcessTrusted() else {
            return (wireOutput: "[accessibility_permission_required]", newTreeBaseline: preservedBaseline)
        }

        guard let frontApp = NSWorkspace.shared.frontmostApplication else {
            return (wireOutput: "[no_frontmost_application]", newTreeBaseline: preservedBaseline)
        }

        let pid = frontApp.processIdentifier
        guard isValidTargetProcess(pid: pid) else {
            return (wireOutput: "[frontmost_is_skypilot]", newTreeBaseline: preservedBaseline)
        }

        let deadline = ContinuousClock.now + inspectionWallClockBudget

        let systemWideElement = AXUIElementCreateSystemWide()
        _ = AXUIElementSetMessagingTimeout(systemWideElement, messagingTimeoutSeconds)

        let appElement = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(appElement, messagingTimeoutSeconds)

        lazilyActivateManualAccessibilityIfNeeded(
            appElement: appElement,
            pid: pid,
            launchTime: frontApp.launchDate?.timeIntervalSinceReferenceDate,
            bundleIdentifier: frontApp.bundleIdentifier,
            bundleURL: frontApp.bundleURL
        )

        let targetRootElement = resolveTargetWindowOrApplicationRoot(appElement: appElement)
        _ = AXUIElementSetMessagingTimeout(targetRootElement, messagingTimeoutSeconds)

        let clampedMaxDepth = max(0, maxDepth)
        let clampedMaxNodes = max(1, maxNodes)
        var visitedNodes = 0

        let visitedElements: CFMutableSet? = withUnsafePointer(to: kCFTypeSetCallBacks) { callbacksPtr in
            CFSetCreateMutable(kCFAllocatorDefault, 0, callbacksPtr)
        }
        if let visitedElements {
            CFSetAddValue(visitedElements, Unmanaged.passUnretained(targetRootElement).toOpaque())
        }

        let fallbackTitle = frontApp.localizedName
        var rootNode = extractNode(
            from: targetRootElement,
            depth: 0,
            maxDepth: clampedMaxDepth,
            maxNodes: clampedMaxNodes,
            deadline: deadline,
            visitedElements: visitedElements,
            visitedNodes: &visitedNodes
        )

        if (rootNode.title == nil || rootNode.title?.isEmpty == true), let fallbackTitle {
            rootNode.title = fallbackTitle
        }

        return AXTreePruner.pruneAndRenderWithBaseline(
            rootNode,
            previousSnapshot: previousSnapshot
        )
    }

    // MARK: - Policy Helpers (Testable in Headless CI)

    static func isValidTargetProcess(pid: pid_t, currentPID: pid_t = getpid()) -> Bool {
        pid > 0 && pid != currentPID
    }

    static func shouldAbortNodeOnAXError(_ error: AXError) -> Bool {
        switch error {
        case .cannotComplete, .apiDisabled, .invalidUIElement:
            return true
        default:
            return false
        }
    }

    static func shouldCacheManualAXActivationResult(_ status: AXError) -> Bool {
        status == .success || status == .attributeUnsupported
    }

    // MARK: - Electron / Chromium Detection & Lazy AX Activation

    static func shouldEnableManualAccessibility(
        bundleIdentifier: String?,
        bundleURL: URL?
    ) -> Bool {
        if let bundleIdentifier {
            let lowered = bundleIdentifier.lowercased()
            if lowered.contains("electron") || lowered.contains("chromium") {
                return true
            }
            if electronOrChromiumBundlePrefixes.contains(where: { lowered.hasPrefix($0) }) {
                return true
            }
        }

        if let bundleURL {
            let frameworksURL = bundleURL
                .appendingPathComponent("Contents", isDirectory: true)
                .appendingPathComponent("Frameworks", isDirectory: true)
            let electronFramework = frameworksURL
                .appendingPathComponent("Electron Framework.framework", isDirectory: true)
            let cefFramework = frameworksURL
                .appendingPathComponent("Chromium Embedded Framework.framework", isDirectory: true)
            let fm = FileManager.default
            if fm.fileExists(atPath: electronFramework.path) || fm.fileExists(atPath: cefFramework.path) {
                return true
            }
        }

        return false
    }

    private static func lazilyActivateManualAccessibilityIfNeeded(
        appElement: AXUIElement,
        pid: pid_t,
        launchTime: TimeInterval?,
        bundleIdentifier: String?,
        bundleURL: URL?
    ) {
        guard shouldEnableManualAccessibility(bundleIdentifier: bundleIdentifier, bundleURL: bundleURL) else {
            return
        }

        let cacheKey = ManualAXCacheKey(pid: pid, launchTime: launchTime)
        let alreadyCached = activatedManualAXCache.withLock { cache in
            cache.contains(cacheKey)
        }
        if alreadyCached {
            return
        }

        let status = AXUIElementSetAttributeValue(
            appElement,
            "AXManualAccessibility" as CFString,
            kCFBooleanTrue
        )

        if shouldCacheManualAXActivationResult(status) {
            activatedManualAXCache.withLock { cache in
                if cache.count >= 256 {
                    cache.removeAll(keepingCapacity: true)
                }
                cache.insert(cacheKey)
            }
        }
    }

    // MARK: - Window & Element Extraction

    private static func resolveTargetWindowOrApplicationRoot(appElement: AXUIElement) -> AXUIElement {
        var aborted = false
        if let focusedWindow = copyAXElementAttribute(
            appElement,
            attribute: kAXFocusedWindowAttribute as CFString,
            aborted: &aborted
        ) {
            return focusedWindow
        }
        if !aborted,
           let mainWindow = copyAXElementAttribute(
               appElement,
               attribute: kAXMainWindowAttribute as CFString,
               aborted: &aborted
           ) {
            return mainWindow
        }
        if !aborted,
           let windows = copyAXElementArrayAttribute(
               appElement,
               attribute: kAXWindowsAttribute as CFString,
               aborted: &aborted
           ),
           let firstWindow = windows.first {
            return firstWindow
        }
        return appElement
    }

    private static func extractNode(
        from element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        maxNodes: Int,
        deadline: ContinuousClock.Instant,
        visitedElements: CFMutableSet?,
        visitedNodes: inout Int
    ) -> RawAXNode {
        visitedNodes += 1
        _ = AXUIElementSetMessagingTimeout(element, messagingTimeoutSeconds)

        guard ContinuousClock.now < deadline else {
            return RawAXNode(role: "AXUnknown")
        }

        var aborted = false
        let role = copyStringAttribute(
            element,
            attribute: kAXRoleAttribute as CFString,
            aborted: &aborted
        ) ?? "AXUnknown"

        if aborted {
            return RawAXNode(role: role)
        }

        let explicitTitle = copyStringAttribute(
            element,
            attribute: kAXTitleAttribute as CFString,
            aborted: &aborted
        )
        let title: String?
        if let explicitTitle, !explicitTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            title = explicitTitle
        } else {
            title = copyStringAttribute(
                element,
                attribute: kAXDescriptionAttribute as CFString,
                aborted: &aborted
            )
        }

        let value = copyValueAsString(element, role: role, aborted: &aborted)
        let identifier = copyStringAttribute(
            element,
            attribute: kAXIdentifierAttribute as CFString,
            aborted: &aborted
        )
        let url = copyURLAsString(element, aborted: &aborted)
        let isEnabled = copyBoolAttribute(
            element,
            attribute: kAXEnabledAttribute as CFString,
            aborted: &aborted
        ) ?? true
        let isFocused = copyBoolAttribute(
            element,
            attribute: kAXFocusedAttribute as CFString,
            aborted: &aborted
        ) ?? false
        let isSelected = copyBoolAttribute(
            element,
            attribute: kAXSelectedAttribute as CFString,
            aborted: &aborted
        ) ?? false
        let actions = copyFilteredActions(element, aborted: &aborted)

        var extractedChildren: [RawAXNode] = []
        if !aborted,
           depth < maxDepth,
           visitedNodes < maxNodes,
           ContinuousClock.now < deadline {
            let virtualizedCollectionRoles: Set<String> = [
                "AXTable",
                "AXOutline",
                "AXList",
                "AXGrid",
                "AXBrowser"
            ]
            let childElements: [AXUIElement]
            if virtualizedCollectionRoles.contains(role) {
                childElements = copyAXElementArrayAttribute(
                    element,
                    attribute: kAXVisibleChildrenAttribute as CFString,
                    aborted: &aborted
                ) ?? copyAXElementArrayAttribute(
                    element,
                    attribute: kAXChildrenAttribute as CFString,
                    aborted: &aborted
                ) ?? []
            } else {
                childElements = copyAXElementArrayAttribute(
                    element,
                    attribute: kAXChildrenAttribute as CFString,
                    aborted: &aborted
                ) ?? copyAXElementArrayAttribute(
                    element,
                    attribute: kAXVisibleChildrenAttribute as CFString,
                    aborted: &aborted
                ) ?? []
            }

            for childElem in childElements {
                if visitedNodes >= maxNodes || ContinuousClock.now >= deadline {
                    break
                }
                if let visitedElements {
                    let rawPtr = Unmanaged.passUnretained(childElem).toOpaque()
                    if CFSetContainsValue(visitedElements, rawPtr) {
                        continue
                    }
                    CFSetAddValue(visitedElements, rawPtr)
                }
                let childNode = extractNode(
                    from: childElem,
                    depth: depth + 1,
                    maxDepth: maxDepth,
                    maxNodes: maxNodes,
                    deadline: deadline,
                    visitedElements: visitedElements,
                    visitedNodes: &visitedNodes
                )
                extractedChildren.append(childNode)
            }
        }

        return RawAXNode(
            role: role,
            title: title,
            value: value,
            identifier: identifier,
            url: url,
            isEnabled: isEnabled,
            isFocused: isFocused,
            isSelected: isSelected,
            actions: actions,
            children: extractedChildren
        )
    }

    // MARK: - Safe CoreFoundation / AX Attribute Helpers

    private static func copyRawAttribute(
        _ element: AXUIElement,
        attribute: CFString,
        aborted: inout Bool
    ) -> CFTypeRef? {
        if aborted {
            return nil
        }
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, attribute, &value)
        if shouldAbortNodeOnAXError(status) {
            aborted = true
            return nil
        }
        guard status == .success else {
            return nil
        }
        return value
    }

    private static func copyAXElementAttribute(
        _ element: AXUIElement,
        attribute: CFString,
        aborted: inout Bool
    ) -> AXUIElement? {
        guard let raw = copyRawAttribute(element, attribute: attribute, aborted: &aborted),
              CFGetTypeID(raw) == AXUIElementGetTypeID()
        else {
            return nil
        }
        return unsafeDowncast(raw, to: AXUIElement.self)
    }

    private static func copyAXElementArrayAttribute(
        _ element: AXUIElement,
        attribute: CFString,
        aborted: inout Bool
    ) -> [AXUIElement]? {
        guard let raw = copyRawAttribute(element, attribute: attribute, aborted: &aborted),
              let items = raw as? [AnyObject],
              !items.isEmpty
        else {
            return nil
        }

        let axTypeID = AXUIElementGetTypeID()
        var result: [AXUIElement] = []
        result.reserveCapacity(items.count)
        for item in items where CFGetTypeID(item) == axTypeID {
            result.append(unsafeDowncast(item, to: AXUIElement.self))
        }
        return result.isEmpty ? nil : result
    }

    private static func copyStringAttribute(
        _ element: AXUIElement,
        attribute: CFString,
        aborted: inout Bool
    ) -> String? {
        guard let raw = copyRawAttribute(element, attribute: attribute, aborted: &aborted) else {
            return nil
        }
        if let str = raw as? String {
            return str
        }
        if let attrStr = raw as? NSAttributedString {
            return attrStr.string
        }
        return nil
    }

    private static func copyBoolAttribute(
        _ element: AXUIElement,
        attribute: CFString,
        aborted: inout Bool
    ) -> Bool? {
        guard let raw = copyRawAttribute(element, attribute: attribute, aborted: &aborted) else {
            return nil
        }
        if CFGetTypeID(raw) == CFBooleanGetTypeID() {
            return CFBooleanGetValue(unsafeDowncast(raw, to: CFBoolean.self))
        }
        if let num = raw as? NSNumber {
            return num.boolValue
        }
        return nil
    }

    private static func copyValueAsString(
        _ element: AXUIElement,
        role: String,
        aborted: inout Bool
    ) -> String? {
        guard let raw = copyRawAttribute(element, attribute: kAXValueAttribute as CFString, aborted: &aborted) else {
            return nil
        }
        if let str = raw as? String {
            return str
        }
        if let attrStr = raw as? NSAttributedString {
            return attrStr.string
        }
        if let num = raw as? NSNumber {
            let numericValueRoles: Set<String> = [
                "AXCheckBox",
                "AXRadioButton",
                "AXSwitch",
                "AXSlider",
                "AXProgressIndicator",
                "AXStepper",
                "AXIncrementor"
            ]
            if numericValueRoles.contains(role) {
                return num.stringValue
            }
        }
        return nil
    }

    private static func copyURLAsString(_ element: AXUIElement, aborted: inout Bool) -> String? {
        guard let raw = copyRawAttribute(element, attribute: kAXURLAttribute as CFString, aborted: &aborted) else {
            return nil
        }
        if let url = raw as? URL {
            return url.absoluteString
        }
        if let str = raw as? String {
            return str
        }
        return nil
    }

    private static func copyFilteredActions(_ element: AXUIElement, aborted: inout Bool) -> [String] {
        if aborted {
            return []
        }
        var namesRef: CFArray?
        let status = AXUIElementCopyActionNames(element, &namesRef)
        if shouldAbortNodeOnAXError(status) {
            aborted = true
            return []
        }
        guard status == .success, let names = namesRef as? [String] else {
            return []
        }
        return names.filter { !passiveNoiseActions.contains($0) }
    }
}
