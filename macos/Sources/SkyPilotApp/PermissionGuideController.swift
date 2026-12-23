import AppKit
import ApplicationServices
import SkyPilotOverlay

enum GuidedPermission: String {
    case accessibility = "Accessibility"
    case screenRecording = "Screen Recording"
}

struct PermissionGuideState {
    enum Action: Equatable {
        case guide(GuidedPermission), dismiss, restart
    }

    private(set) var pending: GuidedPermission?
    private(set) var awaitsScreenGrant = false
    private var restarting = false

    mutating func request(screen: Bool, accessibility: Bool, screenFirst: Bool = false) -> Action? {
        if restarting { return nil }
        if screen && awaitsScreenGrant { return observe(screen: screen, accessibility: accessibility) }
        awaitsScreenGrant = !screen
        let previous = pending
        if !screen && (screenFirst || accessibility) {
            pending = .screenRecording
        } else {
            pending = accessibility ? nil : .accessibility
        }
        if let pending { return .guide(pending) }
        return previous == nil ? nil : .dismiss
    }

    mutating func observe(screen: Bool, accessibility: Bool) -> Action? {
        if !screen && !restarting { awaitsScreenGrant = true }
        if awaitsScreenGrant && screen {
            awaitsScreenGrant = false
            restarting = true
            pending = nil
            return .restart
        }
        if pending == .accessibility && accessibility {
            return request(screen: screen, accessibility: true)
        }
        return nil
    }

    mutating func dismiss() {
        pending = nil
    }
}

@MainActor
final class PermissionGuideController {
    let accessory = SystemSettingsAccessoryWindow()
    let arrow = PermissionGuideArrowWindow()
    var onWindowsChanged: (() -> Void)?
    var onAccessibilityGranted: (() -> Void)?
    var onRestart: (() -> Void)?
    private var state = PermissionGuideState()
    private var timer: Timer?
    private var nextCheck: TimeInterval = 0

