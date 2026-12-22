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
/// - Forces `.darkAqua` appearance and backs content with a calibrated smoked-obsidian contrast scrim
///   so bright `.white` typography maintains WCAG AAA (`>= 7:1`) legibility even when floating directly
///   over pure-white (`#FFFFFF`) web pages under macOS 26 Tahoe's clear `NSGlassEffectView`.
/// - On macOS 26.0+ (unless `forceFallbackVisualEffect` is `true`), embeds the contrast scrim and
///   `contentView` inside native `NSGlassEffectView` to preserve Liquid Glass optical edge refraction.
/// - On macOS 14–15 (or when forced), renders `NSVisualEffectView` (`.hudWindow`, `.behindWindow`, `.active`)
///   with a sibling decoration view hosting the smoked scrim, tint wash, and dual-contrast perimeter keylines.
@MainActor
public final class ProgressiveGlassView: NSView {
    /// Deep smoked obsidian-slate base guaranteeing >= 7:1 primary/secondary and >= 4.5:1 placeholder
    /// contrast even over a 100% pure-white (`#FFFFFF`) browser background.
    public static let nativeGlassScrimAlpha: CGFloat = 0.85
    public static let fallbackGlassScrimAlpha: CGFloat = 0.78

    public private(set) var usesNativeGlassEffect: Bool
    public let contentView: NSView

    public var effectiveScrimAlpha: CGFloat {
        usesNativeGlassEffect ? Self.nativeGlassScrimAlpha : Self.fallbackGlassScrimAlpha
    }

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
    private var nativeGlassHostView: NSView?
    private var fallbackVisualEffectView: NSVisualEffectView?
    private var decorationView: FallbackGlassDecorationView?
    private var contrastScrimLayer: CALayer?
    private var tintOverlayLayer: CALayer?
    private var outerKeylineLayer: CALayer?
    private var innerSpecularBorderLayer: CALayer?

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

        let (decoration, scrim, tintOverlay, outerBorder, innerBorder) = Self.makeDecorationStack(
            bounds: bounds,
            cornerRadius: clampedRadius
        )
        self.decorationView = decoration
        self.contrastScrimLayer = scrim
        self.tintOverlayLayer = tintOverlay
        self.outerKeylineLayer = outerBorder
        self.innerSpecularBorderLayer = innerBorder

        if !forceFallbackVisualEffect, #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: bounds)
            glass.autoresizingMask = [.width, .height]
            glass.style = .regular
            glass.cornerRadius = clampedRadius
            glass.tintColor = tintColor

            let host = NSView(frame: bounds)
            host.autoresizingMask = [.width, .height]
            host.addSubview(decoration)
            host.addSubview(container)
            glass.contentView = host

            addSubview(glass)
            self.backingView = glass
            self.nativeGlassHostView = host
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

            addSubview(decoration)
            addSubview(container)

            self.backingView = vfx
            self.fallbackVisualEffectView = vfx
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
        nativeGlassHostView?.frame = bounds
        decorationView?.frame = bounds
        contentView.frame = bounds
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        contrastScrimLayer?.frame = bounds
        tintOverlayLayer?.frame = bounds
        outerKeylineLayer?.frame = bounds
        innerSpecularBorderLayer?.frame = bounds.insetBy(dx: 0.5, dy: 0.5)
        CATransaction.commit()
    }

    private static func makeDecorationStack(
        bounds: NSRect,
        cornerRadius: CGFloat
    ) -> (FallbackGlassDecorationView, CALayer, CALayer, CALayer, CALayer) {
        let decoration = FallbackGlassDecorationView(frame: bounds)
        decoration.autoresizingMask = [.width, .height]
        decoration.wantsLayer = true
        decoration.layer?.masksToBounds = true
        decoration.layer?.cornerRadius = cornerRadius
        decoration.layer?.cornerCurve = .continuous

        let scrim = CALayer()
        scrim.name = "skypilot.glassScrim"
        scrim.frame = bounds
        scrim.cornerRadius = cornerRadius
        scrim.cornerCurve = .continuous
        decoration.layer?.addSublayer(scrim)

        let tintOverlay = CALayer()
        tintOverlay.name = "skypilot.glassTint"
        tintOverlay.frame = bounds
        tintOverlay.cornerRadius = cornerRadius
        tintOverlay.cornerCurve = .continuous
        decoration.layer?.addSublayer(tintOverlay)

        let outerBorder = CALayer()
        outerBorder.name = "skypilot.glassOuterBorder"
        outerBorder.frame = bounds
        outerBorder.cornerRadius = cornerRadius
        outerBorder.cornerCurve = .continuous
        outerBorder.borderWidth = 1.0
        outerBorder.zPosition = 99
        decoration.layer?.addSublayer(outerBorder)

        let innerBorder = CALayer()
        innerBorder.name = "skypilot.glassBorder"
        innerBorder.frame = bounds.insetBy(dx: 0.5, dy: 0.5)
        innerBorder.cornerRadius = max(0, cornerRadius - 0.5)
        innerBorder.cornerCurve = .continuous
        innerBorder.borderWidth = 1.0
        innerBorder.zPosition = 100
        decoration.layer?.addSublayer(innerBorder)

        return (decoration, scrim, tintOverlay, outerBorder, innerBorder)
    }

    private func applyAppearance() {
        let clampedRadius = cornerRadius.isFinite ? max(0, cornerRadius) : 18.0
        if usesNativeGlassEffect, #available(macOS 26.0, *), let glass = backingView as? NSGlassEffectView {
            glass.cornerRadius = clampedRadius
            glass.tintColor = tintColor
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        if let vfx = fallbackVisualEffectView {
            vfx.layer?.cornerRadius = clampedRadius
            vfx.layer?.cornerCurve = .continuous
        }

        decorationView?.layer?.cornerRadius = clampedRadius
        decorationView?.layer?.cornerCurve = .continuous

        let scrimAlpha = effectiveScrimAlpha
        contrastScrimLayer?.cornerRadius = clampedRadius
        contrastScrimLayer?.cornerCurve = .continuous
        contrastScrimLayer?.backgroundColor = NSColor(
            srgbRed: 0.055,
            green: 0.072,
            blue: 0.115,
            alpha: scrimAlpha
        ).cgColor

        tintOverlayLayer?.cornerRadius = clampedRadius
        tintOverlayLayer?.cornerCurve = .continuous
        if let tintColor {
            let effectiveAlpha = min(max(tintColor.alphaComponent, 0.10), 0.24)
            tintOverlayLayer?.backgroundColor = tintColor.withAlphaComponent(effectiveAlpha).cgColor
        } else {
            tintOverlayLayer?.backgroundColor = NSColor(
                srgbRed: 0.08,
                green: 0.12,
                blue: 0.22,
                alpha: 0.12
            ).cgColor
        }

        outerKeylineLayer?.cornerRadius = clampedRadius
        outerKeylineLayer?.cornerCurve = .continuous
        outerKeylineLayer?.borderColor = NSColor.black.withAlphaComponent(0.32).cgColor

        innerSpecularBorderLayer?.cornerRadius = max(0, clampedRadius - 0.5)
        innerSpecularBorderLayer?.cornerCurve = .continuous
        innerSpecularBorderLayer?.borderColor = NSColor.white.withAlphaComponent(0.20).cgColor

        CATransaction.commit()
    }
}
