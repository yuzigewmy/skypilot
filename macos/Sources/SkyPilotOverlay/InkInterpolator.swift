import AppKit
import CoreGraphics
import Foundation
import SkyPilotProtocol

// MARK: - CG Top-Left <-> AppKit Bottom-Left Coordinate Bridge & Hex Color Parser

public enum OverlayCoordinateSpace {
    /// Converts a CoreGraphics global top-left point (`(0, 0)` at top-left of primary screen, Y grows downward)
    /// into an AppKit global bottom-left point (`(0, 0)` at bottom-left of primary screen, Y grows upward).
    public static func cgPointToAppKitGlobal(_ cgPoint: CGPoint, primaryScreenHeight: CGFloat) -> CGPoint {
        let safeX = cgPoint.x.isFinite ? cgPoint.x : 0
        let safeY = cgPoint.y.isFinite ? cgPoint.y : 0
        let safeH = primaryScreenHeight.isFinite ? primaryScreenHeight : 0
        return CGPoint(x: safeX, y: safeH - safeY)
    }

    /// Converts a CoreGraphics global top-left rectangle into an AppKit global bottom-left rectangle
    /// suitable for `NSWindow` / `NSPanel` frames (`appKitY = primaryScreenHeight - cgRect.maxY`).
    public static func cgRectToAppKitGlobal(_ cgRect: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        guard cgRect.origin.x.isFinite,
              cgRect.origin.y.isFinite,
              cgRect.size.width.isFinite,
              cgRect.size.height.isFinite
        else {
            return .zero
        }
        let safeH = primaryScreenHeight.isFinite ? primaryScreenHeight : 0
        let standardized = cgRect.standardized
        return CGRect(
            x: standardized.minX,
            y: safeH - standardized.maxY,
            width: standardized.width,
            height: standardized.height
        )
    }

    /// Converts a CoreGraphics global top-left point into display-local top-left coordinates
    /// for drawing or layout inside a full-display `isFlipped == true` overlay canvas.
    public static func cgPointToOverlayLocal(_ cgPoint: CGPoint, in display: DisplayGeometry) -> CGPoint {
        let safeX = cgPoint.x.isFinite ? cgPoint.x : 0
        let safeY = cgPoint.y.isFinite ? cgPoint.y : 0
        let originX = display.originX.isFinite ? CGFloat(display.originX) : 0
        let originY = display.originY.isFinite ? CGFloat(display.originY) : 0
        return CGPoint(x: safeX - originX, y: safeY - originY)
    }

    /// Converts a CoreGraphics global top-left rectangle into display-local top-left coordinates
    /// for a full-display `isFlipped == true` overlay canvas.
    public static func cgRectToOverlayLocal(_ cgRect: CGRect, in display: DisplayGeometry) -> CGRect {
        guard cgRect.origin.x.isFinite,
              cgRect.origin.y.isFinite,
              cgRect.size.width.isFinite,
              cgRect.size.height.isFinite
        else {
            return .zero
        }
        let standardized = cgRect.standardized
        let localOrigin = cgPointToOverlayLocal(standardized.origin, in: display)
        return CGRect(origin: localOrigin, size: standardized.size)
    }

    /// Parses `#RGB`, `#RRGGBB`, or `#RRGGBBAA` (with optional leading `#` and surrounding whitespace)
    /// into an sRGB `NSColor`, returning `defaultColor` on `nil` or malformed inputs.
    public static func parseHexColor(_ hex: String?, defaultColor: NSColor) -> NSColor {
        guard let raw = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return defaultColor
        }

        let stripped = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
        guard stripped.count == 3 || stripped.count == 6 || stripped.count == 8 else {
            return defaultColor
        }

        guard stripped.utf8.allSatisfy({ byte in
            (byte >= 0x30 && byte <= 0x39)
                || (byte >= 0x41 && byte <= 0x46)
                || (byte >= 0x61 && byte <= 0x66)
        }) else {
            return defaultColor
        }

        guard let value = UInt64(stripped, radix: 16) else {
            return defaultColor
        }

        let r: CGFloat
        let g: CGFloat
        let b: CGFloat
        let a: CGFloat

        switch stripped.count {
        case 3:
            let rn = (value >> 8) & 0xF
            let gn = (value >> 4) & 0xF
            let bn = value & 0xF
            r = CGFloat(rn * 17) / 255.0
            g = CGFloat(gn * 17) / 255.0
            b = CGFloat(bn * 17) / 255.0
            a = 1.0

        case 6:
            r = CGFloat((value >> 16) & 0xFF) / 255.0
            g = CGFloat((value >> 8) & 0xFF) / 255.0
            b = CGFloat(value & 0xFF) / 255.0
            a = 1.0

        case 8:
            r = CGFloat((value >> 24) & 0xFF) / 255.0
            g = CGFloat((value >> 16) & 0xFF) / 255.0
            b = CGFloat((value >> 8) & 0xFF) / 255.0
            a = CGFloat(value & 0xFF) / 255.0

        default:
            return defaultColor
        }

