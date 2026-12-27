import AppKit
import CoreGraphics
import QuartzCore

public enum ConfirmationOutcome: Sendable, Equatable {
    case approved
    case rejected
    case timedOut
}

/// Floating non-activating panel rendering SkyPilot's independent vector AI pointer,
/// `TapBurst` click ripples, and interactive `ConfirmPill` high-risk approval banners.
/// Excluded from `ScreenCaptureKit` via `sharingType = .none` and `excludedWindowID`.
@MainActor
public final class AgentCursorPanel: NSPanel {
    private static let cursorPaddingRadius: CGFloat = 48
    private static let confirmPillSize = CGSize(width: 280, height: 96)
    private static let confirmScreenMargin: CGFloat = 8
    private static let confirmCursorOffset = CGPoint(x: 24, y: 20)

    public var excludedWindowID: CGWindowID? {
        windowNumber > 0 ? CGWindowID(windowNumber) : nil
    }

    public private(set) var currentCursorCGPoint: CGPoint = .zero
    public private(set) var currentAngleDegrees: Double = 0
    public private(set) var isCursorPressed: Bool = false
    public private(set) var tapBurstGeneration: Int = 0

    public var activeConfirmationID: String? {
        activeConfirmation?.confirmId
    }

    /// Screen-clamped CoreGraphics global top-left frame of the active `ConfirmPill`, or `nil` when inactive.
    public var activeConfirmPillScreenFrame: CGRect? {
        activeConfirmation?.pillCGRect
    }

    private struct ActiveConfirmation {
        let confirmId: String
        let pillCGRect: CGRect
        let primaryScreenHeight: CGFloat?
        let onOutcome: @MainActor @Sendable (ConfirmationOutcome) -> Void
        let timeoutTask: Task<Void, Never>
        let countdownTimerTask: Task<Void, Never>
        let pillView: ProgressiveGlassView
    }

    private let cursorCanvasView: AgentCursorCanvasView
    private var activeConfirmation: ActiveConfirmation?
    private var localKeyMonitor: Any?
    private var globalKeyMonitor: Any?

    public init(allowScreenRecording: Bool = false) {
        _ = NSApplication.shared
        let initialSize = NSSize(
            width: Self.cursorPaddingRadius * 2,
            height: Self.cursorPaddingRadius * 2
        )
        let initialRect = NSRect(origin: .zero, size: initialSize)
        let canvas = AgentCursorCanvasView(
            frame: initialRect,
            hotspot: CGPoint(x: Self.cursorPaddingRadius, y: Self.cursorPaddingRadius)
        )

        self.cursorCanvasView = canvas

        super.init(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        self.isOpaque = false
        self.backgroundColor = .clear
        self.hasShadow = false
        self.ignoresMouseEvents = true
        self.level = .screenSaver
        self.sharingType = allowScreenRecording ? .readOnly : .none
        self.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .stationary,
            .ignoresCycle
        ]
        self.isReleasedWhenClosed = false
        self.hidesOnDeactivate = false
        self.isMovable = false
        self.contentView = canvas
    }

    public override var canBecomeKey: Bool {
        activeConfirmation != nil
    }

    public override var canBecomeMain: Bool {
        false
    }

    public override func close() {
        // Deterministically reject any active confirmation so awaiting callers never leak.
        resolveActiveConfirmation(approved: false)
        super.close()
    }

    /// Moves and rotates the vector AI cursor smoothly and spawns a `TapBurst` expanding ring ripple
    /// when `isPressed` transitions `false -> true`. If a `ConfirmPill` is currently active, keeps the
    /// pill anchored at its screen-clamped position while expanding/shifting the union panel frame.
    public func updateCursor(
        cgPoint: CGPoint,
        angleDegrees: Double,
        isPressed: Bool,
        primaryScreenHeight: CGFloat? = nil
    ) {
        cursorCanvasView.setCursorVisible(true)
        let wasPressed = self.isCursorPressed
        self.currentCursorCGPoint = sanitizePoint(cgPoint)
        self.currentAngleDegrees = angleDegrees.isFinite ? angleDegrees : 0
        self.isCursorPressed = isPressed

        updatePanelGeometryLayout(
            primaryScreenHeight: primaryScreenHeight ?? activeConfirmation?.primaryScreenHeight
        )
        cursorCanvasView.updateCursorAppearance(
            angleDegrees: self.currentAngleDegrees,
            isPressed: isPressed
        )

        if !wasPressed && isPressed {
            tapBurstGeneration += 1
            cursorCanvasView.spawnTapBurst()
        }
    }

