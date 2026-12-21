import AppKit
import QuartzCore

/// Click-through decoration host stacked above `NSVisualEffectView` in fallback mode
/// so tint and `1px` specular border `CALayer`s never mutate `NSVisualEffectView`'s private layer tree.
@MainActor
private final class FallbackGlassDecorationView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

/// Progressive translucent glass container:
/// - Forces `.darkAqua` appearance so `.white` co-pilot typography stays high-contrast even when macOS is in Light Mode.
/// - On macOS 26.0+ (unless `forceFallbackVisualEffect` is `true`), embeds `contentView` inside native `NSGlassEffectView`.
/// - On macOS 14–15 (or when forced), renders `NSVisualEffectView` (`.hudWindow`, `.behindWindow`, `.active`)
///   with a dedicated sibling decoration view hosting a translucent tint wash and crisp `1px` specular inner rim `CALayer`.
@MainActor
public final class ProgressiveGlassView: NSView {
    public private(set) var usesNativeGlassEffect: Bool
    public let contentView: NSView

    public var cornerRadius: CGFloat {
        didSet {
            applyAppearance()
        }
    }

    public var tintColor: NSColor? {
        didSet {
            applyAppearance()
        }
    }

    private weak var backingView: NSView?
    private var fallbackVisualEffectView: NSVisualEffectView?
    private var fallbackDecorationView: FallbackGlassDecorationView?
    private var fallbackTintLayer: CALayer?
    private var fallbackSpecularBorderLayer: CALayer?

    public init(
        frame frameRect: NSRect = .zero,
        cornerRadius: CGFloat = 18.0,
        tintColor: NSColor? = nil,
        forceFallbackVisualEffect: Bool = false
    ) {
        let clampedRadius = cornerRadius.isFinite ? max(0, cornerRadius) : 18.0
        let container = NSView(frame: NSRect(origin: .zero, size: frameRect.size))
        container.autoresizingMask = [.width, .height]

        self.contentView = container
        self.cornerRadius = clampedRadius
        self.tintColor = tintColor
        self.usesNativeGlassEffect = false

        super.init(frame: frameRect)
        self.appearance = NSAppearance(named: .darkAqua)
        self.wantsLayer = true
        self.layer?.masksToBounds = false

        if !forceFallbackVisualEffect, #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: bounds)
            glass.autoresizingMask = [.width, .height]
            glass.style = .regular
            glass.cornerRadius = clampedRadius
            glass.tintColor = tintColor
            glass.contentView = container
            addSubview(glass)
            self.backingView = glass
            self.usesNativeGlassEffect = true
        } else {
            let vfx = NSVisualEffectView(frame: bounds)
            vfx.autoresizingMask = [.width, .height]
            vfx.material = .hudWindow
            vfx.blendingMode = .behindWindow
            vfx.state = .active
            vfx.wantsLayer = true
            vfx.layer?.cornerRadius = clampedRadius
            vfx.layer?.cornerCurve = .continuous
            vfx.layer?.masksToBounds = true
            addSubview(vfx)

            let decoration = FallbackGlassDecorationView(frame: bounds)
            decoration.autoresizingMask = [.width, .height]
            decoration.wantsLayer = true
            decoration.layer?.masksToBounds = true
            decoration.layer?.cornerRadius = clampedRadius
            decoration.layer?.cornerCurve = .continuous

            let tintOverlay = CALayer()
            tintOverlay.name = "skypilot.glassTint"
            tintOverlay.frame = decoration.bounds
            tintOverlay.cornerRadius = clampedRadius
            tintOverlay.cornerCurve = .continuous
            decoration.layer?.addSublayer(tintOverlay)

            let border = CALayer()
            border.name = "skypilot.glassBorder"
            border.frame = decoration.bounds
            border.cornerRadius = clampedRadius
            border.cornerCurve = .continuous
            border.borderWidth = 1.0
            border.borderColor = NSColor.white.withAlphaComponent(0.28).cgColor
            border.zPosition = 100
            decoration.layer?.addSublayer(border)

            addSubview(decoration)
            addSubview(container)

            self.backingView = vfx
            self.fallbackVisualEffectView = vfx
            self.fallbackDecorationView = decoration
            self.fallbackTintLayer = tintOverlay
            self.fallbackSpecularBorderLayer = border
            self.usesNativeGlassEffect = false
        }

        applyAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func layout() {
        super.layout()
        backingView?.frame = bounds
        fallbackDecorationView?.frame = bounds
        contentView.frame = bounds
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fallbackTintLayer?.frame = bounds
        fallbackSpecularBorderLayer?.frame = bounds
        CATransaction.commit()
    }

    private func applyAppearance() {
        let clampedRadius = cornerRadius.isFinite ? max(0, cornerRadius) : 18.0
        if usesNativeGlassEffect, #available(macOS 26.0, *), let glass = backingView as? NSGlassEffectView {
            glass.cornerRadius = clampedRadius
            glass.tintColor = tintColor
            return
        }

        guard let vfx = fallbackVisualEffectView else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        vfx.layer?.cornerRadius = clampedRadius
        vfx.layer?.cornerCurve = .continuous
        fallbackDecorationView?.layer?.cornerRadius = clampedRadius
        fallbackDecorationView?.layer?.cornerCurve = .continuous
        fallbackTintLayer?.cornerRadius = clampedRadius
        fallbackTintLayer?.cornerCurve = .continuous
        if let tintColor {
            let effectiveAlpha = min(max(tintColor.alphaComponent, 0.12), 0.30)
            fallbackTintLayer?.backgroundColor = tintColor.withAlphaComponent(effectiveAlpha).cgColor
        } else {
            fallbackTintLayer?.backgroundColor = NSColor.black.withAlphaComponent(0.18).cgColor
        }
        fallbackSpecularBorderLayer?.cornerRadius = clampedRadius
        fallbackSpecularBorderLayer?.cornerCurve = .continuous
        fallbackSpecularBorderLayer?.borderColor = NSColor.white.withAlphaComponent(0.28).cgColor
        CATransaction.commit()
    }
}