    static let restartScript = #"""
    OLD_PID=$1
    APP_BUNDLE=$2
    while kill -0 "$OLD_PID" 2>/dev/null; do sleep 0.1; done
    exec /usr/bin/open -g -a "$APP_BUNDLE" --args --after-tcc-restart
    """#

    init() {
        accessory.onDismiss = { [weak self] in
            self?.state.dismiss()
            self?.apply(.dismiss)
        }
    }

    func request() {
        observePermissions(requested: true)
    }

    func observePermissions(
        screen: Bool = CGPreflightScreenCaptureAccess(), accessibility: Bool = AXIsProcessTrusted(), requested: Bool = false
    ) {
        if accessibility { onAccessibilityGranted?() }
        let companion = Bundle.main.bundleIdentifier == SkyPilotMain.companionBundleID
        let action = requested
            ? state.request(screen: screen, accessibility: accessibility, screenFirst: companion)
            : state.observe(screen: screen, accessibility: accessibility)
        apply(action)
        if action == nil && state.pending == nil {
            if screen && accessibility {
                timer?.invalidate()
            } else if timer?.isValid != true {
                observe(every: 1)
            }
        }
    }

    private func apply(_ action: PermissionGuideState.Action?) {
        switch action {
        case .guide(let permission):
            accessory.titleLabel.stringValue = permission.rawValue
            let pane: String
            switch permission {
            case .accessibility:
                pane = "Privacy_Accessibility"
                _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            case .screenRecording:
                pane = "Privacy_ScreenCapture"
                _ = CGRequestScreenCaptureAccess()
            }
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
            observe(every: 0.10)
        case .dismiss:
            hideWindows()
            if state.awaitsScreenGrant || onAccessibilityGranted != nil {
                observe(every: 1)
            } else {
                timer?.invalidate()
            }
        case .restart:
            shutdown()
            if let onRestart {
                onRestart()
                return
            }
            let app = Bundle.main.bundleURL
            guard app.pathExtension == "app" else { return }
            do {
                _ = try Process.run(
                    URL(fileURLWithPath: "/bin/sh"),
                    arguments: ["-c", Self.restartScript, "SkyPilot", String(getpid()), app.path]
                )
                NSApp.terminate(nil)
            } catch {
                NSLog("SkyPilot could not schedule relaunch: \(error)")
            }
        case nil:
            break
        }
    }

    private func observe(every interval: TimeInterval) {
        timer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func update() {
        let now = ProcessInfo.processInfo.systemUptime
        if now >= nextCheck {
            nextCheck = now + 0.5
            observePermissions()
        }
        guard state.pending != nil else { return }
        let screens = NSScreen.screens
        guard let app = NSWorkspace.shared.frontmostApplication, Self.isSettings(app.bundleIdentifier),
              let primary = screens.first,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]],
              let settings = Self.settingsFrame(
                windows: windows, frontmostPID: app.processIdentifier, primaryHeight: primary.frame.maxY,
                bundleID: { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
              ),
              let placement = Self.layout(settings: settings, screens: screens.map(\.visibleFrame))
        else {
            hideWindows()
            return
        }
        if accessory.frame != placement.card { accessory.setFrame(placement.card, display: true) }
        if arrow.frame != placement.arrow { arrow.setFrame(placement.arrow, display: true) }
        arrow.point(right: placement.pointsRight)
        if !accessory.isVisible {
            accessory.orderFrontRegardless()
            arrow.orderFrontRegardless()
            onWindowsChanged?()
        }
    }

    private func hideWindows() {
        if accessory.isVisible {
            accessory.orderOut(nil)
            arrow.orderOut(nil)
            onWindowsChanged?()
        }
    }

    func shutdown() {
        timer?.invalidate()
        hideWindows()
    }

    private static func isSettings(_ identifier: String?) -> Bool {
        identifier == "com.apple.systemsettings" || identifier == "com.apple.systempreferences"
    }

    static func settingsFrame(
        windows: [[String: Any]], frontmostPID: pid_t, primaryHeight: CGFloat, bundleID: (pid_t) -> String?
    ) -> CGRect? {
        guard isSettings(bundleID(frontmostPID)) else { return nil }
        let frames = windows.compactMap { window -> CGRect? in
            guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == frontmostPID,
                  window[kCGWindowLayer as String] as? Int == 0,
                  let data = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: data) else { return nil }
            return CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
        }
        return frames.max { $0.width * $0.height < $1.width * $1.height }
    }

    static func layout(
        settings: CGRect, screens: [CGRect]
    ) -> (card: CGRect, arrow: CGRect, pointsRight: Bool)? {
        func area(_ screen: CGRect) -> CGFloat {
            let overlap = screen.intersection(settings)
            return overlap.width * overlap.height
        }
        guard let screen = screens.max(by: { area($0) < area($1) }), area(screen) > 0 else { return nil }
        let size = SystemSettingsAccessoryWindow.size
        let gap: CGFloat = 52
        let rightRoom = screen.maxX - settings.maxX
        let leftRoom = settings.minX - screen.minX
        let pointsRight = rightRoom < size.width + gap && leftRoom >= rightRoom
        let x = pointsRight ? max(screen.minX, settings.minX - gap - size.width)
            : min(screen.maxX - size.width, settings.maxX + gap)
        let y = min(max(settings.midY - size.height / 2, screen.minY), screen.maxY - size.height)
        let card = CGRect(origin: CGPoint(x: x, y: y), size: size)
        let arrow = CGRect(x: pointsRight ? card.maxX : card.minX - gap, y: card.midY - 20, width: gap, height: 40)
        return (card, arrow, pointsRight)
    }
}

@MainActor
final class DraggableApplicationView: NSView, NSDraggingSource {
    let applicationBundleURL = Bundle.main.bundleURL
    private let icon = NSImageView()
    var draggingItem: NSDraggingItem {
        let item = NSDraggingItem(pasteboardWriter: applicationBundleURL as NSURL)
        item.setDraggingFrame(icon.frame, contents: icon.image)
        return item
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
        layer?.cornerRadius = 11
        layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        layer?.borderWidth = 1
        icon.frame = CGRect(x: 10, y: 6, width: 32, height: 32)
        icon.image = NSWorkspace.shared.icon(forFile: applicationBundleURL.path)
        icon.imageScaling = .scaleProportionallyUpOrDown
        addSubview(icon)
        let name = NSTextField(labelWithString: "SkyPilot")
        name.font = .systemFont(ofSize: 14, weight: .medium)
        name.frame = CGRect(x: 50, y: 13, width: 140, height: 19)
        addSubview(name)
        let grip = NSImageView(image: NSImage(systemSymbolName: "line.3.horizontal", accessibilityDescription: "Drag")!)
        grip.frame = CGRect(x: frame.width - 30, y: 12, width: 18, height: 20)
        grip.contentTintColor = .secondaryLabelColor
        addSubview(grip)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }

    override func mouseDragged(with event: NSEvent) {
        beginDraggingSession(with: [draggingItem], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }
}

@MainActor
final class SystemSettingsAccessoryWindow: NSPanel {
    static let size = CGSize(width: 260, height: 156)
    let titleLabel = NSTextField(labelWithString: "")
    let row = DraggableApplicationView(frame: CGRect(x: 16, y: 16, width: 228, height: 44))
    var onDismiss: (() -> Void)?

    init() {
        let frame = CGRect(origin: .zero, size: Self.size)
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        configureGuidePanel()
        let glass = ProgressiveGlassView(frame: frame, cornerRadius: 19, forceFallbackVisualEffect: true)
        contentView = glass
        titleLabel.font = .systemFont(ofSize: 16, weight: .semibold)
        titleLabel.frame = CGRect(x: 16, y: 117, width: 208, height: 22)
        glass.contentView.addSubview(titleLabel)
        let instruction = NSTextField(wrappingLabelWithString: "Drag SkyPilot into the list, then turn on its switch.")
        instruction.font = .systemFont(ofSize: 13)
        instruction.textColor = .secondaryLabelColor
        instruction.frame = CGRect(x: 16, y: 70, width: 228, height: 40)
        glass.contentView.addSubview(instruction)
        glass.contentView.addSubview(row)
        let close = NSButton(
            image: NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Dismiss guide")!,
            target: self, action: #selector(dismissGuide)
        )
        close.frame = CGRect(x: 222, y: 116, width: 24, height: 24)
        close.isBordered = false
        close.contentTintColor = .secondaryLabelColor
        glass.contentView.addSubview(close)
    }

    @objc private func dismissGuide() { onDismiss?() }
}

@MainActor
final class PermissionGuideArrowWindow: NSPanel {
    private let arrow = NSImageView(frame: CGRect(x: 4, y: 2, width: 44, height: 36))
    private var pointsRight: Bool?

    init() {
        super.init(contentRect: CGRect(x: 0, y: 0, width: 52, height: 40),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        configureGuidePanel()
        ignoresMouseEvents = true
        arrow.wantsLayer = true
        arrow.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 27, weight: .heavy)
        arrow.contentTintColor = .systemTeal
        contentView?.addSubview(arrow)
    }

    func point(right: Bool) {
        guard pointsRight != right else { return }
        pointsRight = right
        arrow.image = NSImage(systemSymbolName: right ? "arrow.right" : "arrow.left", accessibilityDescription: nil)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let pulse = CABasicAnimation(keyPath: "transform.translation.x")
            pulse.fromValue = right ? -4 : 4
            pulse.toValue = right ? 4 : -4
            pulse.autoreverses = true
            pulse.duration = 0.55
            pulse.repeatCount = .infinity
            pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            arrow.layer?.add(pulse, forKey: "point")
        }
    }
}

private extension NSPanel {
    func configureGuidePanel() {
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = .statusBar
        sharingType = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    }
}