    /// Animate only the two arrow layers. Keep the model point and the executor's next path untouched.
    public func returnCursor(to orb: CGPoint?, in screen: CGRect, reduceMotion: Bool) {
        guard activeConfirmation == nil, !isCursorPressed else { return }
        if reduceMotion {
            dismissCursor()
            return
        }
        let start = CGPoint(x: frame.midX, y: frame.midY)
        var destination: CGPoint?
        if let orb, screen.contains(start), screen.contains(orb),
           hypot(orb.x - start.x, orb.y - start.y) <= min(640, screen.width * 0.55) {
            let area = frame.union(frame.offsetBy(dx: orb.x - start.x, dy: orb.y - start.y))
            setFrame(area, display: false)
            cursorCanvasView.updateHotspot(CGPoint(x: start.x - area.minX, y: area.maxY - start.y))
            destination = CGPoint(x: orb.x - area.minX, y: area.maxY - orb.y)
        }
        cursorCanvasView.returnCursor(to: destination)
    }

    public func cancelReturn() {
        if cursorCanvasView.isReturning { cursorCanvasView.setCursorVisible(false) }
    }

    public func dismissCursor() {
        guard activeConfirmation == nil else { return }
        cursorCanvasView.setCursorVisible(false)
    }

    /// Presents an interactive `ConfirmPill` next to the AI cursor (`Tab` / Approve button to approve,
    /// `Esc` / Cancel button to reject), clamping within display bounds and temporarily enabling mouse
    /// interaction until resolved, cancelled, superseded, or timed out.
    public func presentConfirmation(
        confirmId: String,
        cgPoint: CGPoint,
        title: String,
        timeoutMs: Int,
        primaryScreenHeight: CGFloat? = nil,
        onDecision: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        presentConfirmation(
            confirmId: confirmId,
            cgPoint: cgPoint,
            title: title,
            displayTimeoutMs: timeoutMs,
            timeoutMs: timeoutMs,
            primaryScreenHeight: primaryScreenHeight
        ) { outcome in
            onDecision(outcome == .approved)
        }
    }

