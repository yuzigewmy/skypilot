import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import os
import SkyPilotProtocol

public enum AXWindowInspector {
    // Observe only elements already read by the current inspection. Never put values in AXControl.
    // Swift 6.3 can emit invalid TaskLocal metadata for an optional @Sendable closure under -O.
    private struct ReceiptObserver: Sendable {
        let onElement: @Sendable (RawAXNode, CGRect, Int) -> Void
    }

    @TaskLocal private static var receiptObserver: ReceiptObserver?
    @TaskLocal package static var userReference: (pid: pid_t, window: CGRect, point: CGPoint?, kind: String, privateTitles: [String])?
    private static let listRoles: Set<String> = ["AXList", "AXRow", "AXTable", "AXGrid", "AXOutline", "AXLink"]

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

    private static let nonContainerNonSecureAXRoles: Set<String> = [
        kAXStaticTextRole as String,
        kAXImageRole as String,
        kAXButtonRole as String,
        kAXCheckBoxRole as String,
        kAXRadioButtonRole as String,
        kAXPopUpButtonRole as String,
        kAXMenuButtonRole as String,
        kAXSliderRole as String,
        kAXIncrementorRole as String,
        kAXProgressIndicatorRole as String,
        kAXBusyIndicatorRole as String,
        kAXScrollBarRole as String,
        kAXSplitterRole as String,
        kAXMenuBarRole as String,
        kAXMenuBarItemRole as String,
        kAXMenuRole as String,
        kAXMenuItemRole as String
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
    public static func refreshFrontmostAppSnapshotOnMain(
        activatedApplication: NSRunningApplication? = nil
    ) -> FrontmostAppSnapshot? {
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
        if let app = activatedApplication ?? NSWorkspace.shared.frontmostApplication {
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
            return nil
        }
    }

    // MARK: - Public API

    // WindowServer identity at the start of the request. Sampling never walks the AX tree.
    @MainActor
    package static func referenceWindow() -> (pid: pid_t, id: CGWindowID, bounds: CGRect)? {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier, isValidTargetProcess(pid: pid),
              let windows = CGWindowListCopyWindowInfo(
                [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
              ) as? [[String: Any]] else { return nil }
        return referenceWindow(pid: pid, windows: windows)
    }

    static func referenceWindow(pid: pid_t, windows: [[String: Any]]) -> (pid: pid_t, id: CGWindowID, bounds: CGRect)? {
        guard let window = windows.first(where: {
                ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
                    $0[kCGWindowLayer as String] as? Int == 0 && isVisibleApplicationWindow($0)
              }),
              let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              let raw = window[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw) else { return nil }
        return (pid, id, bounds)
    }

    package enum ClickIssue: Error, Equatable {
        case disabled
        case nearby(CGPoint)
    }

    typealias AssociatedControl = (role: String, frame: CGRect, enabled: Bool?)

    static func clickIssue(
        at point: CGPoint, role: String?, enabled: Bool?,
        actions: @autoclosure () -> [String], associated: @autoclosure () -> [AssociatedControl]
    ) -> ClickIssue? {
        if enabled == false { return .disabled }
        guard role == kAXStaticTextRole, actions().isEmpty else { return nil }

        var nearest: (distance: CGFloat, issue: ClickIssue)?
        for (role, frame, active) in associated() {
            guard [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXTextFieldRole].contains(role) else { continue }
            let distance = hypot(max(0, frame.minX - point.x, point.x - frame.maxX),
                                 max(0, frame.minY - point.y, point.y - frame.maxY))
            guard distance <= 16, distance < (nearest?.distance ?? .infinity) else { continue }
            // A text child already inside its enabled parent needs no correction.
            if frame.contains(point) { return active == false ? .disabled : nil }
            nearest = (distance, active == false ? .disabled : .nearby(CGPoint(x: frame.midX, y: frame.midY)))
        }
        return nearest?.issue
    }

    // System-wide AX hit testing can synchronously call hitTest on our own AppKit views.
    @MainActor
    package static func preflightClick(at point: CGPoint) throws {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, messagingTimeoutSeconds)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
              let hit else { return }
        AXUIElementSetMessagingTimeout(hit, messagingTimeoutSeconds)
        var aborted = false
        let enabled = copyBoolAttribute(hit, attribute: kAXEnabledAttribute as CFString, aborted: &aborted)
        let role = copyStringAttribute(hit, attribute: kAXRoleAttribute as CFString, aborted: &aborted)
        func associatedControls() -> [AssociatedControl] {
            var controls = copyAXElementArrayAttribute(
                hit, attribute: kAXServesAsTitleForUIElementsAttribute as CFString, aborted: &aborted
            ) ?? []
            if let parent = copyAXElementAttribute(hit, attribute: kAXParentAttribute as CFString, aborted: &aborted) {
                controls.append(parent)
            }
            return controls.compactMap { control in
                AXUIElementSetMessagingTimeout(control, messagingTimeoutSeconds)
                guard let role = copyStringAttribute(control, attribute: kAXRoleAttribute as CFString, aborted: &aborted),
                      let frame = copyElementBounds(control, aborted: &aborted) else { return nil }
                return (role, frame, copyBoolAttribute(control, attribute: kAXEnabledAttribute as CFString, aborted: &aborted))
            }
        }
        if let issue = clickIssue(at: point, role: role, enabled: enabled,
                                  actions: copyFilteredActions(hit, aborted: &aborted), associated: associatedControls()) {
            throw issue
        }
    }

    public static func inspectFrontmostApplication(
        previousSnapshot: String? = nil,
        targetDisplay: DisplayGeometry? = nil,
        multiDisplayLayout: MultiDisplayLayout? = nil,
        maxDepth: Int = 20,
        maxNodes: Int = 1200
    ) -> String {
        inspectFrontmostApplicationWithBaseline(
            previousSnapshot: previousSnapshot,
            targetDisplay: targetDisplay,
            multiDisplayLayout: multiDisplayLayout,
            maxDepth: maxDepth,
            maxNodes: maxNodes
        ).wireOutput
    }

    public static func inspectFrontmostApplicationWithBaseline(
        previousSnapshot: String? = nil,
        targetDisplay: DisplayGeometry? = nil,
        multiDisplayLayout: MultiDisplayLayout? = nil,
        maxDepth: Int = 20,
        maxNodes: Int = 1200
    ) -> (wireOutput: String, newTreeBaseline: String) {
        let result = inspectFrontmostApplicationWithBaseline(
            previousSnapshot: previousSnapshot, previousLineageID: nil,
            activeDisplay: targetDisplay, multiDisplayLayout: multiDisplayLayout,
            maxDepth: maxDepth, maxNodes: maxNodes
        )
        return (result.wireOutput, result.newTreeBaseline)
    }

    public typealias Inspection = (
        wireOutput: String, newTreeBaseline: String, lineageID: String?, bundleId: String?, controls: [AXControl]?
    )

    package static func withReceiptObserver(
        _ onElement: @escaping @Sendable (RawAXNode, CGRect, Int) -> Void,
        operation: () -> Inspection
    ) -> Inspection {
        $receiptObserver.withValue(ReceiptObserver(onElement: onElement), operation: operation)
    }

    public static func inspectFrontmostApplicationWithBaseline(
        previousSnapshot: String? = nil,
        previousLineageID: String? = nil,
        activeDisplay: DisplayGeometry?,
        multiDisplayLayout: MultiDisplayLayout? = nil,
        target: SingleAppTarget? = nil,
        maxDepth: Int = 20,
        maxNodes: Int = 1200
    ) -> Inspection {
        func unavailable(_ status: String) -> Inspection {
            (status, previousSnapshot ?? "", previousLineageID, nil, nil)
        }

        guard AXIsProcessTrusted() else {
            return unavailable("[accessibility_permission_required]")
        }

        let scopedDisplay = activeDisplay ?? multiDisplayLayout?.activeDisplay
        let displayGeometry = scopedDisplay ?? resolveMainDisplayGeometry()

        var resolvedApp: FrontmostAppSnapshot?
        var lockedCrop: SingleAppCrop?
        if let target {
            guard let crop = target.currentCrop(), crop.geometry == activeDisplay, multiDisplayLayout == nil else {
                return unavailable("[no_window_on_display]")
            }
            lockedCrop = crop
            resolvedApp = FrontmostAppSnapshot(
                pid: target.pid, launchTime: Double(target.startTime) / 1_000_000,
                bundleIdentifier: target.bundleIdentifier, bundleURL: nil, localizedName: nil
            )
        } else {
            resolvedApp = currentFrontmostAppSnapshot()
            if let scopedDisplay,
               resolvedApp.map({ isValidTargetProcess(pid: $0.pid) && doesProcessHaveWindowOnDisplay(pid: $0.pid, display: scopedDisplay) }) != true {
                resolvedApp = resolveTopmostWindowOwnerOnDisplay(scopedDisplay)
            } else if resolvedApp.map({ isValidTargetProcess(pid: $0.pid) }) != true {
                resolvedApp = resolveTopmostWindowOwnerOnDisplay(displayGeometry)
            }
        }

        guard let frontApp = resolvedApp else {
            return unavailable("[no_frontmost_application]")
        }

        let pid = frontApp.pid
        if let userReference, userReference.pid != pid { return unavailable("[no_window_on_display]") }
        guard isValidTargetProcess(pid: pid) else {
            return unavailable("[frontmost_is_skypilot]")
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

        guard let targetRootElement = resolveTargetWindowOrApplicationRoot(
            appElement: appElement,
            targetDisplay: scopedDisplay,
            lockedWindow: lockedCrop?.window ?? userReference?.window
        ) else {
            return unavailable("[no_window_on_display]")
        }
        _ = AXUIElementSetMessagingTimeout(targetRootElement, messagingTimeoutSeconds)

        // A reference is a single read against the original focused window. Keep its text out of
        // the canonical TREE/DIFF baseline and avoid reading values in unrelated controls.
        if let reference = userReference {
            var aborted = false
            guard let window = copyAXElementAttribute(appElement, attribute: kAXFocusedWindowAttribute as CFString, aborted: &aborted),
                  CFEqual(window, targetRootElement) else { return unavailable("[no_window_on_display]") }
            let title = copyStringAttribute(window, attribute: kAXTitleAttribute as CFString, aborted: &aborted) ?? ""
            guard !aborted, !reference.privateTitles.contains(where: title.localizedCaseInsensitiveContains) else {
                return unavailable("[no_window_on_display]")
            }
            let lineage = "\(pid):\(frontApp.launchTime ?? 0):\(CFHash(window)):\(title)"
            var controls: [AXControl] = []
            var lines: [String] = []
            if reference.kind != "pointer" {
                lines = extractFocusedElementAndSelectedTextLines(
                    appElement: appElement, targetWindow: window, displayGeometry: displayGeometry,
                    multiDisplayLayout: multiDisplayLayout, targetPID: pid
                )
            }
            if let point = reference.point {
                var hit: AXUIElement?
                guard AXUIElementCopyElementAtPosition(appElement, Float(point.x), Float(point.y), &hit) == .success,
                      let hit, belongsToTarget(hit, pid: pid),
                      let owner = copyAXElementAttribute(hit, attribute: kAXWindowAttribute as CFString, aborted: &aborted),
                      CFEqual(owner, window),
                      let role = copyStringAttribute(hit, attribute: kAXRoleAttribute as CFString, aborted: &aborted),
                      !isSecureTextField(hit, role: role, aborted: &aborted) else { return unavailable("[no_window_on_display]") }
                let label = copyStringAttribute(hit, attribute: kAXTitleAttribute as CFString, aborted: &aborted)
                guard !sensitiveReference(referenceLabel(hit, title: label, aborted: &aborted)), !aborted else {
                    return unavailable("[no_window_on_display]")
                }
                if let bounds = copyElementBounds(hit, aborted: &aborted) {
                    _ = projectElement(bounds, role: role, title: label.map { String($0.prefix(80)) },
                                       enabled: copyBoolAttribute(hit, attribute: kAXEnabledAttribute as CFString, aborted: &aborted) ?? true,
                                       in: displayGeometry, multiDisplayLayout: multiDisplayLayout, controls: &controls)
                }
            }
            return (lines.joined(separator: "\n"), previousSnapshot ?? "", lineage, frontApp.bundleIdentifier, controls)
        }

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
        var controls: [AXControl] = []
        var rootNode = extractNode(
            from: targetRootElement,
            depth: 0,
            maxDepth: clampedMaxDepth,
            maxNodes: clampedMaxNodes,
            deadline: deadline,
            displayGeometry: displayGeometry,
            multiDisplayLayout: multiDisplayLayout,
            targetPID: target?.pid,
            visitedElements: visitedElements,
            visitedNodes: &visitedNodes,
            controls: &controls
        )

        let lineageID = "\(pid):\(frontApp.launchTime ?? 0):\(CFHash(targetRootElement)):\(rootNode.title ?? "")"
        if let existingWindowTitle = rootNode.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !existingWindowTitle.isEmpty {
            rootNode.title = "\(appName)\(bundleSuffix) — \(existingWindowTitle)"
        } else {
            rootNode.title = "\(appName)\(bundleSuffix)"
        }

        let focusFooterLines = extractFocusedElementAndSelectedTextLines(
            appElement: appElement,
            targetWindow: scopedDisplay == nil ? nil : targetRootElement,
            displayGeometry: displayGeometry,
            multiDisplayLayout: multiDisplayLayout,
            targetPID: target?.pid
        )

        let pruned = AXTreePruner.pruneAndRenderWithBaseline(
            rootNode,
            previousSnapshot: previousSnapshot,
            previousLineageID: previousLineageID,
            lineageID: previousLineageID == nil ? nil : lineageID
        )
        var output = pruned.wireOutput
        if !focusFooterLines.isEmpty, output != "[unchanged]" {
            output += "\n" + focusFooterLines.joined(separator: "\n")
        }
        if let target, target.currentCrop() != lockedCrop { return unavailable("[no_window_on_display]") }
        return (output, pruned.newTreeBaseline, lineageID, frontApp.bundleIdentifier, controls)
    }

    // MARK: - Multi-Display Coordinate Projection Helpers (Testable in Headless CI)

    public static func projectElementBoundsToNormalizedCenter(
        origin: CGPoint,
        size: CGSize,
        targetDisplay: DisplayGeometry?,
        multiDisplayLayout: MultiDisplayLayout?
    ) -> NormalizedPoint? {
        guard size.width.isFinite, size.height.isFinite,
              size.width >= 2.0, size.height >= 2.0,
              origin.x.isFinite, origin.y.isFinite
        else {
            return nil
        }

        let effectiveDisplay = targetDisplay ?? multiDisplayLayout?.activeDisplay ?? resolveMainDisplayGeometry()
        let center = CGPoint(
            x: origin.x + size.width * 0.5,
            y: origin.y + size.height * 0.5
        )
        let displayRect = CGRect(
            x: effectiveDisplay.originX,
            y: effectiveDisplay.originY,
            width: effectiveDisplay.widthPoints,
            height: effectiveDisplay.heightPoints
        )
        guard displayRect.contains(center) else {
            return nil
        }

        return project(center, in: effectiveDisplay, multiDisplayLayout: multiDisplayLayout)
    }

    private static func project(
        _ point: CGPoint, in effectiveDisplay: DisplayGeometry, multiDisplayLayout: MultiDisplayLayout?
    ) -> NormalizedPoint {
        if let layout = multiDisplayLayout {
            if layout.activeDisplay.id == effectiveDisplay.id {
                return layout.activeDisplayCGPointToCompositeNormalized(point)
            }
            if layout.isMultiDisplay {
                let rebound = MultiDisplayLayout(
                    displays: layout.orderedDisplays,
                    activeDisplayID: effectiveDisplay.id,
                    mouseDisplayID: layout.mouseDisplayID,
                    isPeekingDisplay: layout.isPeekingDisplay
                )
                return rebound.activeDisplayCGPointToCompositeNormalized(point)
            }
        }

        return CoordinateMapper.toNormalizedPoint(point, in: effectiveDisplay)
    }

    // Record original labels before pruning can merge in values, identifiers or link markup.
    private static func projectElement(
        _ frame: CGRect, role: String, title: String?, enabled: Bool,
        in display: DisplayGeometry, multiDisplayLayout: MultiDisplayLayout?, controls: inout [AXControl]
    ) -> NormalizedPoint? {
        guard let center = projectElementBoundsToNormalizedCenter(
            origin: frame.origin, size: frame.size, targetDisplay: display, multiDisplayLayout: multiDisplayLayout
        ) else { return nil }
        guard AXTreePruner.interactiveRoles.contains(role),
              let label = title?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty
        else { return center }
        let start = project(frame.origin, in: display, multiDisplayLayout: multiDisplayLayout)
        let end = project(CGPoint(x: frame.maxX, y: frame.maxY), in: display, multiDisplayLayout: multiDisplayLayout)
        if start.x < end.x && start.y < end.y {
            controls.append(AXControl(
                role: role, title: label, enabled: enabled,
                bounds: NormalizedRect(x1: start.x, y1: start.y, x2: end.x, y2: end.y)
            ))
        }
        return center
    }

    public static func projectRawWindowTree(
        _ root: RawAXNode,
        elementFramesByIdentifier: [String: CGRect],
        targetDisplay: DisplayGeometry? = nil,
        multiDisplayLayout: MultiDisplayLayout? = nil,
        previousSnapshot: String? = nil
    ) -> (wireOutput: String, newTreeBaseline: String, controls: [AXControl]) {
        let display = targetDisplay ?? multiDisplayLayout?.activeDisplay ?? resolveMainDisplayGeometry()
        var controls: [AXControl] = []
        func mapCenters(_ node: RawAXNode, insideList: Bool = false) -> RawAXNode {
            if node.role == kAXSecureTextFieldSubrole { return RawAXNode(role: node.role) }
            var updated = node
            if let id = node.identifier, let frame = elementFramesByIdentifier[id] {
                if !insideList || node.role != "AXHeading" { receiptObserver?.onElement(node, frame, id.hashValue) }
                updated.normalizedCenter = projectElement(
                    frame, role: node.role, title: node.title, enabled: node.isEnabled,
                    in: display, multiDisplayLayout: multiDisplayLayout, controls: &controls
                )
            }
            updated.children = node.children.map { mapCenters($0, insideList: insideList || listRoles.contains(node.role)) }
            return updated
        }

        let projectedRoot = mapCenters(root)
        let pruned = AXTreePruner.pruneAndRenderWithBaseline(
            projectedRoot,
            previousSnapshot: previousSnapshot
        )
        return (pruned.wireOutput, pruned.newTreeBaseline, controls)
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
            if status == .success {
                Thread.sleep(forTimeInterval: 0.08)
            }
        }
    }

    // MARK: - Window & Element Extraction

    static func isSecureTextField(role: String?, subrole: String?) -> Bool {
        role == kAXSecureTextFieldSubrole || subrole == kAXSecureTextFieldSubrole
    }

    private static func isSecureTextField(_ element: AXUIElement, role: String, aborted: inout Bool) -> Bool {
        let subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString, aborted: &aborted)
        return isSecureTextField(role: role, subrole: subrole)
    }

