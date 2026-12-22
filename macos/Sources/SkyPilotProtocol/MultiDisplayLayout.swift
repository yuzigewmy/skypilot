import CoreGraphics
import Foundation

// MARK: - Multi-Display Composite Hit Classification & Tile Geometry

public enum CompositeHitRegion: Sendable, Equatable, Hashable {
    case largeView(localNormalized: NormalizedPoint)
    case thumbnail(displayID: UInt32, index: Int)
    case stripBackground
}

public struct MultiDisplayThumbnailTile: Codable, Sendable, Equatable, Hashable {
    public let display: DisplayGeometry
    public let displayID: UInt32
    public let index: Int
    /// Top-left origin pixel rect within `(compositeWidthPx, compositeHeightPx)`.
    public let pixelRect: CGRect
    /// Normalized `0...1000` rect within the composite frame.
    public let normalizedRect: NormalizedRect

    public init(
        display: DisplayGeometry,
        displayID: UInt32,
        index: Int,
        pixelRect: CGRect,
        normalizedRect: NormalizedRect
    ) {
        self.display = display
        self.displayID = displayID
        self.index = index
        self.pixelRect = pixelRect
        self.normalizedRect = normalizedRect
    }

    public var normalizedCenter: NormalizedPoint {
        NormalizedPoint(
            x: (normalizedRect.x1 + normalizedRect.x2) / 2,
            y: (normalizedRect.y1 + normalizedRect.y2) / 2
        )
    }
}

/// Deterministic layout engine for Skydive-style single-frame multi-display composition:
/// - Single display (`orderedDisplays.count <= 1`): zero strip height (`0px`), full `0...1000` `Large View`,
///   and exact identity coordinate mapping with `CoordinateMapper`.
/// - Multi-display (`orderedDisplays.count >= 2`): active display scaled within `(maxWidthPx: 1280, maxHeightPx: 1280)`
///   even dimensions + `132px` bottom thumbnail strip, horizontal overflow clamping across `4+` ultrawide displays,
///   and pixel-accurate projection between active-display `CGPoint`s and composite normalized `0...1000` coordinates.
public struct MultiDisplayLayout: Sendable, Equatable {
    public static let defaultMaxLargeDimensionPx: Int = 1280
    public static let multiDisplayStripHeightPx: Int = 132
    public static let maxThumbnailTileHeightPx: Int = 112
    public static let defaultHorizontalPaddingPx: Double = 12.0
    public static let defaultTileGapPx: Double = 12.0

    public let orderedDisplays: [DisplayGeometry]
    public let activeDisplay: DisplayGeometry
    public let mouseDisplayID: UInt32
    public let isPeekingDisplay: Bool

    public let largeViewWidthPx: Int
    public let largeViewHeightPx: Int
    public let stripHeightPx: Int
    public let compositeWidthPx: Int
    public let compositeHeightPx: Int
    public let largeViewMaxNormY: Int
    public let largeViewNormalizedRect: NormalizedRect
    public let thumbnails: [MultiDisplayThumbnailTile]

    public var isMultiDisplay: Bool {
        orderedDisplays.count >= 2
    }

    public var displaySummaries: [DisplaySummary] {
        if isMultiDisplay, thumbnails.count == orderedDisplays.count {
            return thumbnails.map { tile in
                DisplaySummary(geometry: tile.display, thumbnailRect: tile.normalizedRect)
            }
        }
        return orderedDisplays.map { DisplaySummary(geometry: $0, thumbnailRect: nil) }
    }