    /// Presents an interactive `ConfirmPill` distinguishing user `.approved`, user `.rejected`,
    /// and local `.timedOut` outcomes, making the `.nonactivatingPanel` key so `Tab`/`Esc` are
    /// consumed locally without leaking to the background target application.
    public func presentConfirmation(
        confirmId: String,
        cgPoint: CGPoint,
        title: String,
        displayTimeoutMs: Int? = nil,
        timeoutMs: Int,
        primaryScreenHeight: CGFloat? = nil,
        onOutcome: @escaping @MainActor @Sendable (ConfirmationOutcome) -> Void
    ) {
        // Deterministically resolve any superseded confirmation with `.rejected` before installing the new pill.
        if activeConfirmation != nil {
            resolveActiveConfirmation(outcome: .rejected)
        }

        cursorCanvasView.setCursorVisible(true)
        let safeAnchor = sanitizePoint(cgPoint)
        self.currentCursorCGPoint = safeAnchor
        let clampedPillCGRect = computeClampedPillCGRect(
            anchorCGPoint: safeAnchor,
            primaryScreenHeight: primaryScreenHeight
        )

        let clampedTimeoutMs = max(1, timeoutMs)
        let clampedDisplayMs = max(1, displayTimeoutMs ?? clampedTimeoutMs)
        let pill = ProgressiveGlassView(
            frame: NSRect(origin: .zero, size: Self.confirmPillSize),
            cornerRadius: 16,
            tintColor: NSColor(srgbRed: 0.08, green: 0.45, blue: 0.95, alpha: 0.25),
            forceFallbackVisualEffect: true
        )

        let titleFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
        let titleAttr = SFSymbolLabelParser.buildAttributedString(
            title,
            font: titleFont,
            color: .white
        )
        let titleLabel = NSTextField(labelWithAttributedString: titleAttr)
        titleLabel.frame = NSRect(x: 14, y: 54, width: 252, height: 26)
        titleLabel.lineBreakMode = .byTruncatingTail
        pill.contentView.addSubview(titleLabel)

        let countdownLabel = NSTextField(labelWithString: Self.formatRemaining(ms: clampedDisplayMs))
        countdownLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        countdownLabel.textColor = NSColor.white.withAlphaComponent(0.72)
        countdownLabel.frame = NSRect(x: 14, y: 16, width: 64, height: 20)
        pill.contentView.addSubview(countdownLabel)

        let cancelButton = NSButton(
            title: "Esc Cancel",
            target: self,
            action: #selector(handleRejectButtonClicked)
        )
        cancelButton.bezelStyle = .rounded
        cancelButton.frame = NSRect(x: 84, y: 12, width: 90, height: 28)
        pill.contentView.addSubview(cancelButton)

        let approveButton = NSButton(
            title: "Tab Allow",
            target: self,
            action: #selector(handleApproveButtonClicked)
        )
        approveButton.bezelStyle = .rounded
        approveButton.keyEquivalent = "\t"
        approveButton.frame = NSRect(x: 178, y: 12, width: 90, height: 28)
        pill.contentView.addSubview(approveButton)

        cursorCanvasView.addSubview(pill)
        cursorCanvasView.activePillView = pill
        self.ignoresMouseEvents = false

        let displayDeadline = ContinuousClock.now + .milliseconds(clampedDisplayMs)

        let timeoutTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(clampedTimeoutMs), clock: .continuous)
            } catch {
                return
            }
            guard !Task.isCancelled,
                  let self,
                  self.activeConfirmation?.confirmId == confirmId
            else {
                return
            }
            self.resolveActiveConfirmation(outcome: .timedOut)
        }

        let countdownTimerTask = Task { @MainActor [weak self, weak countdownLabel] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .milliseconds(100), clock: .continuous)
                } catch {
                    return
                }
                guard !Task.isCancelled,
                      let self,
                      self.activeConfirmation?.confirmId == confirmId,
                      let countdownLabel
                else {
                    return
                }
                let remaining = ContinuousClock.now.duration(to: displayDeadline)
                let remainingMs = max(
                    0,
                    Int(remaining.components.seconds * 1_000)
                        + Int(remaining.components.attoseconds / 1_000_000_000_000_000)
                )
                countdownLabel.stringValue = Self.formatRemaining(ms: remainingMs)
            }
        }

        self.activeConfirmation = ActiveConfirmation(
            confirmId: confirmId,
            pillCGRect: clampedPillCGRect,
            primaryScreenHeight: primaryScreenHeight,
            onOutcome: onOutcome,
            timeoutTask: timeoutTask,
            countdownTimerTask: countdownTimerTask,
            pillView: pill
        )

        installConfirmationKeyMonitors()
        updatePanelGeometryLayout(primaryScreenHeight: primaryScreenHeight)
        if isVisible {
            makeKey()
        }
    }

    /// Cancels an active confirmation pill silently (for explicit external abort) without emitting `onDecision`.
    /// If `confirmId` is non-nil and does not match the currently active confirmation, this is a no-op.
    public func cancelConfirmation(confirmId: String? = nil) {
        guard let active = activeConfirmation else {
            removeConfirmationKeyMonitors()
            cursorCanvasView.activePillView = nil
            self.ignoresMouseEvents = true
            return
        }
        if let confirmId, active.confirmId != confirmId {
            return
        }

        let prevScreenHeight = active.primaryScreenHeight
        teardownActiveConfirmationState(active)
        updatePanelGeometryLayout(primaryScreenHeight: prevScreenHeight)
    }

    /// Resolves the active confirmation ONLY if `activeConfirmation?.confirmId == confirmId`,
    /// invoking `onDecision(approved)` deterministically once.
    public func resolveConfirmation(confirmId: String, approved: Bool) {
        guard let active = activeConfirmation, active.confirmId == confirmId else {
            return
        }
        resolveActiveConfirmation(approved: approved)
    }

    /// Resolves the currently active confirmation (`Tab` / Allow = `true`, `Esc` / Cancel = `false`)
    /// idempotently once, cancelling the pending timeout `Task`, removing key monitors, and restoring click-through mode.
    public func resolveActiveConfirmation(approved: Bool) {
        resolveActiveConfirmation(outcome: approved ? .approved : .rejected)
    }

    public func resolveActiveConfirmation(outcome: ConfirmationOutcome) {
        guard let active = activeConfirmation else {
            return
        }

        let prevScreenHeight = active.primaryScreenHeight
        teardownActiveConfirmationState(active)
        updatePanelGeometryLayout(primaryScreenHeight: prevScreenHeight)

        active.onOutcome(outcome)
    }

    /// Deterministically triggers a `.timedOut` outcome on the active confirmation (for headless testing).
    public func expireActiveConfirmationForTesting() {
        resolveActiveConfirmation(outcome: .timedOut)
    }

    /// Processes a confirmation shortcut keycode (`48` = unmodified `Tab`, `53` = unmodified `Esc`).
    /// Returns `true` if consumed by an active confirmation.
    @discardableResult
    public func handleConfirmationShortcut(
        keyCode: UInt16,
        modifierFlags: NSEvent.ModifierFlags
    ) -> Bool {
        guard activeConfirmation != nil else {
            return false
        }
        let blockingModifiers: NSEvent.ModifierFlags = [.command, .option, .control, .shift]
        guard modifierFlags.intersection(blockingModifiers).isEmpty else {
            return false
        }

        switch keyCode {
        case 48: // Unmodified Tab -> Approve
            resolveActiveConfirmation(approved: true)
            return true
        case 53: // Unmodified Escape -> Reject
            resolveActiveConfirmation(approved: false)
            return true
        default:
            return false
        }
    }

    public override func keyDown(with event: NSEvent) {
        if handleConfirmationShortcut(keyCode: event.keyCode, modifierFlags: event.modifierFlags) {
            return
        }
        super.keyDown(with: event)
    }

    @objc private func handleApproveButtonClicked() {
        resolveActiveConfirmation(approved: true)
    }

    @objc private func handleRejectButtonClicked() {
        resolveActiveConfirmation(approved: false)
    }

    // MARK: - Key Monitors & Screen-Edge Clamping Layout

    private func teardownActiveConfirmationState(_ active: ActiveConfirmation) {
        self.activeConfirmation = nil
        removeConfirmationKeyMonitors()
        active.timeoutTask.cancel()
        active.countdownTimerTask.cancel()
        if cursorCanvasView.activePillView === active.pillView {
            cursorCanvasView.activePillView = nil
        }
        active.pillView.removeFromSuperview()
        self.ignoresMouseEvents = true
        if isKeyWindow {
            resignKey()
        }
    }

    private func installConfirmationKeyMonitors() {
        removeConfirmationKeyMonitors()

        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let keyCode = event.keyCode
            let modifiers = event.modifierFlags
            if Thread.isMainThread {
                let consumed = MainActor.assumeIsolated {
                    self?.handleConfirmationShortcut(keyCode: keyCode, modifierFlags: modifiers) ?? false
                }
                return consumed ? nil : event
            } else {
                Task { @MainActor [weak self] in
                    _ = self?.handleConfirmationShortcut(keyCode: keyCode, modifierFlags: modifiers)
                }
                return event
            }
        }

        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let keyCode = event.keyCode
            let modifiers = event.modifierFlags
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    _ = self?.handleConfirmationShortcut(keyCode: keyCode, modifierFlags: modifiers)
                }
            } else {
                Task { @MainActor [weak self] in
                    _ = self?.handleConfirmationShortcut(keyCode: keyCode, modifierFlags: modifiers)
                }
            }
        }
    }

    private func removeConfirmationKeyMonitors() {
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
        if let globalKeyMonitor {
            NSEvent.removeMonitor(globalKeyMonitor)
            self.globalKeyMonitor = nil
        }
    }

    private func computeClampedPillCGRect(
        anchorCGPoint: CGPoint,
        primaryScreenHeight: CGFloat?
    ) -> CGRect {
        let displayCG = resolveTargetDisplayCGRect(
            for: anchorCGPoint,
            primaryScreenHeight: primaryScreenHeight
        )
        let pillW = Self.confirmPillSize.width
        let pillH = Self.confirmPillSize.height
        let margin = Self.confirmScreenMargin

        // Prefer placing pill to the right of cursor; flip to left if near right screen edge
        var x = anchorCGPoint.x + Self.confirmCursorOffset.x
        if x + pillW > displayCG.maxX - margin {
            x = anchorCGPoint.x - Self.confirmCursorOffset.x - pillW
        }

        // Prefer placing pill slightly below/beside cursor; flip above cursor if near bottom screen edge
        var y = anchorCGPoint.y - 28
        if y + pillH > displayCG.maxY - margin {
            y = anchorCGPoint.y - Self.confirmCursorOffset.y - pillH
        }

        let minX = displayCG.minX + margin
        let maxX = max(minX, displayCG.maxX - margin - pillW)
        let minY = displayCG.minY + margin
        let maxY = max(minY, displayCG.maxY - margin - pillH)

        let clampedX = min(max(x, minX), maxX)
        let clampedY = min(max(y, minY), maxY)
        return CGRect(x: clampedX, y: clampedY, width: pillW, height: pillH)
    }

    private func resolveTargetDisplayCGRect(
        for cgPoint: CGPoint,
        primaryScreenHeight: CGFloat?
    ) -> CGRect {
        let resolvedPrimaryH = OverlayCoordinateSpace.resolvedPrimaryScreenHeight(primaryScreenHeight)

        // If an explicit synthetic primaryScreenHeight was passed (e.g., 900 in unit tests) that differs
        // from the host machine's physical primary NSScreen height, use deterministic 16:10 bounds.
        if let explicitH = primaryScreenHeight,
           explicitH.isFinite,
           explicitH > 0,
           let hostPrimaryH = NSScreen.screens.first?.frame.height,
           abs(hostPrimaryH - explicitH) >= 1.0 {
            let syntheticWidth = max(1440, round(explicitH * 1.6))
            return CGRect(x: 0, y: 0, width: syntheticWidth, height: explicitH)
        }

        let screens = NSScreen.screens
        guard !screens.isEmpty else {
            return CGRect(x: 0, y: 0, width: max(1440, round(resolvedPrimaryH * 1.6)), height: resolvedPrimaryH)
        }

        let cgScreenRects = screens.map { screen -> CGRect in
            let f = screen.frame
            return CGRect(
                x: f.minX,
                y: resolvedPrimaryH - f.maxY,
                width: f.width,
                height: f.height
            )
        }

        if let containing = cgScreenRects.first(where: { $0.contains(cgPoint) }) {
            return containing
        }

        // Fall back to the nearest screen in CG space when cgPoint lies slightly outside display bounds.
        return cgScreenRects.min(by: { distanceSquared(from: cgPoint, to: $0) < distanceSquared(from: cgPoint, to: $1) })
            ?? CGRect(x: 0, y: 0, width: 1440, height: resolvedPrimaryH)
    }

    private func updatePanelGeometryLayout(primaryScreenHeight: CGFloat?) {
        let screenHeight = OverlayCoordinateSpace.resolvedPrimaryScreenHeight(primaryScreenHeight)
        let r = Self.cursorPaddingRadius
        let cursorBoxCG = CGRect(
            x: currentCursorCGPoint.x - r,
            y: currentCursorCGPoint.y - r,
            width: r * 2,
            height: r * 2
        )

        let unionCG: CGRect
        if let active = activeConfirmation {
            unionCG = cursorBoxCG.union(active.pillCGRect)
        } else {
            unionCG = cursorBoxCG
        }

        let appKitFrame = OverlayCoordinateSpace.cgRectToAppKitGlobal(
            unionCG,
            primaryScreenHeight: screenHeight
        )
        setFrame(appKitFrame, display: true)

        cursorCanvasView.frame = NSRect(origin: .zero, size: unionCG.size)
        let localHotspot = CGPoint(
            x: currentCursorCGPoint.x - unionCG.minX,
            y: currentCursorCGPoint.y - unionCG.minY
        )
        cursorCanvasView.updateHotspot(localHotspot)

        if let active = activeConfirmation {
            active.pillView.frame = NSRect(
                x: active.pillCGRect.minX - unionCG.minX,
                y: active.pillCGRect.minY - unionCG.minY,
                width: active.pillCGRect.width,
                height: active.pillCGRect.height
            )
        }
    }

    private func sanitizePoint(_ point: CGPoint) -> CGPoint {
        CGPoint(
            x: point.x.isFinite ? point.x : 0,
            y: point.y.isFinite ? point.y : 0
        )
    }

    private func distanceSquared(from point: CGPoint, to rect: CGRect) -> CGFloat {
        let clampedX = min(max(point.x, rect.minX), rect.maxX)
        let clampedY = min(max(point.y, rect.minY), rect.maxY)
        let dx = point.x - clampedX
        let dy = point.y - clampedY
        return dx * dx + dy * dy
    }

    private static func formatRemaining(ms: Int) -> String {
        let seconds = Double(max(0, ms)) / 1000.0
        return String(format: "%.1fs", seconds)
    }
}

