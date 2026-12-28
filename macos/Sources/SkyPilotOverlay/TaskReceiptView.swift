import AppKit
import SkyPilotProtocol

enum TaskReceiptLayout {
    static func place(target: CGRect, size: CGSize, visible: CGRect, avoiding: [CGRect]) -> CGRect? {
        let safe = visible.insetBy(dx: 12, dy: 12)
        guard !target.isEmpty, visible.contains(target), size.width <= safe.width, size.height <= safe.height else { return nil }
        let x = min(max(safe.minX, target.midX - size.width / 2), safe.maxX - size.width)
        let y = min(max(safe.minY, target.midY - size.height / 2), safe.maxY - size.height)
        let origins = [
            CGPoint(x: x, y: target.maxY + 12), CGPoint(x: x, y: target.minY - 12 - size.height),
            CGPoint(x: target.maxX + 12, y: y), CGPoint(x: target.minX - 12 - size.width, y: y)
        ]
        return origins.map { CGRect(origin: $0, size: size) }.first { frame in
            safe.contains(frame) && !avoiding.contains { frame.insetBy(dx: -8, dy: -8).intersects($0) }
        }
    }
}

struct TaskReceiptLifetime {
    var remaining: TimeInterval
    private(set) var deadline: TimeInterval?

    mutating func resume(at now: TimeInterval) -> TimeInterval {
        deadline = now + remaining
        return remaining
    }

    mutating func pause(at now: TimeInterval) {
        if let deadline { remaining = max(0.6, deadline - now) }
        deadline = nil
    }
}

@MainActor
final class TaskReceiptButton: NSButton {
    var onFocus: ((Bool) -> Void)?
    var onDrag: ((NSEvent?) -> Void)?
    private(set) var dragID = UUID()
    private var press: (point: CGPoint, origin: CGPoint)?
    var isTrackingDrag: Bool { press != nil }

    func track(_ event: NSEvent?, moving card: NSView, within safe: CGRect, avoiding: [CGRect]) -> CGPoint? {
        guard let event, let parent = card.superview else { return nil }
        let point = parent.convert(event.locationInWindow, from: nil)
        switch event.type {
        case .leftMouseDown:
            press = (point, card.frame.origin)
        case .leftMouseDragged:
            guard let press else { return nil }
            let dx = point.x - press.point.x, dy = point.y - press.point.y
            guard hypot(dx, dy) > 3.5 || card.frame.origin != press.origin else { return point }
            let next = CGRect(x: min(max(press.origin.x + dx, safe.minX), safe.maxX - card.frame.width),
                              y: min(max(press.origin.y + dy, safe.minY), safe.maxY - card.frame.height),
                              width: card.frame.width, height: card.frame.height)
            guard !avoiding.contains(where: { next.intersects($0) }) else { return point }
            card.frame = next
            parent.needsDisplay = true
        case .leftMouseUp:
            press = nil
        default: return nil
        }
        return point
    }

    override func cancelOperation(_ sender: Any?) {
        guard isTrackingDrag else { return }
        press = nil
        dragID = UUID()
        onDrag?(nil)
    }

    override func setAccessibilityFocused(_ focused: Bool) {
        super.setAccessibilityFocused(focused)
        onFocus?(focused)
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty else { return }
        if let onDrag { onDrag(event) } else { super.mouseDown(with: event) }
    }

    override func mouseDragged(with event: NSEvent) { onDrag?(event) }
    override func mouseUp(with event: NSEvent) { onDrag?(event) }
}

/// The canvas hosts this transient view separately from the per-display drawing entries.
@MainActor
final class TaskReceiptView: NSView {
    let anchor: CGRect
    let card: ProgressiveGlassView
    let handle = TaskReceiptButton(frame: .zero)
    let closeButton = TaskReceiptButton(frame: .zero)
    private let safe: CGRect
    private let avoiding: [CGRect]
    private var hovered = false
    private var focused = false
    private var lifetime: TaskReceiptLifetime
    private var expiry: Task<Void, Never>?
    private var retiring = false
    var onDismiss: (() -> Void)?
    var onInteractionChanged: ((CGPoint?) -> Void)?

    override var isFlipped: Bool { true }
    var isTrackingDrag: Bool { handle.isTrackingDrag }
    var hitRects: [CGRect] {
        retiring ? [] : [handle, closeButton].map { convert($0.bounds, from: $0) }
    }