    public init(
        displays: [DisplayGeometry],
        activeDisplayID: UInt32? = nil,
        mouseDisplayID: UInt32? = nil,
        isPeekingDisplay: Bool = false,
        maxLargeWidthPx: Int = MultiDisplayLayout.defaultMaxLargeDimensionPx,
        maxLargeHeightPx: Int = MultiDisplayLayout.defaultMaxLargeDimensionPx
    ) {
        let fallbackDisplay = DisplayGeometry(
            id: activeDisplayID ?? 1,
            originX: 0.0,
            originY: 0.0,
            widthPoints: 1440.0,
            heightPoints: 900.0,
            scaleFactor: 2.0
        )

        var deduplicated: [DisplayGeometry] = []
        var seenIDs = Set<UInt32>()
        for d in displays where !seenIDs.contains(d.id) {
            seenIDs.insert(d.id)
            deduplicated.append(d)
        }
        if deduplicated.isEmpty {
            deduplicated = [fallbackDisplay]
        }

        let sortedDisplays = deduplicated.sorted { lhs, rhs in
            let lKey = Self.displaySortKey(lhs)
            let rKey = Self.displaySortKey(rhs)
            if lKey.x != rKey.x { return lKey.x < rKey.x }
            if lKey.y != rKey.y { return lKey.y < rKey.y }
            return lKey.id < rKey.id
        }

        let resolvedActive: DisplayGeometry
        if let activeDisplayID,
           let matched = sortedDisplays.first(where: { $0.id == activeDisplayID }) {
            resolvedActive = matched
        } else {
            resolvedActive = sortedDisplays[0]
        }

        let resolvedMouseID: UInt32
        if let mouseDisplayID,
           sortedDisplays.contains(where: { $0.id == mouseDisplayID }) {
            resolvedMouseID = mouseDisplayID
        } else {
            resolvedMouseID = resolvedActive.id
        }

        let largeSize = Self.computeLargeViewEvenDimensions(
            for: resolvedActive,
            maxWidthPx: maxLargeWidthPx,
            maxHeightPx: maxLargeHeightPx
        )

        self.orderedDisplays = sortedDisplays
        self.activeDisplay = resolvedActive
        self.mouseDisplayID = resolvedMouseID
        self.isPeekingDisplay = isPeekingDisplay
        self.largeViewWidthPx = largeSize.widthPx
        self.largeViewHeightPx = largeSize.heightPx

        if sortedDisplays.count <= 1 {
            self.stripHeightPx = 0
            self.compositeWidthPx = largeSize.widthPx
            self.compositeHeightPx = largeSize.heightPx
            self.largeViewMaxNormY = 1000
            self.largeViewNormalizedRect = NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: 1000)
            self.thumbnails = []
            return
        }

        let stripH = Self.multiDisplayStripHeightPx
        let compW = largeSize.widthPx
        let compH = largeSize.heightPx + stripH
        let rawMaxNormY = Int(((Double(largeSize.heightPx) / Double(compH)) * 1000.0).rounded())
        let clampedMaxNormY = min(990, max(1, rawMaxNormY))

