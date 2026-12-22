import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import os
import SkyPilotProtocol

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

    public struct FrontmostAppSnapshot: Sendable, Equatable {
        public let pid: pid_t
        public let launchTime: TimeInterval?
        public let bundleIdentifier: String?
        public let bundleURL: URL?
        public let localizedName: String?
    }

    private enum FrontmostCacheState: Sendable {
        case unprimed
        case primed(FrontmostAppSnapshot?)
    }

    private static let frontmostAppCache = OSAllocatedUnfairLock<FrontmostCacheState>(initialState: .unprimed)
    @MainActor private static var didObserveWorkspace = false
    @MainActor private static var workspaceObserverToken: NSObjectProtocol?

    @MainActor
    @discardableResult
    public static func refreshFrontmostAppSnapshotOnMain() -> FrontmostAppSnapshot? {
        if !didObserveWorkspace {
            didObserveWorkspace = true
            workspaceObserverToken = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    _ = AXWindowInspector.refreshFrontmostAppSnapshotOnMain()
                }
            }
        }
        let snapshot: FrontmostAppSnapshot?
        if let app = NSWorkspace.shared.frontmostApplication {
            snapshot = FrontmostAppSnapshot(
                pid: app.processIdentifier,
                launchTime: app.launchDate?.timeIntervalSinceReferenceDate,
                bundleIdentifier: app.bundleIdentifier,
                bundleURL: app.bundleURL,
                localizedName: app.localizedName
            )
        } else {
            snapshot = nil
        }
        frontmostAppCache.withLock { $0 = .primed(snapshot) }
        return snapshot
    }

    private static func currentFrontmostAppSnapshot() -> FrontmostAppSnapshot? {
        if Thread.isMainThread {
            return MainActor.assumeIsolated {
                refreshFrontmostAppSnapshotOnMain()
            }
        }
        switch frontmostAppCache.withLock({ $0 }) {
        case let .primed(snapshot):
            return snapshot
        case .unprimed:
            Task { @MainActor in
                _ = AXWindowInspector.refreshFrontmostAppSnapshotOnMain()
            }
            guard let app = NSWorkspace.shared.frontmostApplication else {
                return nil
            }
            return FrontmostAppSnapshot(
                pid: app.processIdentifier,
                launchTime: app.launchDate?.timeIntervalSinceReferenceDate,
                bundleIdentifier: app.bundleIdentifier,
                bundleURL: app.bundleURL,
                localizedName: app.localizedName
            )
        }
    }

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

        guard let frontApp = currentFrontmostAppSnapshot() else {
            return (wireOutput: "[no_frontmost_application]", newTreeBaseline: preservedBaseline)
        }

        let pid = frontApp.pid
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
            launchTime: frontApp.launchTime,
            bundleIdentifier: frontApp.bundleIdentifier,
            bundleURL: frontApp.bundleURL
        )

        let targetRootElement = resolveTargetWindowOrApplicationRoot(appElement: appElement)
        _ = AXUIElementSetMessagingTimeout(targetRootElement, messagingTimeoutSeconds)
        let displayGeometry = resolveMainDisplayGeometry()

        let clampedMaxDepth = max(0, maxDepth)
        let clampedMaxNodes = max(1, maxNodes)
        var visitedNodes = 0

        let visitedElements: CFMutableSet? = withUnsafePointer(to: kCFTypeSetCallBacks) { callbacksPtr in
            CFSetCreateMutable(kCFAllocatorDefault, 0, callbacksPtr)
        }
        if let visitedElements {
            CFSetAddValue(visitedElements, Unmanaged.passUnretained(targetRootElement).toOpaque())
        }

        let appName = frontApp.localizedName ?? frontApp.bundleIdentifier ?? "Application"
        let bundleSuffix = frontApp.bundleIdentifier.map { " (\($0))" } ?? ""
        var rootNode = extractNode(
            from: targetRootElement,
            depth: 0,
            maxDepth: clampedMaxDepth,
            maxNodes: clampedMaxNodes,
            deadline: deadline,
            displayGeometry: displayGeometry,
            visitedElements: visitedElements,
            visitedNodes: &visitedNodes
        )

        if let existingWindowTitle = rootNode.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !existingWindowTitle.isEmpty {
            rootNode.title = "\(appName)\(bundleSuffix) — \(existingWindowTitle)"
        } else {
            rootNode.title = "\(appName)\(bundleSuffix)"
        }

        let focusFooterLines = extractFocusedElementAndSelectedTextLines(
            appElement: appElement,
            displayGeometry: displayGeometry
        )

        let pruned = AXTreePruner.pruneAndRenderWithBaseline(
            rootNode,
            previousSnapshot: previousSnapshot
        )
        guard !focusFooterLines.isEmpty, pruned.wireOutput != "[unchanged]" else {
            return pruned
        }
        let footerBlock = focusFooterLines.joined(separator: "\n")
        return (
            wireOutput: "\(pruned.wireOutput)\n\(footerBlock)",
            newTreeBaseline: pruned.newTreeBaseline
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
        displayGeometry: DisplayGeometry,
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
        let normalizedCenter = copyNormalizedElementCenter(
            element,
            in: displayGeometry,
            aborted: &aborted
        )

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
                    displayGeometry: displayGeometry,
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
            normalizedCenter: normalizedCenter,
            actions: actions,
            children: extractedChildren
        )
    }

    // MARK: - Focused UI Element, Selected Text & Normalized Coordinate Helpers

    private static func resolveMainDisplayGeometry() -> DisplayGeometry {
        let mainID = CGMainDisplayID()
        let bounds = CGDisplayBounds(mainID)
        let widthPoints = (bounds.width.isFinite && bounds.width > 0) ? Double(bounds.width) : 1440.0
        let heightPoints = (bounds.height.isFinite && bounds.height > 0) ? Double(bounds.height) : 900.0
        let originX = bounds.origin.x.isFinite ? Double(bounds.origin.x) : 0.0
        let originY = bounds.origin.y.isFinite ? Double(bounds.origin.y) : 0.0
        return DisplayGeometry(
            id: mainID,
            originX: originX,
            originY: originY,
            widthPoints: widthPoints,
            heightPoints: heightPoints,
            scaleFactor: 2.0
        )
    }

    private static func copyNormalizedElementCenter(
        _ element: AXUIElement,
        in display: DisplayGeometry,
        aborted: inout Bool
    ) -> NormalizedPoint? {
        guard !aborted,
              let rawPos = copyRawAttribute(
                  element,
                  attribute: kAXPositionAttribute as CFString,
                  aborted: &aborted
              ),
              CFGetTypeID(rawPos) == AXValueGetTypeID(),
              let rawSize = copyRawAttribute(
                  element,
                  attribute: kAXSizeAttribute as CFString,
                  aborted: &aborted
              ),
              CFGetTypeID(rawSize) == AXValueGetTypeID()
        else {
            return nil
        }

        let posVal = unsafeDowncast(rawPos, to: AXValue.self)
        let sizeVal = unsafeDowncast(rawSize, to: AXValue.self)
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posVal, .cgPoint, &origin),
              AXValueGetValue(sizeVal, .cgSize, &size),
              size.width.isFinite, size.height.isFinite,
              size.width >= 2.0, size.height >= 2.0,
              origin.x.isFinite, origin.y.isFinite
        else {
            return nil
        }

        let center = CGPoint(
            x: origin.x + size.width * 0.5,
            y: origin.y + size.height * 0.5
        )
        let displayRect = CGRect(
            x: display.originX,
            y: display.originY,
            width: display.widthPoints,
            height: display.heightPoints
        )
        guard displayRect.contains(center) else {
            return nil
        }
        return CoordinateMapper.toNormalizedPoint(center, in: display)
    }

    /// Formats Skydive `ComputerUseCore.AccessibilityTreePresentation` footer lines:
    /// - `The focused UI element is <Role> "<Title>" @(x,y)`
    /// - `Selected text: ```...````
    private static func extractFocusedElementAndSelectedTextLines(
        appElement: AXUIElement,
        displayGeometry: DisplayGeometry
    ) -> [String] {
        var aborted = false
        guard let focusedElem = copyAXElementAttribute(
            appElement,
            attribute: kAXFocusedUIElementAttribute as CFString,
            aborted: &aborted
        ) else {
            return []
        }
        _ = AXUIElementSetMessagingTimeout(focusedElem, messagingTimeoutSeconds)

        var lines: [String] = []
        let role = copyStringAttribute(
            focusedElem,
            attribute: kAXRoleAttribute as CFString,
            aborted: &aborted
        ) ?? "AXElement"
        let title = copyStringAttribute(
            focusedElem,
            attribute: kAXTitleAttribute as CFString,
            aborted: &aborted
        ) ?? copyStringAttribute(
            focusedElem,
            attribute: kAXDescriptionAttribute as CFString,
            aborted: &aborted
        ) ?? copyStringAttribute(
            focusedElem,
            attribute: kAXPlaceholderValueAttribute as CFString,
            aborted: &aborted
        )
        let center = copyNormalizedElementCenter(
            focusedElem,
            in: displayGeometry,
            aborted: &aborted
        )

        var focusDesc = "The focused UI element is \(role)"
        if let title {
            let cleaned = title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                focusDesc += " \"\(cleaned.prefix(80))\""
            }
        }
        if let center {
            focusDesc += " @(\(center.x),\(center.y))"
        }
        lines.append(focusDesc)

        if let selectedText = copyStringAttribute(
            focusedElem,
            attribute: kAXSelectedTextAttribute as CFString,
            aborted: &aborted
        ) {
            let trimmed = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let bounded = String(trimmed.prefix(400))
                lines.append("Selected text: ```\n\(bounded)\n```")
            }
        }

        return lines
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