    init?(receipt: TaskReceipt, anchor: CGRect, bounds: CGRect, visible: CGRect, avoiding: [CGRect]) {
        let lines = receipt.text.split(separator: "\n", maxSplits: 1)
        guard let first = lines.first else { return nil }
        let title = NSTextField(labelWithString: String(first))
        title.font = .systemFont(ofSize: 13, weight: .medium)
        title.textColor = .white
        title.lineBreakMode = .byTruncatingTail
        var width = ceil(title.fittingSize.width) + 68
        func place(_ width: CGFloat, _ height: CGFloat) -> CGRect? {
            TaskReceiptLayout.place(target: anchor, size: CGSize(width: width, height: height), visible: visible, avoiding: avoiding)
        }
        let wrap = lines.count == 1 && width > 220
        let large = wrap ? place(268, 56) : (lines.count == 2 && width <= 268 ? place(max(156, width), 56) : nil)
        if large == nil && lines.count == 2 {
            title.stringValue = lines.joined(separator: "，")
            width = ceil(title.fittingSize.width) + 68
        }
        guard let frame = large ?? (width <= 220 ? place(width, 32) : nil) else { return nil }
        self.anchor = anchor
        self.safe = visible.insetBy(dx: 12, dy: 12)
        self.avoiding = avoiding
        self.lifetime = TaskReceiptLifetime(remaining: large == nil ? 2.8 : 4)
        self.card = ProgressiveGlassView(frame: frame, cornerRadius: 14, forceFallbackVisualEffect: true)
        super.init(frame: bounds)
        wantsLayer = true
        addSubview(card)
        let content = card.contentView
        if NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency || NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast {
            content.wantsLayer = true
            content.layer?.backgroundColor = NSColor(white: 0.09, alpha: 1).cgColor
        }
        if wrap && large != nil {
            title.lineBreakMode = .byWordWrapping
            title.maximumNumberOfLines = 2
            title.frame = CGRect(x: 34, y: 9, width: frame.width - 68, height: 38)
        } else {
            title.frame = CGRect(x: 34, y: large == nil ? 7 : 29, width: frame.width - 68, height: 18)
        }
        content.addSubview(title)
        if large != nil && !wrap {
            let detail = NSTextField(labelWithString: String(lines[1]))
            detail.font = .systemFont(ofSize: 12)
            detail.textColor = .white.withAlphaComponent(0.85)
            detail.frame = CGRect(x: 34, y: 9, width: frame.width - 68, height: 17)
            content.addSubview(detail)
        }
        for (button, x, symbol, label) in [(handle, CGFloat(3), "arrow.up.and.down.and.arrow.left.and.right", "拖动回执"),
                                          (closeButton, frame.width - 31, "xmark", "关闭回执")] {
            button.frame = CGRect(x: x, y: (frame.height - 28) / 2, width: 28, height: 28)
            button.isBordered = false
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
            button.imagePosition = .imageOnly
            button.contentTintColor = .white
            button.alphaValue = 0.65
            button.setAccessibilityLabel(label)
            button.onFocus = { [weak self] active in
                self?.focused = active
                self?.updateExpiry()
            }
            content.addSubview(button)
        }
        closeButton.target = self
        closeButton.action = #selector(closeReceipt)
        handle.onDrag = { [weak self] event in self?.drag(event) }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func present() {
        updateExpiry()
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.duration = 0.14
        layer?.add(fade, forKey: "appear")
        let vertical = card.frame.minY >= anchor.maxY || card.frame.maxY <= anchor.minY
        let move = CABasicAnimation(keyPath: vertical ? "transform.translation.y" : "transform.translation.x")
        move.fromValue = (vertical ? card.frame.midY > anchor.midY : card.frame.midX > anchor.midX) ? -4 : 4
        move.toValue = 0
        move.duration = fade.duration
        card.layer?.add(move, forKey: "appear")
    }

    func remove() {
        expiry?.cancel()
        onDismiss = nil
        onInteractionChanged = nil
        removeFromSuperview()
    }

    @objc private func closeReceipt() { onDismiss?() }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !retiring else { return nil }
        return [handle, closeButton].first { $0.bounds.contains($0.convert(point, from: superview)) }
    }

    func updateHover(_ point: CGPoint) {
        let inside = card.frame.contains(point)
        guard hovered != inside else { return }
        hovered = inside
        updateExpiry()
    }

    private func updateExpiry() {
        guard !retiring else { return }
        let paused = hovered || focused || isTrackingDrag
        handle.alphaValue = paused ? 1 : 0.65
        closeButton.alphaValue = handle.alphaValue
        if paused {
            expiry?.cancel()
            lifetime.pause(at: CACurrentMediaTime())
        } else if lifetime.deadline == nil {
            let delay = lifetime.resume(at: CACurrentMediaTime())
            expiry = Task { [weak self] in
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self else { return }
                self.retiring = true
                self.onInteractionChanged?(nil)
                if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                    await NSAnimationContext.runAnimationGroup { context in
                        context.duration = 0.11
                        self.animator().alphaValue = 0
                    }
                }
                if !Task.isCancelled { self.closeReceipt() }
            }
        }
    }

    private func drag(_ event: NSEvent?) {
        let point = handle.track(event, moving: card, within: safe, avoiding: [anchor] + avoiding)
        hovered = point.map(card.frame.contains) ?? false
        updateExpiry()
        onInteractionChanged?(point)
    }

    override func draw(_ dirtyRect: NSRect) {
        let frame = card.frame
        let dot: CGPoint
        if frame.minY >= anchor.maxY || frame.maxY <= anchor.minY {
            dot = CGPoint(x: anchor.midX, y: frame.minY >= anchor.maxY ? anchor.maxY + 6 : anchor.minY - 6)
        } else {
            dot = CGPoint(x: frame.minX >= anchor.maxX ? anchor.maxX + 6 : anchor.minX - 6, y: anchor.midY)
        }
        let end = CGPoint(x: min(max(frame.minX, dot.x), frame.maxX), y: min(max(frame.minY, dot.y), frame.maxY))
        let line = NSBezierPath()
        line.move(to: dot)
        line.line(to: end)
        if hypot(dot.x - end.x, dot.y - end.y) <= 80 && !avoiding.contains(where: { line.bounds.intersects($0) }) {
            NSColor.systemBlue.setStroke()
            line.lineWidth = 1.25
            line.stroke()
        }
        let mark = NSBezierPath(ovalIn: CGRect(x: dot.x - 3, y: dot.y - 3, width: 6, height: 6))
        NSColor.systemBlue.setFill()
        mark.fill()
        NSColor.white.withAlphaComponent(0.8).setStroke()
        mark.stroke()
    }
}