// MARK: - Vector AI Cursor & TapBurst Canvas View

@MainActor
private final class AgentCursorCanvasView: NSView {
    private(set) var hotspot: CGPoint
    weak var activePillView: NSView?

    private let cursorShapeLayer = CAShapeLayer()
    private let cursorGlowLayer = CAShapeLayer()
    private var tapEnds: CFTimeInterval = 0

    override var isFlipped: Bool {
        true
    }

    init(frame frameRect: NSRect, hotspot: CGPoint) {
        self.hotspot = hotspot
        super.init(frame: frameRect)
        self.wantsLayer = true
        self.layer?.masksToBounds = false
        setupCursorLayers()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    /// Click-through hit-testing: returns a target view ONLY inside `activePillView.frame`
    /// so cursor arrow and `TapBurst` ripple pixels never block underlying desktop clicks.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let localPoint = superview != nil ? convert(point, from: superview) : point
        guard bounds.contains(localPoint),
              let pillView = activePillView,
              !pillView.isHidden,
              pillView.frame.contains(localPoint)
        else {
            return nil
        }
        return pillView.hitTest(localPoint)
    }

    func updateHotspot(_ newHotspot: CGPoint) {
        guard hotspot != newHotspot else { return }
        hotspot = newHotspot
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorGlowLayer.position = newHotspot
        cursorShapeLayer.position = newHotspot
        for ring in layer?.sublayers ?? [] where ring.animation(forKey: "tapBurst") != nil {
            ring.position = newHotspot
        }
        CATransaction.commit()
    }

