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
/// - Forces `.darkAqua` appearance so light co-pilot typography stays high-contrast even when macOS is in Light Mode.
/// - On macOS 26.0+ (unless `forceFallbackVisualEffect` is `true`), embeds `contentView` inside native `NSGlassEffectView`
///   using high-opacity dark-blended `tintColor` without any unclipped dark `CALayer` that could bleed outside `SDFLayer`.
/// - When `forceFallbackVisualEffect` is `true` (used for high-contrast smoked-dark HUD capsules like `LauncherPanel`) or on
///   macOS 14–15, renders `NSVisualEffectView` (`.hudWindow`, `.behindWindow`, `.active`) masked by a stretchable 9-slice
///   rounded `maskImage` so WindowServer clips both the backdrop blur and window shadow cleanly with zero outer black border.
@MainActor
public final class ProgressiveGlassView: NSView {
    public static let nativeGlassScrimAlpha: CGFloat = 0.85
    public static let fallbackGlassScrimAlpha: CGFloat = 0.84

    public private(set) var usesNativeGlassEffect: Bool
    public let contentView: NSView

    public var effectiveScrimAlpha: CGFloat {
        usesNativeGlassEffect ? Self.nativeGlassScrimAlpha : Self.fallbackGlassScrimAlpha
    }

    public var cornerRadius: CGFloat {
        didSet {
            if abs(cornerRadius - oldValue) > 0.01 {
                applyAppearance()
            }
        }
    }

    public var tintColor: NSColor? {
        didSet {
            applyAppearance()
        }
    }

    private weak var backingView: NSView?
    private var fallbackVisualEffectView: NSVisualEffectView?
    private var decorationView: FallbackGlassDecorationView?
    private var contrastScrimLayer: CALayer?
    private var tintOverlayLayer: CALayer?
    private var innerSpecularBorderLayer: CALayer?
    private var lastAppliedMaskRadius: CGFloat = -1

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
        self.layer?.masksToBounds = true
        self.layer?.cornerRadius = clampedRadius
        self.layer?.cornerCurve = .circular