        return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
    }

    @MainActor
    internal static func resolvedPrimaryScreenHeight(_ explicit: CGFloat?) -> CGFloat {
        if let explicit, explicit.isFinite, explicit > 0 {
            return explicit
        }
        // In AppKit, NSScreen.screens.first is always the zero-origin primary menu-bar display.
        if let primaryScreen = NSScreen.screens.first, primaryScreen.frame.height > 0 {
            return primaryScreen.frame.height
        }
        let cgHeight = CGFloat(CGDisplayPixelsHigh(CGMainDisplayID()))
        return cgHeight > 0 ? cgHeight : 900.0
    }
}

// MARK: - Centripetal Catmull-Rom Ink Interpolator

public enum InkInterpolator {
    private static let duplicateDistanceEpsilon: Double = 1e-6

    /// Smooths a sequence of points using centripetal Catmull-Rom (`alpha = 0.5`) spline interpolation.
    /// - Filters out non-finite coordinates (`NaN` / `±Infinity`).
    /// - Deduplicates consecutive zero-distance points to guarantee positive knot intervals.
    /// - Safely handles `0`, `1`, and `2` points while preserving exact start and end points.
    public static func smoothCatmullRom(
        _ points: [CGPoint],
        subdivisionsPerSegment: Int = 8
    ) -> [CGPoint] {
        let finitePoints = points.filter { $0.x.isFinite && $0.y.isFinite }
        guard !finitePoints.isEmpty else {
            return []
        }

        var knots: [CGPoint] = []
        knots.reserveCapacity(finitePoints.count)

        for point in finitePoints {
            if let last = knots.last {
                let dist = hypot(Double(point.x - last.x), Double(point.y - last.y))
                if dist <= duplicateDistanceEpsilon {
                    continue
                }
            }
            knots.append(point)
        }

        // Preserve exact final valid point if trailing micro-jitter was within epsilon of previous knot.
        if let exactLast = finitePoints.last, knots.last != exactLast {
            if knots.count >= 2 {
                let prev = knots[knots.count - 2]
                if hypot(Double(exactLast.x - prev.x), Double(exactLast.y - prev.y)) > duplicateDistanceEpsilon {
                    knots[knots.count - 1] = exactLast
                }
            } else if knots.count == 1 {
                knots.append(exactLast)
                return knots
            }
        }

        let count = knots.count
        if count <= 2 {
            return knots
        }

        let steps = max(1, subdivisionsPerSegment)
        if steps == 1 {
            return knots
        }

        var result: [CGPoint] = []
        result.reserveCapacity(1 + (count - 1) * steps)
        result.append(knots[0])

        for i in 0..<(count - 1) {
            let p1 = knots[i]
            let p2 = knots[i + 1]
            let p0 = (i == 0)
                ? CGPoint(x: 2.0 * p1.x - p2.x, y: 2.0 * p1.y - p2.y)
                : knots[i - 1]
            let p3 = (i + 2 < count)
                ? knots[i + 2]
                : CGPoint(x: 2.0 * p2.x - p1.x, y: 2.0 * p2.y - p1.y)

            let t0 = 0.0
            let t1 = t0 + centripetalKnotDelta(from: p0, to: p1)
            let t2 = t1 + centripetalKnotDelta(from: p1, to: p2)
            let t3 = t2 + centripetalKnotDelta(from: p2, to: p3)

            for step in 1...steps {
                if step == steps {
                    result.append(p2)
                    continue
                }

                let u = Double(step) / Double(steps)
                let t = t1 + u * (t2 - t1)

                let a1 = lerpPoint(p0, p1, t0: t0, t1: t1, t: t)
                let a2 = lerpPoint(p1, p2, t0: t1, t1: t2, t: t)
                let a3 = lerpPoint(p2, p3, t0: t2, t1: t3, t: t)

                let b1 = lerpPoint(a1, a2, t0: t0, t1: t2, t: t)
                let b2 = lerpPoint(a2, a3, t0: t1, t1: t3, t: t)

                let c = lerpPoint(b1, b2, t0: t1, t1: t2, t: t)
                if c.x.isFinite && c.y.isFinite {
                    result.append(c)
                } else {
                    result.append(CGPoint(
                        x: p1.x + CGFloat(u) * (p2.x - p1.x),
                        y: p1.y + CGFloat(u) * (p2.y - p1.y)
                    ))
                }
            }
        }

        return result
    }

    private static func centripetalKnotDelta(from a: CGPoint, to b: CGPoint) -> Double {
        let distance = hypot(Double(b.x - a.x), Double(b.y - a.y))
        return max(1e-4, distance.squareRoot())
    }

    private static func lerpPoint(
        _ a: CGPoint,
        _ b: CGPoint,
        t0: Double,
        t1: Double,
        t: Double
    ) -> CGPoint {
        let span = t1 - t0
        guard span > 1e-9 else {
            return a
        }
        let wA = CGFloat((t1 - t) / span)
        let wB = CGFloat((t - t0) / span)
        return CGPoint(
            x: wA * a.x + wB * b.x,
            y: wA * a.y + wB * b.y
        )
    }
}