    var isReturning: Bool { cursorShapeLayer.animation(forKey: "cursorReturn") != nil }

    func setCursorVisible(_ visible: Bool) {
        if visible && cursorShapeLayer.opacity == 1 { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for arrow in [cursorShapeLayer, cursorGlowLayer] {
            arrow.removeAnimation(forKey: "cursorReturn")
            arrow.opacity = visible ? 1 : 0
        }
        CATransaction.commit()
    }

    func returnCursor(to destination: CGPoint?) {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        var animations = [fade]
        if let destination {
            let move = CABasicAnimation(keyPath: "position")
            move.fromValue = hotspot
            move.toValue = destination
            let shrink = CABasicAnimation(keyPath: "transform.scale")
            shrink.fromValue = 1
            shrink.toValue = 0.18
            animations += [move, shrink]
        }
        let group = CAAnimationGroup()
        group.animations = animations
        group.duration = 0.22
        group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        group.beginTime = max(tapEnds, CACurrentMediaTime())
        group.fillMode = .backwards
        setCursorVisible(false)
        cursorShapeLayer.add(group, forKey: "cursorReturn")
        cursorGlowLayer.add(group, forKey: "cursorReturn")
    }

    func updateCursorAppearance(angleDegrees: Double, isPressed: Bool) {
        let radians = CGFloat(angleDegrees * .pi / 180.0)
        let scale: CGFloat = isPressed ? 0.88 : 1.0

        var transform = CATransform3DIdentity
        transform = CATransform3DRotate(transform, radians, 0, 0, 1)
        transform = CATransform3DScale(transform, scale, scale, 1)

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorShapeLayer.transform = transform
        cursorGlowLayer.transform = transform
        CATransaction.commit()
    }

    func spawnTapBurst() {
        guard let rootLayer = self.layer else { return }

        let ringLayer = CAShapeLayer()
        let radius: CGFloat = 28.0
        ringLayer.bounds = CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2)
        ringLayer.position = hotspot
        ringLayer.path = CGPath(
            ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2),
            transform: nil
        )
        ringLayer.fillColor = nil
        ringLayer.strokeColor = NSColor(srgbRed: 0.22, green: 0.72, blue: 1.0, alpha: 0.95).cgColor
        ringLayer.lineWidth = 2.5
        rootLayer.insertSublayer(ringLayer, below: cursorGlowLayer)