    static func mainWindowBounds(pid: pid_t) -> CGRect? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.05)
        var aborted = false
        guard let window = copyAXElementAttribute(
            app, attribute: kAXMainWindowAttribute as CFString, aborted: &aborted
        ) else { return nil }
        AXUIElementSetMessagingTimeout(window, 0.05)
        return copyElementBounds(window, aborted: &aborted)
    }

    static func focusedFullScreenBounds() -> CGRect? {
        guard let pid = currentFrontmostAppSnapshot()?.pid, isValidTargetProcess(pid: pid) else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.05)
        var aborted = false
        guard let window = copyAXElementAttribute(
            app, attribute: kAXFocusedWindowAttribute as CFString, aborted: &aborted
        ) else { return nil }
        AXUIElementSetMessagingTimeout(window, 0.05)
        guard copyBoolAttribute(window, attribute: "AXFullScreen" as CFString, aborted: &aborted) == true else { return nil }
        return copyElementBounds(window, aborted: &aborted)
    }

    static func focusedField(pid: pid_t, targetPID: pid_t? = nil) -> (secureRect: CGRect?, editorID: Int?)? {
        var aborted = false
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app, 0.05)
        guard let field = copyAXElementAttribute(
            app, attribute: kAXFocusedUIElementAttribute as CFString, aborted: &aborted
        ), belongsToTarget(field, pid: targetPID) else { return nil }
        _ = AXUIElementSetMessagingTimeout(field, 0.05)
        let role = copyStringAttribute(field, attribute: kAXRoleAttribute as CFString, aborted: &aborted)
        if isSecureTextField(field, role: role ?? "", aborted: &aborted) {
            return (copyElementBounds(field, aborted: &aborted), nil)
        }
        guard let role, [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(role) else { return nil }
        return (nil, Int(bitPattern: CFHash(field)))
    }

    static func isVisibleApplicationWindow(_ item: [String: Any]) -> Bool {
        guard let layer = (item[kCGWindowLayer as String] as? NSNumber)?.int32Value else { return false }
        return layer >= 0 && layer < CGWindowLevelForKey(.mainMenuWindow) && layer != CGWindowLevelForKey(.dockWindow)
            && ((item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0
            && (item[kCGWindowIsOnscreen as String] as? Bool) != false
    }

    static func uncovered(_ regions: [CGRect], by coverage: [CGRect]) -> [CGRect] {
        coverage.reduce(regions) { pieces, other in
            pieces.flatMap { rect -> [CGRect] in
                let cut = rect.intersection(other)
                if cut.isEmpty { return [rect] }
                return [
                    CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: cut.minY - rect.minY),
                    CGRect(x: rect.minX, y: cut.maxY, width: rect.width, height: rect.maxY - cut.maxY),
                    CGRect(x: rect.minX, y: cut.minY, width: cut.minX - rect.minX, height: cut.height),
                    CGRect(x: cut.maxX, y: cut.minY, width: rect.maxX - cut.maxX, height: cut.height)
                ].filter { !$0.isEmpty }
            }
        }
    }

    // Keep unscanned windows behind the foreground content they do not own.
    static func visibleSecureFieldRects(
        windows: [(pid: pid_t, bounds: CGRect, opaque: Bool)],
        targetPID: pid_t? = nil,
        scan: (pid_t, [CGRect]) -> [CGRect]?
    ) -> [CGRect] {
        var owners: [pid_t] = []
        var visible: [pid_t: [CGRect]] = [:]
        var above: [CGRect] = []
        for (pid, bounds, opaque) in windows where targetPID == nil || targetPID == pid {
            let pieces = uncovered([bounds], by: above)
            if pieces.isEmpty { continue }
            if opaque { above.append(bounds) }
            if visible[pid] == nil { owners.append(pid) }
            visible[pid, default: []] += pieces
        }

        return owners.flatMap { pid -> [CGRect] in
            let regions = visible[pid] ?? []
            guard let fields = scan(pid, regions) else { return regions }
            return fields.flatMap { field in
                regions.map { $0.intersection(field) }.filter { !$0.isEmpty }
            }
        }
    }

    static func windowIntersectsDisplays(_ bounds: CGRect, displays: [DisplayGeometry]) -> Bool {
        guard !bounds.isEmpty else { return false }
        guard !displays.isEmpty else { return true }
        return displays.contains {
            CGRect(x: $0.originX, y: $0.originY, width: $0.widthPoints, height: $0.heightPoints)
                .intersects(bounds)
        }
    }

    // Capture also runs without an inspect command. Read structural attributes only.
    static func visibleSecureFieldRects(
        info: [[String: Any]], displays: [DisplayGeometry], targetPID: pid_t?
    ) -> [CGRect]? {
        let windows = info.compactMap { item -> (pid_t, CGRect, Bool)? in
            guard let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  isValidTargetProcess(pid: pid), isVisibleApplicationWindow(item),
                  let raw = item[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw),
                  windowIntersectsDisplays(bounds, displays: displays) else { return nil }
            let opaque = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue == 1
            return (pid, bounds, opaque)
        }
        let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXVisibleChildrenAttribute, kAXChildrenAttribute] as CFArray
        let deadline = ContinuousClock.now + .milliseconds(180)
        var remaining = 1600

        func collect(_ element: AXUIElement, depth: Int, rects: inout [CGRect]) {
            guard remaining > 0, depth < 40, ContinuousClock.now < deadline,
                  belongsToTarget(element, pid: targetPID) else { return }
            remaining -= 1
            _ = AXUIElementSetMessagingTimeout(element, 0.04)
            var result: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &result) == .success,
                  let values = result as? [Any] else { return }
            let role = values[0] as? String
            let subrole = values[1] as? String
            if isSecureTextField(role: role, subrole: subrole) {
                var aborted = false
                if let frame = copyElementBounds(element, aborted: &aborted), !frame.isEmpty {
                    rects.append(frame)
                }
                return
            }
            if let role, nonContainerNonSecureAXRoles.contains(role) {
                return
            }
            // The app filter can reveal a field covered by a different application.
            let all = values[3] as? [AXUIElement], visible = values[2] as? [AXUIElement]
            let children = (targetPID == nil ? visible ?? all : all ?? visible) ?? []
            for child in children {
                if remaining <= 0 || ContinuousClock.now >= deadline { break }
                collect(child, depth: depth + 1, rects: &rects)
            }
        }

        if let targetPID, !windows.contains(where: { $0.0 == targetPID }) { return nil }
        return visibleSecureFieldRects(windows: windows, targetPID: targetPID) { pid, regions in
            guard remaining > 0, ContinuousClock.now < deadline else { return [] }
            let app = AXUIElementCreateApplication(pid)
            _ = AXUIElementSetMessagingTimeout(app, 0.05)
            var aborted = false
            guard let roots = copyAXElementArrayAttribute(
                app, attribute: kAXWindowsAttribute as CFString, aborted: &aborted
            ) else { return [] }
            var rects: [CGRect] = []
            for root in roots {
                if remaining <= 0 || ContinuousClock.now >= deadline { break }
                _ = AXUIElementSetMessagingTimeout(root, 0.04)
                var rootAborted = false
                guard let frame = copyElementBounds(root, aborted: &rootAborted),
                      regions.contains(where: { $0.intersects(frame) }) else { continue }
                collect(root, depth: 0, rects: &rects)
            }
            return rects
        }
    }

    static func resolveTargetWindowOrApplicationRoot(
        appElement: AXUIElement,
        targetDisplay: DisplayGeometry? = nil,
        lockedWindow: CGRect? = nil
    ) -> AXUIElement? {
        var aborted = false
        if let lockedWindow {
            let matches = copyAXElementArrayAttribute(
                appElement, attribute: kAXWindowsAttribute as CFString, aborted: &aborted
            )?.filter { window in
                AXUIElementSetMessagingTimeout(window, 0.02)
                return copyElementBounds(window, aborted: &aborted)?.integral == lockedWindow.integral
            }
            return matches?.count == 1 ? matches?.first : nil
        }
        let targetDisplayRect = targetDisplay.map {
            CGRect(x: $0.originX, y: $0.originY, width: $0.widthPoints, height: $0.heightPoints)
        }

        if let focusedWindow = copyAXElementAttribute(
            appElement,
            attribute: kAXFocusedWindowAttribute as CFString,
            aborted: &aborted
        ) {
            if let rect = targetDisplayRect {
                if elementIntersectsDisplay(focusedWindow, displayRect: rect) {
                    return focusedWindow
                }
            } else {
                return focusedWindow
            }
        }
        if !aborted,
           let mainWindow = copyAXElementAttribute(
               appElement,
               attribute: kAXMainWindowAttribute as CFString,
               aborted: &aborted
           ) {
            if let rect = targetDisplayRect {
                if elementIntersectsDisplay(mainWindow, displayRect: rect) {
                    return mainWindow
                }
            } else {
                return mainWindow
            }
        }
        if !aborted,
           let windows = copyAXElementArrayAttribute(
               appElement,
               attribute: kAXWindowsAttribute as CFString,
               aborted: &aborted
           ) {
            if let rect = targetDisplayRect {
                return windows.first(where: { elementIntersectsDisplay($0, displayRect: rect) })
            }
            if let firstWindow = windows.first {
                return firstWindow
            }
        }
        return targetDisplay == nil ? appElement : nil
    }

    private static func elementIntersectsDisplay(_ element: AXUIElement, displayRect: CGRect) -> Bool {
        var aborted = false
        guard let rawPos = copyRawAttribute(element, attribute: kAXPositionAttribute as CFString, aborted: &aborted),
              CFGetTypeID(rawPos) == AXValueGetTypeID(),
              let rawSize = copyRawAttribute(element, attribute: kAXSizeAttribute as CFString, aborted: &aborted),
              CFGetTypeID(rawSize) == AXValueGetTypeID()
        else {
            return false
        }
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(rawPos, to: AXValue.self), .cgPoint, &origin),
              AXValueGetValue(unsafeDowncast(rawSize, to: AXValue.self), .cgSize, &size),
              size.width > 0, size.height > 0
        else {
            return false
        }
        let center = CGPoint(x: origin.x + size.width * 0.5, y: origin.y + size.height * 0.5)
        if displayRect.contains(center) {
            return true
        }
        let intersection = CGRect(origin: origin, size: size).intersection(displayRect)
        return !intersection.isNull && intersection.width >= 16.0 && intersection.height >= 16.0
    }

    private static func doesProcessHaveWindowOnDisplay(pid: pid_t, display: DisplayGeometry) -> Bool {
        let displayRect = CGRect(
            x: display.originX,
            y: display.originY,
            width: display.widthPoints,
            height: display.heightPoints
        )
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return false
        }
        for info in windowList {
            let ownerPID = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard ownerPID == pid, layer == 0,
                  let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict),
                  bounds.width >= 16, bounds.height >= 16
            else {
                continue
            }
            let center = CGPoint(x: bounds.midX, y: bounds.midY)
            if displayRect.contains(center) {
                return true
            }
        }
        return false
    }

    private static func resolveTopmostWindowOwnerOnDisplay(_ display: DisplayGeometry) -> FrontmostAppSnapshot? {
        let selfPID = getpid()
        let displayRect = CGRect(
            x: display.originX,
            y: display.originY,
            width: display.widthPoints,
            height: display.heightPoints
        )
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return nil
        }
        for info in windowList {
            let ownerPID = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard ownerPID > 0, ownerPID != selfPID, layer == 0,
                  let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict),
                  bounds.width >= 16, bounds.height >= 16
            else {
                continue
            }
            let center = CGPoint(x: bounds.midX, y: bounds.midY)
            if displayRect.contains(center) {
                let ownerName = info[kCGWindowOwnerName as String] as? String
                return makeTopmostWindowOwnerSnapshot(
                    ownerPID: ownerPID,
                    fallbackOwnerName: ownerName
                )
            }
        }
        return nil
    }

    static func makeTopmostWindowOwnerSnapshot(
        ownerPID: pid_t,
        fallbackOwnerName: String?,
        runningAppLookup: (pid_t) -> (
            launchTime: TimeInterval?,
            bundleIdentifier: String?,
            bundleURL: URL?,
            localizedName: String?
        )? = { pid in
            guard let app = NSRunningApplication(processIdentifier: pid) else { return nil }
            return (
                app.launchDate?.timeIntervalSinceReferenceDate,
                app.bundleIdentifier,
                app.bundleURL,
                app.localizedName
            )
        }
    ) -> FrontmostAppSnapshot {
        let meta = runningAppLookup(ownerPID)
        return FrontmostAppSnapshot(
            pid: ownerPID,
            launchTime: meta?.launchTime,
            bundleIdentifier: meta?.bundleIdentifier,
            bundleURL: meta?.bundleURL,
            localizedName: meta?.localizedName ?? fallbackOwnerName
        )
    }

    private static func belongsToTarget(_ element: AXUIElement, pid: pid_t?) -> Bool {
        guard let pid else { return true }
        var owner: pid_t = 0
        return AXUIElementGetPid(element, &owner) == .success && owner == pid
    }

    private static func extractNode(
        from element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        maxNodes: Int,
        deadline: ContinuousClock.Instant,
        displayGeometry: DisplayGeometry,
        multiDisplayLayout: MultiDisplayLayout?,
        targetPID: pid_t?,
        visitedElements: CFMutableSet?,
        visitedNodes: inout Int,
        controls: inout [AXControl],
        insideList: Bool = false
    ) -> RawAXNode {
        visitedNodes += 1
        _ = AXUIElementSetMessagingTimeout(element, messagingTimeoutSeconds)

        guard ContinuousClock.now < deadline, belongsToTarget(element, pid: targetPID) else {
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

        if isSecureTextField(element, role: role, aborted: &aborted) {
            let center = copyNormalizedElementCenter(
                element, in: displayGeometry, multiDisplayLayout: multiDisplayLayout, aborted: &aborted
            )
            return RawAXNode(role: kAXSecureTextFieldSubrole, normalizedCenter: center)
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
        let bounds = copyElementBounds(element, aborted: &aborted)
        let normalizedCenter = bounds.flatMap { frame in
            let editable = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(role)
            return projectElement(
                frame, role: role, title: editable ? explicitTitle : title, enabled: isEnabled,
                in: displayGeometry, multiDisplayLayout: multiDisplayLayout, controls: &controls
            )
        }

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
                    multiDisplayLayout: multiDisplayLayout,
                    targetPID: targetPID,
                    visitedElements: visitedElements,
                    visitedNodes: &visitedNodes,
                    controls: &controls,
                    insideList: insideList || listRoles.contains(role)
                )
                extractedChildren.append(childNode)
            }
        }

        let node = RawAXNode(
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
        if let bounds, !insideList || role != "AXHeading" { receiptObserver?.onElement(node, bounds, Int(CFHash(element))) }
        return node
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
        multiDisplayLayout: MultiDisplayLayout?,
        aborted: inout Bool
    ) -> NormalizedPoint? {
        guard let frame = copyElementBounds(element, aborted: &aborted) else { return nil }
        return projectElementBoundsToNormalizedCenter(
            origin: frame.origin,
            size: frame.size,
            targetDisplay: display,
            multiDisplayLayout: multiDisplayLayout
        )
    }

    private static func copyElementBounds(_ element: AXUIElement, aborted: inout Bool) -> CGRect? {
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
              origin.x.isFinite, origin.y.isFinite, size.width.isFinite, size.height.isFinite,
              size.width > 0, size.height > 0
        else {
            return nil
        }

        return CGRect(origin: origin, size: size)
    }

    private static func referenceLabel(_ element: AXUIElement, title: String?, aborted: inout Bool) -> String {
        let labels = [title, copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString, aborted: &aborted),
                      copyStringAttribute(element, attribute: kAXDescriptionAttribute as CFString, aborted: &aborted),
                      copyStringAttribute(element, attribute: kAXPlaceholderValueAttribute as CFString, aborted: &aborted)]
        return labels.compactMap { $0 }.joined(separator: " ")
    }

    package static func sensitiveReference(_ text: String) -> Bool {
        text.range(of: #"密码|口令|验证码|校验码|安全(?:代)?码|动态码|一次性代码|密钥|令牌|私钥|银行卡|信用卡|身份证|password|passcode|otp|pin\b|secret|token|api.?key|(?:verification|security|one.time).?code|credit.?card|[•●]|^\d{4,8}$"#,
                   options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func selectionFooter(role: String, subrole: String?, label: String, selectedText: @autoclosure () -> String?) -> String? {
        guard !isSecureTextField(role: role, subrole: subrole), !sensitiveReference(label),
              let text = selectedText()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty, !sensitiveReference(text) else { return nil }
        return "Selected text: ```\n\(text.prefix(400))\n```"
    }

    /// Formats Skydive `ComputerUseCore.AccessibilityTreePresentation` footer lines:
    /// - `The focused UI element is <Role> "<Title>" @(x,y)`
    /// - `Selected text: ```...````
    private static func extractFocusedElementAndSelectedTextLines(
        appElement: AXUIElement,
        targetWindow: AXUIElement?,
        displayGeometry: DisplayGeometry,
        multiDisplayLayout: MultiDisplayLayout?,
        targetPID: pid_t?
    ) -> [String] {
        var aborted = false
        guard let focusedElem = copyAXElementAttribute(
            appElement,
            attribute: kAXFocusedUIElementAttribute as CFString,
            aborted: &aborted
        ), belongsToTarget(focusedElem, pid: targetPID) else {
            return []
        }
        _ = AXUIElementSetMessagingTimeout(focusedElem, messagingTimeoutSeconds)

        if let targetWindow {
            guard let window = copyAXElementAttribute(
                focusedElem,
                attribute: kAXWindowAttribute as CFString,
                aborted: &aborted
            ), CFEqual(window, targetWindow) else { return [] }
        }
        let center = copyNormalizedElementCenter(
            focusedElem,
            in: displayGeometry,
            multiDisplayLayout: multiDisplayLayout,
            aborted: &aborted
        )
        guard targetWindow == nil || center != nil else { return [] }

        var lines: [String] = []
        let role = copyStringAttribute(
            focusedElem,
            attribute: kAXRoleAttribute as CFString,
            aborted: &aborted
        ) ?? "AXElement"
        let subrole = copyStringAttribute(focusedElem, attribute: kAXSubroleAttribute as CFString, aborted: &aborted)
        if isSecureTextField(role: role, subrole: subrole) { return [] }
        if let reference = userReference {
            if reference.kind == "here" {
                var range = CFRange()
                guard let raw = copyRawAttribute(focusedElem, attribute: kAXSelectedTextRangeAttribute as CFString, aborted: &aborted),
                      CFGetTypeID(raw) == AXValueGetTypeID(),
                      AXValueGetValue(unsafeDowncast(raw, to: AXValue.self), .cfRange, &range), range.length > 0,
                      let point = reference.point,
                      copyElementBounds(focusedElem, aborted: &aborted)?.contains(point) == false else { return [] }
                return ["[selection_present]"]
            }
            let label = copyStringAttribute(focusedElem, attribute: kAXTitleAttribute as CFString, aborted: &aborted)
            let field = referenceLabel(focusedElem, title: label, aborted: &aborted)
            guard reference.kind == "selection", !aborted,
                  let footer = selectionFooter(role: role, subrole: subrole, label: field, selectedText:
                    copyStringAttribute(focusedElem, attribute: kAXSelectedTextAttribute as CFString, aborted: &aborted)
                  ) else { return [] }
            return ["The focused UI element is \(role)", footer]
        }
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

package struct DocumentInspection: Sendable {
    package let observation: DocumentObservation
    package let offset: Int?
    package let fieldID: Int

    package init(observation: DocumentObservation, offset: Int?, fieldID: Int = 0) {
        self.observation = observation
        self.offset = offset
        self.fieldID = fieldID
    }

    package static func capture(
        pid: pid_t, windowID: CGWindowID? = nil, write: (ref: String, offset: Int?, text: String)? = nil,
        privateTitles: [String] = [], activeDisplay: DisplayGeometry? = nil
    ) -> DocumentInspection? {
        AXWindowInspector.inspectDocument(pid: pid, windowID: windowID, write: write,
                                          privateTitles: privateTitles, activeDisplay: activeDisplay)
    }

    static func reference(pid: pid_t, window: Int, focus: Int, document: String?) -> String {
        // A window may host multiple tabs with the same visible title.
        var hasher = Hasher()
        hasher.combine(pid)
        hasher.combine(window)
        hasher.combine(focus)
        hasher.combine(document)
        return String(hasher.finalize(), radix: 16)
    }

    static func evaluate(
        ref: String, fieldID: Int = 0, role: String, editable: Bool, count: Int?, selection: CFRange?,
        write: (ref: String, offset: Int?, text: String)?, read: (CFRange) -> String?
    ) -> DocumentInspection {
        let atEnd = selection?.length == 0 && selection?.location == count
        let offset = role == kAXTextAreaRole && editable && atEnd ? count : nil
        // Custom editors expose a focus container, but only the image can establish blankness or inserted text.
        let visual = role == kAXSplitGroupRole && (selection?.length ?? 0) == 0
        var match: String?
        var prefix: Int?
        if let write, write.ref == ref, let start = write.offset, let end = offset {
            let length = end - start
            if length <= 0 || length > write.text.utf16.count * 2 {
                match = "mismatch"
            } else if let actual = read(CFRange(location: start, length: length)) {
                func normalized(_ text: String) -> String {
                    text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
                        .replacingOccurrences(of: "\u{2028}", with: "\n")
                }
                let expected = normalized(write.text)
                let added = normalized(actual)
                if expected == added {
                    match = "full"
                } else if !added.isEmpty && expected.hasPrefix(added) {
                    match = "prefix"
                    prefix = write.text.prefix(added.count).utf16.count
                } else {
                    match = "mismatch"
                }
            }
        }
        return DocumentInspection(observation: DocumentObservation(
            ref: ref, bodyFocused: offset != nil || visual, empty: offset.map { $0 == 0 },
            writeMatch: match, prefixLength: prefix
        ), offset: offset, fieldID: fieldID)
    }
}

extension AXWindowInspector {
    fileprivate static func inspectDocument(
        pid: pid_t, windowID: CGWindowID?, write: (ref: String, offset: Int?, text: String)?,
        privateTitles: [String], activeDisplay: DisplayGeometry?
    ) -> DocumentInspection? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, messagingTimeoutSeconds)
        var aborted = false
        guard copyBoolAttribute(app, attribute: kAXFrontmostAttribute as CFString, aborted: &aborted) == true,
              let window = copyAXElementAttribute(app, attribute: kAXFocusedWindowAttribute as CFString, aborted: &aborted)
        else { return nil }
        if let windowID {
            guard let bounds = copyElementBounds(window, aborted: &aborted),
                  let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                    as? [[String: Any]],
                  SingleAppTarget.mainWindowID(pid: pid, bounds: bounds, windows: windows) == windowID else { return nil }
        }
        if let display = activeDisplay {
            let rect = CGRect(x: display.originX, y: display.originY, width: display.widthPoints, height: display.heightPoints)
            guard elementIntersectsDisplay(window, displayRect: rect) else { return nil }
        }
        let windowTitle = copyStringAttribute(window, attribute: kAXTitleAttribute as CFString, aborted: &aborted) ?? ""
        guard !aborted, !privateTitles.contains(where: windowTitle.localizedCaseInsensitiveContains) else { return nil }
        guard let focus = copyAXElementAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString, aborted: &aborted),
              belongsToTarget(focus, pid: pid),
              CFEqual(focus, window) || copyAXElementAttribute(focus, attribute: kAXWindowAttribute as CFString, aborted: &aborted) == window,
              let role = copyStringAttribute(focus, attribute: kAXRoleAttribute as CFString, aborted: &aborted),
              !isSecureTextField(focus, role: role, aborted: &aborted) else { return nil }
        let title = copyStringAttribute(focus, attribute: kAXTitleAttribute as CFString, aborted: &aborted)
        guard !sensitiveReference(referenceLabel(focus, title: title, aborted: &aborted)), !aborted else { return nil }
        let document = copyStringAttribute(window, attribute: kAXDocumentAttribute as CFString, aborted: &aborted)
        let fieldID = Int(bitPattern: CFHash(focus))
        let ref = DocumentInspection.reference(pid: pid, window: Int(bitPattern: CFHash(window)), focus: fieldID, document: document)
        var editable: DarwinBoolean = false
        var selection: CFRange?
        var count: Int?
        if role == kAXTextAreaRole {
            AXUIElementIsAttributeSettable(focus, kAXValueAttribute as CFString, &editable)
            count = copyRawAttribute(focus, attribute: kAXNumberOfCharactersAttribute as CFString, aborted: &aborted) as? Int
        }
        if role == kAXTextAreaRole || role == kAXSplitGroupRole {
            var range = CFRange()
            if let raw = copyRawAttribute(focus, attribute: kAXSelectedTextRangeAttribute as CFString, aborted: &aborted),
               CFGetTypeID(raw) == AXValueGetTypeID(),
               AXValueGetValue(unsafeDowncast(raw, to: AXValue.self), .cfRange, &range) {
                selection = range
            }
        }
        guard !aborted else { return nil }
        return DocumentInspection.evaluate(ref: ref, fieldID: fieldID, role: role, editable: editable.boolValue,
                                            count: count, selection: selection, write: write) { range in
            var requested = range
            var value: CFTypeRef?
            guard let parameter = AXValueCreate(.cfRange, &requested),
                  AXUIElementCopyParameterizedAttributeValue(focus, kAXStringForRangeParameterizedAttribute as CFString,
                                                            parameter, &value) == .success else { return nil }
            return value as? String
        }
    }
}
