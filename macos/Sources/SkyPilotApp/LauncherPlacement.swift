import CoreGraphics
import Foundation

/// A manual drop in AppKit screen coordinates. Temporary layout changes never replace it.
struct LauncherPlacement: Equatable {
    struct Area {
        let displayID: CGDirectDisplayID
        let frame: CGRect
        let visibleFrame: CGRect
    }

    enum Anchor { case left, center, right, free }

    private static let centerInset: CGFloat = 29 // 23 pt radius + 6 pt edge gap
    let displayID: CGDirectDisplayID
    let orbCenter: CGPoint
    let relativePosition: CGPoint
    let anchor: Anchor

    init(area: Area, orbCenter: CGPoint) {
        displayID = area.displayID
        self.orbCenter = orbCenter
        let range = area.visibleFrame.insetBy(dx: Self.centerInset, dy: Self.centerInset)
        relativePosition = CGPoint(x: (orbCenter.x - range.minX) / range.width,
                                   y: (orbCenter.y - range.minY) / range.height)
        switch orbCenter.x {
        case range.minX: anchor = .left
        case range.midX: anchor = .center
        case range.maxX: anchor = .right
        default: anchor = .free
        }
    }

    func center(in visibleFrame: CGRect) -> CGPoint {
        let range = visibleFrame.insetBy(dx: Self.centerInset, dy: Self.centerInset)
        return CGPoint(x: range.minX + relativePosition.x * range.width,
                       y: range.minY + relativePosition.y * range.height)
    }

    static func landing(center: CGPoint, velocity: CGFloat, visibleFrame: CGRect) -> CGPoint {
        let range = visibleFrame.insetBy(dx: Self.centerInset, dy: Self.centerInset)
        let projected = center.x + min(90, max(-90, velocity * 0.09))
        let x: CGFloat
        if projected <= range.minX + 24 { x = range.minX }
        else if projected >= range.maxX - 24 { x = range.maxX }
        else if abs(projected - range.midX) <= 16 { x = range.midX }
        else { x = projected }
        return CGPoint(x: x, y: min(range.maxY, max(range.minY, center.y)))
    }

    static func frame(for form: LauncherGlassForm, size: CGSize, orbCenter: CGPoint, visibleFrame: CGRect,
                      detailHeight: CGFloat = 0) -> CGRect {
        let safe = visibleFrame.insetBy(dx: 3, dy: 4)
        let w = min(size.width, safe.width)
        var h = min(size.height, safe.height)
        let inset: CGFloat = form == .orb ? 23 : 26
        let top: CGFloat = form == .orb ? 23 : 24
        let x = orbCenter.x - (orbCenter.x > safe.midX ? w - inset : inset)
        let up = orbCenter.y + top - h < safe.minY && orbCenter.y < safe.midY
        if form == .expanded {
            let room = top + (up ? safe.maxY - orbCenter.y : orbCenter.y - safe.minY)
            // Keep the 68 pt drawer chrome, a 22 pt prompt and a 24 pt reply viewport.
            h = min(h, max(114 + detailHeight, floor(room)))
        }
        let y = orbCenter.y - (up ? top : h - top)
        return CGRect(x: round(min(safe.maxX - w, max(safe.minX, x))),
                      y: round(min(safe.maxY - h, max(safe.minY, y))), width: w, height: h)
    }

    struct Drag {
        let start: CGPoint
        let initialCenter: CGPoint
        let caughtSnap: Bool
        let areas: [Area]
        var area: Area
        var center: CGPoint?
        var samples: [(x: CGFloat, time: TimeInterval)]

        mutating func move(to point: CGPoint, time: TimeInterval) {
            let dx = point.x - start.x, dy = point.y - start.y
            guard center != nil || hypot(dx, dy) > 3.5 else { return }
            if let screen = areas.first(where: { $0.frame.contains(point) }) { area = screen }
            center = CGPoint(x: initialCenter.x + dx, y: initialCenter.y + dy)
            samples.removeAll { time - $0.time > 0.08 }
            samples.append((point.x, time))
        }

        var velocity: CGFloat {
            guard let first = samples.first, let last = samples.last, last.time > first.time else { return 0 }
            return (last.x - first.x) / (last.time - first.time)
        }
    }
}