        let scaleAnim = CABasicAnimation(keyPath: "transform.scale")
        scaleAnim.fromValue = 0.18
        scaleAnim.toValue = 1.15

        let opacityAnim = CABasicAnimation(keyPath: "opacity")
        opacityAnim.fromValue = 0.95
        opacityAnim.toValue = 0.0

        let group = CAAnimationGroup()
        group.animations = [scaleAnim, opacityAnim]
        group.duration = 0.32
        tapEnds = CACurrentMediaTime() + group.duration
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        group.fillMode = .forwards
        group.isRemovedOnCompletion = false

        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak ringLayer] in
            ringLayer?.removeFromSuperlayer()
        }
        ringLayer.add(group, forKey: "tapBurst")
        CATransaction.commit()
    }

    private func setupCursorLayers() {
        let arrowPath = CGMutablePath()
        // Sleek directional AI co-pilot arrow with tip anchored at (0, 0)
        arrowPath.move(to: .zero)
        arrowPath.addLine(to: CGPoint(x: 0, y: 21))
        arrowPath.addLine(to: CGPoint(x: 5.8, y: 16.2))
        arrowPath.addLine(to: CGPoint(x: 9.8, y: 24.0))
        arrowPath.addLine(to: CGPoint(x: 13.2, y: 22.3))
        arrowPath.addLine(to: CGPoint(x: 9.2, y: 14.6))
        arrowPath.addLine(to: CGPoint(x: 16.2, y: 14.2))
        arrowPath.closeSubpath()

        cursorGlowLayer.position = hotspot
        cursorGlowLayer.path = arrowPath
        cursorGlowLayer.fillColor = NSColor(srgbRed: 0.08, green: 0.55, blue: 1.0, alpha: 0.32).cgColor
        cursorGlowLayer.strokeColor = NSColor(srgbRed: 0.25, green: 0.78, blue: 1.0, alpha: 0.45).cgColor
        cursorGlowLayer.lineWidth = 4.0
        cursorGlowLayer.lineJoin = .round

        cursorShapeLayer.position = hotspot
        cursorShapeLayer.path = arrowPath
        cursorShapeLayer.fillColor = NSColor(srgbRed: 0.12, green: 0.62, blue: 1.0, alpha: 0.98).cgColor
        cursorShapeLayer.strokeColor = NSColor.white.cgColor
        cursorShapeLayer.lineWidth = 1.6
        cursorShapeLayer.lineJoin = .round

        layer?.addSublayer(cursorGlowLayer)
        layer?.addSublayer(cursorShapeLayer)
    }
}