        self.stripHeightPx = stripH
        self.compositeWidthPx = compW
        self.compositeHeightPx = compH
        self.largeViewMaxNormY = clampedMaxNormY
        self.largeViewNormalizedRect = NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: clampedMaxNormY)
        self.thumbnails = Self.computeThumbnailTiles(
            displays: sortedDisplays,
            largeViewHeightPx: largeSize.heightPx,
            stripHeightPx: stripH,
            compositeWidthPx: compW,
            compositeHeightPx: compH,
            largeViewMaxNormY: clampedMaxNormY
        )
    }

    // MARK: - Coordinate Classification & Projection

    public func classifyNormalizedPoint(_ point: NormalizedPoint) -> CompositeHitRegion {
        let clampedX = min(1000, max(0, point.x))
        let clampedY = min(1000, max(0, point.y))

        guard isMultiDisplay else {
            return .largeView(localNormalized: NormalizedPoint(x: clampedX, y: clampedY))
        }

        if clampedY <= largeViewMaxNormY {
            let rescaledY = rescaleCompositeLargeViewYToLocal(clampedY)
            return .largeView(localNormalized: NormalizedPoint(x: clampedX, y: rescaledY))
        }

        for tile in thumbnails {
            let r = tile.normalizedRect
            if clampedX >= r.x1 && clampedX <= r.x2 && clampedY >= r.y1 && clampedY <= r.y2 {
                return .thumbnail(displayID: tile.displayID, index: tile.index)
            }
        }

        return .stripBackground
    }

    /// Projects a macOS CoreGraphics global top-left `CGPoint` on `activeDisplay` into the composite
    /// normalized `0...1000` coordinate space so AI cursor compositing and `AXWindowInspector` `@(x,y)`
    /// coordinates match the rendered `Large View` sub-rect pixel-for-pixel.
    public func activeDisplayCGPointToCompositeNormalized(_ screenPoint: CGPoint) -> NormalizedPoint {
        guard isMultiDisplay else {
            return CoordinateMapper.toNormalizedPoint(screenPoint, in: activeDisplay)
        }

        let fallbackMidY = Int(((Double(largeViewHeightPx) * 0.5 / Double(compositeHeightPx)) * 1000.0).rounded())
        guard screenPoint.x.isFinite,
              screenPoint.y.isFinite,
              activeDisplay.widthPoints.isFinite,
              activeDisplay.heightPoints.isFinite,
              activeDisplay.widthPoints > 0,
              activeDisplay.heightPoints > 0
        else {
            return NormalizedPoint(x: 500, y: min(largeViewMaxNormY, max(0, fallbackMidY)))
        }

        let safeOriginX = activeDisplay.originX.isFinite ? activeDisplay.originX : 0.0
        let safeOriginY = activeDisplay.originY.isFinite ? activeDisplay.originY : 0.0
        let fracX = min(1.0, max(0.0, (Double(screenPoint.x) - safeOriginX) / activeDisplay.widthPoints))
        let fracY = min(1.0, max(0.0, (Double(screenPoint.y) - safeOriginY) / activeDisplay.heightPoints))

        let pixelX = fracX * Double(largeViewWidthPx)
        let pixelY = fracY * Double(largeViewHeightPx)

        let normX = Int(((pixelX / Double(compositeWidthPx)) * 1000.0).rounded())
        let normY = Int(((pixelY / Double(compositeHeightPx)) * 1000.0).rounded())

        return NormalizedPoint(
            x: min(1000, max(0, normX)),
            y: min(largeViewMaxNormY, max(0, normY))
        )
    }

    /// Unprojects a composite normalized `0...1000` point into global `CGPoint` on `activeDisplay` if it
    /// lands inside `Large View`, or returns `nil` when the point lands in the bottom thumbnail strip.
    public func compositeNormalizedToActiveDisplayCGPoint(_ compositePoint: NormalizedPoint) -> CGPoint? {
        guard isMultiDisplay else {
            return CoordinateMapper.toScreenPoint(compositePoint, in: activeDisplay)
        }

        switch classifyNormalizedPoint(compositePoint) {
        case let .largeView(localNormalized):
            return CoordinateMapper.toScreenPoint(localNormalized, in: activeDisplay)
        case .thumbnail, .stripBackground:
            return nil
        }
    }

    /// Clamps and rescales any composite normalized point into active-display local `0...1000` space
    /// (used for ConfirmPill anchoring and desktop annotation overlay projection).
    public func projectCompositePointToActiveDisplayLocal(_ point: NormalizedPoint) -> NormalizedPoint {
        guard isMultiDisplay else {
            return point
        }
        let clampedX = min(1000, max(0, point.x))
        let clampedY = min(largeViewMaxNormY, max(0, point.y))
        let rescaledY = rescaleCompositeLargeViewYToLocal(clampedY)
        return NormalizedPoint(x: clampedX, y: rescaledY)
    }

    private func rescaleCompositeLargeViewYToLocal(_ clampedY: Int) -> Int {
        if clampedY <= 0 {
            return 0
        }
        if clampedY >= largeViewMaxNormY {
            return 1000
        }
        let exactMaxNormY = max(1.0, (Double(largeViewHeightPx) / Double(max(1, compositeHeightPx))) * 1000.0)
        return min(1000, max(0, Int(((Double(clampedY) / exactMaxNormY) * 1000.0).rounded())))
    }

    public func projectCompositeRectToActiveDisplayLocal(_ rect: NormalizedRect) -> NormalizedRect {
        guard isMultiDisplay else {
            return rect
        }
        let p1 = projectCompositePointToActiveDisplayLocal(NormalizedPoint(x: rect.x1, y: rect.y1))
        let p2 = projectCompositePointToActiveDisplayLocal(NormalizedPoint(x: rect.x2, y: rect.y2))
        return NormalizedRect(x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y)
    }

    // MARK: - Internal Sizing & Clamping Math

    private static func displaySortKey(_ d: DisplayGeometry) -> (x: Int, y: Int, id: UInt32) {
        let safeX = d.originX.isFinite ? Int(d.originX.rounded()) : 0
        let safeY = d.originY.isFinite ? Int(d.originY.rounded()) : 0
        return (safeX, safeY, d.id)
    }

    public static func computeLargeViewEvenDimensions(
        for display: DisplayGeometry,
        maxWidthPx: Int = MultiDisplayLayout.defaultMaxLargeDimensionPx,
        maxHeightPx: Int = MultiDisplayLayout.defaultMaxLargeDimensionPx
    ) -> (widthPx: Int, heightPx: Int) {
        let scale = (display.scaleFactor.isFinite && display.scaleFactor > 0) ? display.scaleFactor : 2.0
        let widthPts = (display.widthPoints.isFinite && display.widthPoints > 0) ? display.widthPoints : 1440.0
        let heightPts = (display.heightPoints.isFinite && display.heightPoints > 0) ? display.heightPoints : 900.0

        let sourceW = max(2.0, widthPts * scale)
        let sourceH = max(2.0, heightPts * scale)

        let cappedMaxW = max(2, (maxWidthPx / 2) * 2)
        let cappedMaxH = max(2, (maxHeightPx / 2) * 2)

        let fitScale = min(1.0, Double(cappedMaxW) / sourceW, Double(cappedMaxH) / sourceH)
        let evenW = min(cappedMaxW, max(2, Int(((sourceW * fitScale) / 2.0).rounded()) * 2))
        let evenH = min(cappedMaxH, max(2, Int(((sourceH * fitScale) / 2.0).rounded()) * 2))
        return (widthPx: evenW, heightPx: evenH)
    }

    private static func computeThumbnailTiles(
        displays: [DisplayGeometry],
        largeViewHeightPx: Int,
        stripHeightPx: Int,
        compositeWidthPx: Int,
        compositeHeightPx: Int,
        largeViewMaxNormY: Int
    ) -> [MultiDisplayThumbnailTile] {
        let count = displays.count
        guard count >= 2 else { return [] }

        let maxTileH = Double(maxThumbnailTileHeightPx)
        let rawWidths: [Double] = displays.map { d in
            let w = (d.widthPoints.isFinite && d.widthPoints > 0) ? d.widthPoints : 1440.0
            let h = (d.heightPoints.isFinite && d.heightPoints > 0) ? d.heightPoints : 900.0
            let aspect = min(6.0, max(0.2, w / h))
            return maxTileH * aspect
        }

        var padX = defaultHorizontalPaddingPx
        var gapX = defaultTileGapPx
        let minTileWidthBudget = Double(count) * 8.0
        if Double(compositeWidthPx) - 2.0 * padX - Double(count - 1) * gapX < minTileWidthBudget {
            padX = max(2.0, Double(compositeWidthPx) * 0.015)
            let remainingAfterPad = max(Double(count) * 4.0, Double(compositeWidthPx) - 2.0 * padX)
            gapX = max(2.0, min(defaultTileGapPx, (remainingAfterPad * 0.15) / Double(max(1, count - 1))))
        }

        let availableWidth = max(
            Double(count) * 4.0,
            Double(compositeWidthPx) - 2.0 * padX - Double(count - 1) * gapX
        )
        let sumRawWidths = max(1.0, rawWidths.reduce(0.0, +))
        let widthScale = sumRawWidths > availableWidth ? (availableWidth / sumRawWidths) : 1.0
        let uniformScale = min(1.0, widthScale)

        var tileWidths = rawWidths.map { max(4.0, $0 * uniformScale) }
        let tileHeight = min(Double(stripHeightPx - 8), max(8.0, maxTileH * uniformScale))

        // Secondary clamp guard in case the 4px floor bumped any ultra-narrow display
        let sumFlooredWidths = tileWidths.reduce(0.0, +)
        if sumFlooredWidths > availableWidth && sumFlooredWidths > 0 {
            let fixScale = availableWidth / sumFlooredWidths
            tileWidths = tileWidths.map { max(2.0, $0 * fixScale) }
        }

        let totalRowWidth = tileWidths.reduce(0.0, +) + Double(count - 1) * gapX
        let startX = max(0.0, (Double(compositeWidthPx) - totalRowWidth) * 0.5)
        let tileY = Double(largeViewHeightPx) + (Double(stripHeightPx) - tileHeight) * 0.5

        var tiles: [MultiDisplayThumbnailTile] = []
        tiles.reserveCapacity(count)

        var cursorX = startX
        var previousMaxNormX = -1

        for (idx, display) in displays.enumerated() {
            let tileW = tileWidths[idx]
            let clampedPixelX = min(max(0.0, cursorX), max(0.0, Double(compositeWidthPx) - tileW))
            let pixelRect = CGRect(
                x: clampedPixelX,
                y: tileY,
                width: tileW,
                height: tileHeight
            )

            var normX1 = Int(((pixelRect.minX / Double(compositeWidthPx)) * 1000.0).rounded())
            var normX2 = Int(((pixelRect.maxX / Double(compositeWidthPx)) * 1000.0).rounded())
            normX1 = min(999, max(0, max(previousMaxNormX + 1, normX1)))
            let maxAllowedX2 = 1000 - (count - 1 - idx) * 2
            normX2 = min(max(normX1 + 1, maxAllowedX2), max(normX1 + 1, normX2))
            previousMaxNormX = normX2

            let minNormY1 = min(998, largeViewMaxNormY + 1)
            let rawNormY1 = Int(((pixelRect.minY / Double(compositeHeightPx)) * 1000.0).rounded())
            let rawNormY2 = Int(((pixelRect.maxY / Double(compositeHeightPx)) * 1000.0).rounded())
            let normY1 = min(999, max(minNormY1, rawNormY1))
            let normY2 = min(1000, max(normY1 + 1, rawNormY2))

            tiles.append(
                MultiDisplayThumbnailTile(
                    display: display,
                    displayID: display.id,
                    index: idx,
                    pixelRect: pixelRect,
                    normalizedRect: NormalizedRect(
                        x1: normX1,
                        y1: normY1,
                        x2: normX2,
                        y2: normY2
                    )
                )
            )
            cursorX += tileW + gapX
        }

        return tiles
    }
}
