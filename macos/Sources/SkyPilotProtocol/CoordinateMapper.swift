import CoreGraphics
import Foundation

public enum CoordinateMapper {
    private static let normalizedMin = 0
    private static let normalizedMax = 1000
    private static let normalizedScale = 1000.0

    /// Clamps `norm.x` and `norm.y` into `0...1000` and maps into macOS CoreGraphics global
    /// top-left screen coordinates `[origin, origin + max(0, dimension - 1)]`.
    /// Degenerate, non-positive, or overflowed display coordinates return `(originX, originY)` safely.
    public static func toScreenPoint(_ norm: NormalizedPoint, in display: DisplayGeometry) -> CGPoint {
        let safeOriginX = display.originX.isFinite ? display.originX : 0.0
        let safeOriginY = display.originY.isFinite ? display.originY : 0.0

        guard let mapped = rawScreenPoint(
            norm,
            in: display,
            safeOriginX: safeOriginX,
            safeOriginY: safeOriginY
        ) else {
            return CGPoint(x: safeOriginX, y: safeOriginY)
        }

        return CGPoint(x: mapped.x, y: mapped.y)
    }

    /// Maps a macOS CoreGraphics global top-left `CGPoint` into integer normalized `0...1000` space
    /// relative to `display` (exact inverse of `toScreenPoint`).
    public static func toNormalizedPoint(_ screenPoint: CGPoint, in display: DisplayGeometry) -> NormalizedPoint {
        guard screenPoint.x.isFinite,
              screenPoint.y.isFinite,
              display.widthPoints.isFinite,
              display.heightPoints.isFinite,
              display.widthPoints > 0,
              display.heightPoints > 0
        else {
            return NormalizedPoint(x: 500, y: 500)
        }

        let safeOriginX = display.originX.isFinite ? display.originX : 0.0
        let safeOriginY = display.originY.isFinite ? display.originY : 0.0
        let spanX = max(1.0, display.widthPoints - 1.0)
        let spanY = max(1.0, display.heightPoints - 1.0)

        let rawX = ((Double(screenPoint.x) - safeOriginX) / spanX) * normalizedScale
        let rawY = ((Double(screenPoint.y) - safeOriginY) / spanY) * normalizedScale

        let clampedX = rawX.isFinite ? min(normalizedMax, max(normalizedMin, Int(rawX.rounded()))) : 500
        let clampedY = rawY.isFinite ? min(normalizedMax, max(normalizedMin, Int(rawY.rounded()))) : 500
        return NormalizedPoint(x: clampedX, y: clampedY)
    }

    /// Maps a normalized `0...1000` rectangle into a non-negative `CGRect`, normalizing
    /// inverted corner coordinates (`x2 < x1` or `y2 < y1`) and guarding overflow deterministically.
    public static func toScreenRect(_ norm: NormalizedRect, in display: DisplayGeometry) -> CGRect {
        let safeOriginX = display.originX.isFinite ? display.originX : 0.0
        let safeOriginY = display.originY.isFinite ? display.originY : 0.0

        guard let cornerA = rawScreenPoint(
                  NormalizedPoint(x: norm.x1, y: norm.y1),
                  in: display,
                  safeOriginX: safeOriginX,
                  safeOriginY: safeOriginY
              ),
              let cornerB = rawScreenPoint(
                  NormalizedPoint(x: norm.x2, y: norm.y2),
                  in: display,
                  safeOriginX: safeOriginX,
                  safeOriginY: safeOriginY
              )
        else {
            return CGRect(x: safeOriginX, y: safeOriginY, width: 0.0, height: 0.0)
        }

        let minX = min(cornerA.x, cornerB.x)
        let minY = min(cornerA.y, cornerB.y)
        let maxX = max(cornerA.x, cornerB.x)
        let maxY = max(cornerA.y, cornerB.y)

        let rawWidth = maxX - minX
        let rawHeight = maxY - minY

        guard minX.isFinite,
              minY.isFinite,
              rawWidth.isFinite,
              rawHeight.isFinite
        else {
            return CGRect(x: safeOriginX, y: safeOriginY, width: 0.0, height: 0.0)
        }

        let width = max(0.0, rawWidth)
        let height = max(0.0, rawHeight)

        guard width.isFinite, height.isFinite else {
            return CGRect(x: safeOriginX, y: safeOriginY, width: 0.0, height: 0.0)
        }

        return CGRect(x: minX, y: minY, width: width, height: height)
    }

    private static func rawScreenPoint(
        _ norm: NormalizedPoint,
        in display: DisplayGeometry,
        safeOriginX: Double,
        safeOriginY: Double
    ) -> (x: Double, y: Double)? {
        guard display.widthPoints.isFinite,
              display.heightPoints.isFinite,
              display.widthPoints > 0,
              display.heightPoints > 0
        else {
            return nil
        }

        let clampedX = Double(min(normalizedMax, max(normalizedMin, norm.x)))
        let clampedY = Double(min(normalizedMax, max(normalizedMin, norm.y)))

        let spanX = max(0.0, display.widthPoints - 1.0)
        let spanY = max(0.0, display.heightPoints - 1.0)

        let screenX = safeOriginX + (clampedX / normalizedScale) * spanX
        let screenY = safeOriginY + (clampedY / normalizedScale) * spanY

        guard screenX.isFinite, screenY.isFinite else {
            return nil
        }

        return (screenX, screenY)
    }
}