        if !forceFallbackVisualEffect, #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: bounds)
            glass.autoresizingMask = [.width, .height]
            glass.style = .regular
            glass.cornerRadius = clampedRadius
            glass.tintColor = Self.blendedDarkGlassTint(from: tintColor)
            glass.contentView = container
            addSubview(glass)
            self.backingView = glass
            self.usesNativeGlassEffect = true
        } else {
            let vfx = NSVisualEffectView(frame: bounds)
            vfx.autoresizingMask = [.width, .height]
            vfx.appearance = NSAppearance(named: .darkAqua)
            vfx.material = .hudWindow
            vfx.blendingMode = .behindWindow
            vfx.state = .active
            vfx.maskImage = Self.makeStretchableRoundedMaskImage(cornerRadius: clampedRadius)
            self.lastAppliedMaskRadius = clampedRadius
            addSubview(vfx)

            let (decoration, scrim, tintOverlay, innerBorder) = Self.makeDecorationStack(
                bounds: bounds,
                cornerRadius: clampedRadius
            )
            addSubview(decoration)
            addSubview(container)

            self.backingView = vfx
            self.fallbackVisualEffectView = vfx
            self.decorationView = decoration
            self.contrastScrimLayer = scrim
            self.tintOverlayLayer = tintOverlay
            self.innerSpecularBorderLayer = innerBorder
            self.usesNativeGlassEffect = false
        }

        applyAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }

    public override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        synchronizeFrames()
    }

    public override func layout() {
        super.layout()
        synchronizeFrames()
    }

    private func synchronizeFrames() {
        let currentBounds = bounds
        let effectiveRadius = effectiveClampedRadius(for: currentBounds.size)

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        self.layer?.cornerRadius = effectiveRadius
        self.layer?.cornerCurve = .circular

        backingView?.frame = currentBounds
        decorationView?.frame = currentBounds
        contentView.frame = currentBounds

        if usesNativeGlassEffect, #available(macOS 26.0, *), let glass = backingView as? NSGlassEffectView {
            glass.cornerRadius = effectiveRadius
        }

        if let vfx = fallbackVisualEffectView, abs(lastAppliedMaskRadius - effectiveRadius) > 0.25 {
            vfx.maskImage = Self.makeStretchableRoundedMaskImage(cornerRadius: effectiveRadius)
            lastAppliedMaskRadius = effectiveRadius
        }

        decorationView?.layer?.cornerRadius = effectiveRadius
        decorationView?.layer?.cornerCurve = .circular

        contrastScrimLayer?.frame = currentBounds
        contrastScrimLayer?.cornerRadius = effectiveRadius
        contrastScrimLayer?.cornerCurve = .circular

        tintOverlayLayer?.frame = currentBounds
        tintOverlayLayer?.cornerRadius = effectiveRadius
        tintOverlayLayer?.cornerCurve = .circular

        innerSpecularBorderLayer?.frame = currentBounds
        innerSpecularBorderLayer?.cornerRadius = effectiveRadius
        innerSpecularBorderLayer?.cornerCurve = .circular

        CATransaction.commit()
    }

    private func effectiveClampedRadius(for size: NSSize) -> CGFloat {
        let base = cornerRadius.isFinite ? max(0, cornerRadius) : 18.0
        guard size.width > 0, size.height > 0 else {
            return base
        }
        return min(base, floor(min(size.width, size.height) * 0.5))
    }

    private static func blendedDarkGlassTint(from tintColor: NSColor?) -> NSColor {
        let baseR: CGFloat = 0.055
        let baseG: CGFloat = 0.072
        let baseB: CGFloat = 0.115
        guard let srgb = tintColor?.usingColorSpace(.sRGB) else {
            return NSColor(srgbRed: baseR, green: baseG, blue: baseB, alpha: nativeGlassScrimAlpha)
        }
        let mix = min(max(srgb.alphaComponent, 0.12), 0.28)
        return NSColor(
            srgbRed: baseR * (1.0 - mix) + srgb.redComponent * mix,
            green: baseG * (1.0 - mix) + srgb.greenComponent * mix,
            blue: baseB * (1.0 - mix) + srgb.blueComponent * mix,
            alpha: nativeGlassScrimAlpha
        )
    }

    /// Creates a 9-slice stretchable alpha mask `NSImage` for `NSVisualEffectView.maskImage` so WindowServer
    /// clips both `.behindWindow` backdrop blur and transparent `NSPanel` shadow cleanly with zero dark corner bleed.
    private static func makeStretchableRoundedMaskImage(cornerRadius: CGFloat) -> NSImage {
        let r = max(2.0, round(cornerRadius))
        let edgeLength = r * 2.0 + 2.0
        let size = NSSize(width: edgeLength, height: edgeLength)
        let image = NSImage(size: size, flipped: false) { rect in
            NSColor.clear.setFill()
            rect.fill()
            NSColor.black.setFill()
            let path = NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r)
            path.fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
        image.resizingMode = .stretch
        return image
    }

    private static func makeDecorationStack(
        bounds: NSRect,
        cornerRadius: CGFloat
    ) -> (FallbackGlassDecorationView, CALayer, CALayer, CALayer) {
        let decoration = FallbackGlassDecorationView(frame: bounds)
        decoration.autoresizingMask = [.width, .height]
        decoration.wantsLayer = true
        decoration.layer?.masksToBounds = true
        decoration.layer?.cornerRadius = cornerRadius
        decoration.layer?.cornerCurve = .circular

        let scrim = CALayer()
        scrim.name = "skypilot.glassScrim"
        scrim.frame = bounds
        scrim.cornerRadius = cornerRadius
        scrim.cornerCurve = .circular
        decoration.layer?.addSublayer(scrim)

        let tintOverlay = CALayer()
        tintOverlay.name = "skypilot.glassTint"
        tintOverlay.frame = bounds
        tintOverlay.cornerRadius = cornerRadius
        tintOverlay.cornerCurve = .circular
        decoration.layer?.addSublayer(tintOverlay)

        let innerBorder = CALayer()
        innerBorder.name = "skypilot.glassBorder"
        innerBorder.frame = bounds
        innerBorder.cornerRadius = cornerRadius
        innerBorder.cornerCurve = .circular
        innerBorder.borderWidth = 1.0
        innerBorder.zPosition = 100
        decoration.layer?.addSublayer(innerBorder)

        return (decoration, scrim, tintOverlay, innerBorder)
    }

    private func applyAppearance() {
        let effectiveRadius = effectiveClampedRadius(for: bounds.size)
        if usesNativeGlassEffect, #available(macOS 26.0, *), let glass = backingView as? NSGlassEffectView {
            glass.cornerRadius = effectiveRadius
            glass.tintColor = Self.blendedDarkGlassTint(from: tintColor)
            self.layer?.cornerRadius = effectiveRadius
            return
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        self.layer?.cornerRadius = effectiveRadius
        self.layer?.cornerCurve = .circular

        if let vfx = fallbackVisualEffectView, abs(lastAppliedMaskRadius - effectiveRadius) > 0.25 {
            vfx.maskImage = Self.makeStretchableRoundedMaskImage(cornerRadius: effectiveRadius)
            lastAppliedMaskRadius = effectiveRadius
        }

        decorationView?.layer?.cornerRadius = effectiveRadius
        decorationView?.layer?.cornerCurve = .circular

        contrastScrimLayer?.cornerRadius = effectiveRadius
        contrastScrimLayer?.cornerCurve = .circular
        contrastScrimLayer?.backgroundColor = NSColor(
            srgbRed: 0.055,
            green: 0.072,
            blue: 0.115,
            alpha: Self.fallbackGlassScrimAlpha
        ).cgColor

        tintOverlayLayer?.cornerRadius = effectiveRadius
        tintOverlayLayer?.cornerCurve = .circular
        if let tintColor {
            let effectiveAlpha = min(max(tintColor.alphaComponent, 0.10), 0.22)
            tintOverlayLayer?.backgroundColor = tintColor.withAlphaComponent(effectiveAlpha).cgColor
        } else {
            tintOverlayLayer?.backgroundColor = NSColor(
                srgbRed: 0.08,
                green: 0.12,
                blue: 0.22,
                alpha: 0.12
            ).cgColor
        }

        // Subtle inner light rim only — never a dark outer border that creates a black halo on light pages.
        innerSpecularBorderLayer?.cornerRadius = effectiveRadius
        innerSpecularBorderLayer?.cornerCurve = .circular
        innerSpecularBorderLayer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        CATransaction.commit()
    }
}
