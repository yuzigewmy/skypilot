import AppKit
import CoreGraphics
import Foundation
import QuartzCore
import SkyPilotProtocol

public struct DisplayAnnotationSnapshot: Sendable, Equatable {
    public let displayID: UInt32
    public var orderedIDs: [String]
    public var actionsByID: [String: DesktopAction]

    public init(
        displayID: UInt32,
        orderedIDs: [String] = [],
        actionsByID: [String: DesktopAction] = [:]
    ) {
        self.displayID = displayID
        self.orderedIDs = orderedIDs
        self.actionsByID = actionsByID
    }
}

/// Full-display transparent click-through co-pilot annotation panel excluded from `ScreenCaptureKit`.
/// Renders `CADisplayLink`-animated Catmull-Rom ink strokes, vector shapes (`circle`, `box`, `arrow`,
/// `line`, `polyline`), `ProgressiveGlassView` floating platters, and rich `[[sf:...]]` SF Symbol labels.
/// Click-through everywhere except compact dismiss buttons (`×` on platters and `"× Clear"` floating pill).
@MainActor
public final class DesktopAnnotationOverlay: NSPanel {
    fileprivate static let strokeRevealDuration: CFTimeInterval = 0.25

    public var excludedWindowID: CGWindowID? {
        windowNumber > 0 ? CGWindowID(windowNumber) : nil
    }

    public var activeAnnotationCount: Int {
        canvasView.orderedIDs.count
    }

    public var activeAnnotationIDs: [String] {
        canvasView.orderedIDs
    }

    public var onDismissHitRectsChanged: (@MainActor () -> Void)?

    /// Overlay-local (flipped top-left) hit rectangles of currently visible dismiss controls.
    public var dismissHitRectsInOverlay: [CGRect] {
        canvasView.dismissHitRectsInCanvas()
    }

    /// Per-display annotation storage ("Drawings persist per display" across display switches & Thumbnail Peek).
    public private(set) var snapshotsByDisplayID: [UInt32: DisplayAnnotationSnapshot] = [:]

    private let canvasView: AnnotationOverlayCanvasView
    private var attachedDisplay: DisplayGeometry?
    private var attachedPrimaryScreenHeight: CGFloat?
    private var autoIDCounter: UInt64 = 0
    private var isRestoringDisplaySnapshot = false
    private var localMouseMonitor: Any?
    private var globalMouseMonitor: Any?

    public init() {
        _ = NSApplication.shared
        let initialRect = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let canvas = AnnotationOverlayCanvasView(frame: initialRect)
        self.canvasView = canvas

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
        self.level = .floating
        self.sharingType = .none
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

        canvas.onDismissRequested = { [weak self] targetID in
            guard let self else { return }
            if let targetID {
                self.dismissAnnotation(id: targetID)
            } else {
                self.canvasView.clearAll()
                self.clearSnapshotForCurrentDisplay()
                self.syncMouseHoverMonitors()
            }
        }
    }

    public override var canBecomeKey: Bool {
        false
    }

    public override var canBecomeMain: Bool {
        false
    }

    public override func orderFrontRegardless() {
        super.orderFrontRegardless()
        refreshHoverFromCurrentMouseLocation()
    }

    public override func close() {
        canvasView.clearAll()
        snapshotsByDisplayID.removeAll()
        removeMouseHoverMonitors()
        self.ignoresMouseEvents = true
        super.close()
    }

    /// Clears all annotations across both the active canvas and every stored display snapshot.
    public func clearAllAnnotationsAcrossDisplays() {
        canvasView.clearAll()
        snapshotsByDisplayID.removeAll()
        syncMouseHoverMonitors()
    }

    /// Dismisses a single annotation by `id` and restores click-through state if no annotations remain.
    public func dismissAnnotation(id: String) {
        canvasView.removeAnnotation(id: id)
        removeIDFromCurrentDisplaySnapshot(id)
        syncMouseHoverMonitors()
    }

    /// Evaluates whether `overlayLocalPoint` (in flipped overlay-local coordinates) hovers over a dismiss pill,
    /// toggling `ignoresMouseEvents` to `false` only inside dismiss hit rects and `true` everywhere else.
    public func updatePointerHover(atOverlayPoint overlayLocalPoint: CGPoint) {
        guard activeAnnotationCount > 0 else {
            if !ignoresMouseEvents {
                ignoresMouseEvents = true
            }
            return
        }
        let hoveringDismiss = dismissHitRectsInOverlay.contains {
            $0.insetBy(dx: -2, dy: -2).contains(overlayLocalPoint)
        }
        let desiredIgnore = !hoveringDismiss
        if ignoresMouseEvents != desiredIgnore {
            ignoresMouseEvents = desiredIgnore
        }
    }

    /// Positions and sizes the full-display overlay panel to cover `display` in AppKit global screen space.
    /// Preserves per-display annotations in `snapshotsByDisplayID` and restores `display`'s saved drawings.
    public func attachToDisplay(_ display: DisplayGeometry, primaryScreenHeight: CGFloat? = nil) {
        let previousDisplay = attachedDisplay
        let didChangeDisplay = previousDisplay != nil && previousDisplay != display
        if let prev = previousDisplay {
            syncActiveOrderIntoDisplaySnapshot(displayID: prev.id)
        }

        self.attachedDisplay = display
        self.attachedPrimaryScreenHeight = primaryScreenHeight

        let originX = display.originX.isFinite ? display.originX : 0
        let originY = display.originY.isFinite ? display.originY : 0
        let width = (display.widthPoints.isFinite && display.widthPoints > 0) ? display.widthPoints : 1
        let height = (display.heightPoints.isFinite && display.heightPoints > 0) ? display.heightPoints : 1

        let cgDisplayRect = CGRect(x: originX, y: originY, width: width, height: height)
        let screenHeight = OverlayCoordinateSpace.resolvedPrimaryScreenHeight(primaryScreenHeight)
        let appKitFrame = OverlayCoordinateSpace.cgRectToAppKitGlobal(
            cgDisplayRect,
            primaryScreenHeight: screenHeight
        )

        setFrame(appKitFrame, display: true)
        canvasView.frame = NSRect(origin: .zero, size: appKitFrame.size)

        if didChangeDisplay {
            canvasView.clearAll()
            restoreSnapshotIfAvailable(for: display)
        } else if previousDisplay == nil, snapshotsByDisplayID[display.id] != nil {
            canvasView.clearAll()
            restoreSnapshotIfAvailable(for: display)
        }

        canvasView.relayoutClearPill()
        canvasView.needsDisplay = true
        syncMouseHoverMonitors()
    }

    /// Applies an overlay `DesktopAction` (`ink`, `shape`, `platter`, `label`, or `clearAnnotations`),
    /// upserting in-place when `id` matches an existing annotation.
    public func apply(_ action: DesktopAction, in display: DisplayGeometry) {
        if attachedDisplay != display {
            attachToDisplay(display, primaryScreenHeight: attachedPrimaryScreenHeight)
        }

        switch action {
        case let .ink(id, tool, points, colorHex, lineWidth):
            applyInk(
                id: id,
                tool: tool,
                points: points,
                colorHex: colorHex,
                lineWidth: lineWidth,
                in: display
            )

        case let .shape(id, shape, rect, points, colorHex, fillHex, lineWidth):
            applyShape(
                id: id,
                shape: shape,
                rect: rect,
                points: points,
                colorHex: colorHex,
                fillHex: fillHex,
                lineWidth: lineWidth,
                in: display
            )

        case let .platter(id, rect, title, body, tintHex, cornerRadius):
            applyPlatter(
                id: id,
                rect: rect,
                title: title,
                body: body,
                tintHex: tintHex,
                cornerRadius: cornerRadius,
                in: display
            )

        case let .label(id, point, text, style, colorHex, emphasized):
            applyLabel(
                id: id,
                point: point,
                text: text,
                style: style,
                colorHex: colorHex,
                emphasized: emphasized,
                in: display
            )

        case let .clearAnnotations(targetId):
            if let targetId {
                canvasView.removeAnnotation(id: targetId)
                removeIDFromCurrentDisplaySnapshot(targetId)
            } else {
                canvasView.clearAll()
                clearSnapshotForCurrentDisplay()
            }

        default:
            break
        }

        syncMouseHoverMonitors()
    }

    // MARK: - Mouse Hover Monitors (Click-Through Outside Dismiss Pills)

    private func syncMouseHoverMonitors() {
        onDismissHitRectsChanged?()
        if activeAnnotationCount == 0 {
            removeMouseHoverMonitors()
            if !ignoresMouseEvents {
                ignoresMouseEvents = true
            }
            return
        }

        if localMouseMonitor == nil {
            localMouseMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] event in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.refreshHoverFromCurrentMouseLocation()
                    }
                } else {
                    Task { @MainActor [weak self] in
                        self?.refreshHoverFromCurrentMouseLocation()
                    }
                }
                return event
            }
        }

        if globalMouseMonitor == nil {
            globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] _ in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.refreshHoverFromCurrentMouseLocation()
                    }
                } else {
                    Task { @MainActor [weak self] in
                        self?.refreshHoverFromCurrentMouseLocation()
                    }
                }
            }
        }

        refreshHoverFromCurrentMouseLocation()
    }

    private func refreshHoverFromCurrentMouseLocation() {
        guard isVisible else { return }
        let screenPoint = NSEvent.mouseLocation
        let windowPoint = convertPoint(fromScreen: screenPoint)
        let localPoint = canvasView.convert(windowPoint, from: nil)
        updatePointerHover(atOverlayPoint: localPoint)
    }

    private func removeMouseHoverMonitors() {
        if let localMouseMonitor {
            NSEvent.removeMonitor(localMouseMonitor)
            self.localMouseMonitor = nil
        }
        if let globalMouseMonitor {
            NSEvent.removeMonitor(globalMouseMonitor)
            self.globalMouseMonitor = nil
        }
    }

    // MARK: - Action Handlers

    private func nextAutoID(prefix: String) -> String {
        autoIDCounter &+= 1
        return "\(prefix)_auto_\(autoIDCounter)"
    }

    private func mapPoint(_ norm: NormalizedPoint, in display: DisplayGeometry) -> CGPoint {
        let cgGlobal = CoordinateMapper.toScreenPoint(norm, in: display)
        return OverlayCoordinateSpace.cgPointToOverlayLocal(cgGlobal, in: display)
    }

    private func mapRect(_ norm: NormalizedRect, in display: DisplayGeometry) -> CGRect {
        let cgGlobal = CoordinateMapper.toScreenRect(norm, in: display)
        return OverlayCoordinateSpace.cgRectToOverlayLocal(cgGlobal, in: display)
    }

    private func applyInk(
        id: String?,
        tool: InkTool,
        points: [NormalizedPoint],
        colorHex: String?,
        lineWidth: Double?,
        in display: DisplayGeometry
    ) {
        let localPoints = points.map { mapPoint($0, in: display) }
        let smoothed = InkInterpolator.smoothCatmullRom(localPoints, subdivisionsPerSegment: 8)
        guard !smoothed.isEmpty else { return }

        if tool == .eraser {
            let eraserWidth = sanitizedWidth(lineWidth, fallback: 24.0)
            canvasView.eraseIntersectingVectorAnnotations(
                eraserPolyline: smoothed,
                eraserRadius: eraserWidth * 0.5
            )
            syncActiveOrderIntoDisplaySnapshot(displayID: display.id)
            return
        }

        let resolvedID = id ?? nextAutoID(prefix: "ink")
        let strokeColor: NSColor
        let strokeWidth: CGFloat

        switch tool {
        case .pen:
            let defaultPen = NSColor(srgbRed: 0.14, green: 0.64, blue: 1.0, alpha: 0.96)
            strokeColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultPen)
            strokeWidth = sanitizedWidth(lineWidth, fallback: 3.5)

        case .highlighter:
            let defaultHighlighter = NSColor(srgbRed: 1.0, green: 0.90, blue: 0.18, alpha: 0.36)
            let parsed = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultHighlighter)
            strokeColor = parsed.alphaComponent > 0.55
                ? parsed.withAlphaComponent(0.36)
                : parsed
            strokeWidth = sanitizedWidth(lineWidth, fallback: 18.0)

        case .eraser:
            return
        }

        let payload = VectorAnnotationPayload.ink(
            points: smoothed,
            color: strokeColor,
            lineWidth: strokeWidth
        )
        canvasView.upsertVectorAnnotation(
            id: resolvedID,
            payload: payload,
            immediateReveal: isRestoringDisplaySnapshot
        )
        recordActionInDisplaySnapshot(
            displayID: display.id,
            id: resolvedID,
            action: .ink(
                id: resolvedID,
                tool: tool,
                points: points,
                colorHex: colorHex,
                lineWidth: lineWidth
            )
        )
    }

    private func applyShape(
        id: String?,
        shape: AnnotationShapeKind,
        rect: NormalizedRect?,
        points: [NormalizedPoint]?,
        colorHex: String?,
        fillHex: String?,
        lineWidth: Double?,
        in display: DisplayGeometry
    ) {
        let resolvedID = id ?? nextAutoID(prefix: "shape")
        let defaultStroke = NSColor(srgbRed: 0.18, green: 0.68, blue: 1.0, alpha: 0.96)
        let strokeColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultStroke)
        let fillColor: NSColor? = fillHex.map {
            OverlayCoordinateSpace.parseHexColor($0, defaultColor: strokeColor.withAlphaComponent(0.14))
        }
        let width = sanitizedWidth(lineWidth, fallback: 3.0)

        let mappedPoints = points?.map { mapPoint($0, in: display) } ?? []
        let mappedRect = rect.map { mapRect($0, in: display) }

        let geometry: VectorShapeGeometry?
        switch shape {
        case .circle:
            if let bounds = mappedRect ?? boundingRect(of: mappedPoints) {
                geometry = .circle(rect: bounds)
            } else {
                geometry = nil
            }

        case .box:
            if let bounds = mappedRect ?? boundingRect(of: mappedPoints) {
                geometry = .box(rect: bounds)
            } else {
                geometry = nil
            }

        case .arrow:
            if let endpoints = resolveDirectedEndpoints(points: mappedPoints, rawRect: rect, in: display) {
                geometry = .arrow(from: endpoints.start, to: endpoints.end)
            } else {
                geometry = nil
            }

        case .line:
            if let endpoints = resolveDirectedEndpoints(points: mappedPoints, rawRect: rect, in: display) {
                geometry = .line(from: endpoints.start, to: endpoints.end)
            } else {
                geometry = nil
            }

        case .polyline:
            if mappedPoints.count >= 2 {
                geometry = .polyline(points: mappedPoints)
            } else if let r = mappedRect {
                geometry = .polyline(points: [
                    CGPoint(x: r.minX, y: r.minY),
                    CGPoint(x: r.maxX, y: r.minY),
                    CGPoint(x: r.maxX, y: r.maxY),
                    CGPoint(x: r.minX, y: r.maxY)
                ])
            } else {
                geometry = nil
            }
        }

        guard let geometry else { return }
        let payload = VectorAnnotationPayload.shape(
            geometry: geometry,
            strokeColor: strokeColor,
            fillColor: fillColor,
            lineWidth: width
        )
        canvasView.upsertVectorAnnotation(
            id: resolvedID,
            payload: payload,
            immediateReveal: isRestoringDisplaySnapshot
        )
        recordActionInDisplaySnapshot(
            displayID: display.id,
            id: resolvedID,
            action: .shape(
                id: resolvedID,
                shape: shape,
                rect: rect,
                points: points,
                colorHex: colorHex,
                fillHex: fillHex,
                lineWidth: lineWidth
            )
        )
    }

    private func applyPlatter(
        id: String?,
        rect: NormalizedRect,
        title: String,
        body: String,
        tintHex: String?,
        cornerRadius: Double?,
        in display: DisplayGeometry
    ) {
        let resolvedID = id ?? nextAutoID(prefix: "platter")
        let rawLocalRect = mapRect(rect, in: display)
        let pad: CGFloat = 14
        let platterWidth = max(180, rawLocalRect.width)
        let innerBodyWidth = max(60, platterWidth - pad * 2)

        let bodyAttr = SFSymbolLabelParser.buildAttributedString(
            body,
            font: .systemFont(ofSize: 13, weight: .regular),
            color: NSColor.white.withAlphaComponent(0.92)
        )
        let measuredBody = bodyAttr.boundingRect(
            with: NSSize(width: innerBodyWidth, height: 2_000),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        )
        let headerAllowance: CGFloat = title.isEmpty ? 24 : 30
        let requiredHeight = ceil(measuredBody.height) + pad * 2 + headerAllowance
        let platterHeight = max(max(76, rawLocalRect.height), requiredHeight)

        let platterFrame = clampedOverlayFrame(
            CGRect(
                x: rawLocalRect.origin.x,
                y: rawLocalRect.origin.y,
                width: platterWidth,
                height: platterHeight
            ),
            canvasSize: canvasView.bounds.size
        )

        let radius = (cornerRadius != nil && cornerRadius!.isFinite && cornerRadius! >= 0)
            ? CGFloat(cornerRadius!)
            : 18.0
        let defaultTint = NSColor(srgbRed: 0.08, green: 0.45, blue: 0.95, alpha: 0.22)
        let tintColor: NSColor? = tintHex != nil
            ? OverlayCoordinateSpace.parseHexColor(tintHex, defaultColor: defaultTint)
            : nil

        canvasView.upsertPlatterAnnotation(
            id: resolvedID,
            frame: platterFrame,
            title: title,
            bodyAttributed: bodyAttr,
            tintColor: tintColor,
            cornerRadius: radius
        )
        recordActionInDisplaySnapshot(
            displayID: display.id,
            id: resolvedID,
            action: .platter(
                id: resolvedID,
                rect: rect,
                title: title,
                body: body,
                tintHex: tintHex,
                cornerRadius: cornerRadius
            )
        )
    }

    private func applyLabel(
        id: String?,
        point: NormalizedPoint,
        text: String,
        style: String?,
        colorHex: String?,
        emphasized: Bool?,
        in display: DisplayGeometry
    ) {
        let resolvedID = id ?? nextAutoID(prefix: "label")
        let anchor = mapPoint(point, in: display)
        let font = Self.resolveTypographyFont(style: style, emphasized: emphasized ?? false)
        let textColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: .white)
        let attributed = SFSymbolLabelParser.buildAttributedString(
            text,
            font: font,
            color: textColor
        )

        let maxTextWidth = max(160, min(420, canvasView.bounds.width - 32))
        let measured = attributed.boundingRect(
            with: NSSize(width: maxTextWidth, height: 800),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        )
        let padX: CGFloat = 14
        let padY: CGFloat = 7
        let pillWidth = ceil(max(36, min(maxTextWidth, measured.width + 2))) + padX * 2
        let pillHeight = ceil(max(font.pointSize + 4, measured.height + 2)) + padY * 2

        let rawFrame = CGRect(
            x: anchor.x,
            y: anchor.y - pillHeight * 0.5,
            width: pillWidth,
            height: pillHeight
        )
        let clampedFrame = clampedOverlayFrame(rawFrame, canvasSize: canvasView.bounds.size)

        canvasView.upsertLabelAnnotation(
            id: resolvedID,
            frame: clampedFrame,
            attributedText: attributed,
            padding: NSEdgeInsets(top: padY, left: padX, bottom: padY, right: padX)
        )
        recordActionInDisplaySnapshot(
            displayID: display.id,
            id: resolvedID,
            action: .label(
                id: resolvedID,
                point: point,
                text: text,
                style: style,
                colorHex: colorHex,
                emphasized: emphasized
            )
        )
    }

    // MARK: - Per-Display Annotation Persistence Helpers

    private func recordActionInDisplaySnapshot(
        displayID: UInt32,
        id: String,
        action: DesktopAction
    ) {
        guard !isRestoringDisplaySnapshot else { return }
        var snapshot = snapshotsByDisplayID[displayID] ?? DisplayAnnotationSnapshot(displayID: displayID)
        if !snapshot.orderedIDs.contains(id) {
            snapshot.orderedIDs.append(id)
        }
        snapshot.actionsByID[id] = action
        snapshotsByDisplayID[displayID] = snapshot
    }

    private func syncActiveOrderIntoDisplaySnapshot(displayID: UInt32) {
        guard !isRestoringDisplaySnapshot else { return }
        guard var snapshot = snapshotsByDisplayID[displayID] else { return }
        let liveIDs = canvasView.orderedIDs
        let liveSet = Set(liveIDs)
        snapshot.orderedIDs = liveIDs
        snapshot.actionsByID = snapshot.actionsByID.filter { liveSet.contains($0.key) }
        if snapshot.orderedIDs.isEmpty {
            snapshotsByDisplayID.removeValue(forKey: displayID)
        } else {
            snapshotsByDisplayID[displayID] = snapshot
        }
    }

    private func removeIDFromCurrentDisplaySnapshot(_ id: String) {
        guard !isRestoringDisplaySnapshot, let displayID = attachedDisplay?.id else { return }
        guard var snapshot = snapshotsByDisplayID[displayID] else { return }
        snapshot.orderedIDs.removeAll { $0 == id }
        snapshot.actionsByID.removeValue(forKey: id)
        if snapshot.orderedIDs.isEmpty {
            snapshotsByDisplayID.removeValue(forKey: displayID)
        } else {
            snapshotsByDisplayID[displayID] = snapshot
        }
    }

    private func clearSnapshotForCurrentDisplay() {
        guard !isRestoringDisplaySnapshot, let displayID = attachedDisplay?.id else { return }
        snapshotsByDisplayID.removeValue(forKey: displayID)
    }

    private func restoreSnapshotIfAvailable(for display: DisplayGeometry) {
        guard let snapshot = snapshotsByDisplayID[display.id], !snapshot.orderedIDs.isEmpty else {
            return
        }
        isRestoringDisplaySnapshot = true
        defer { isRestoringDisplaySnapshot = false }

        for id in snapshot.orderedIDs {
            guard let savedAction = snapshot.actionsByID[id] else { continue }
            apply(savedAction, in: display)
        }
    }

    // MARK: - Geometry & Typography Helpers

    private func resolveDirectedEndpoints(
        points: [CGPoint],
        rawRect: NormalizedRect?,
        in display: DisplayGeometry
    ) -> (start: CGPoint, end: CGPoint)? {
        if let first = points.first, let last = points.last, points.count >= 2 {
            return (first, last)
        }
        if let rawRect {
            let start = mapPoint(NormalizedPoint(x: rawRect.x1, y: rawRect.y1), in: display)
            let end = mapPoint(NormalizedPoint(x: rawRect.x2, y: rawRect.y2), in: display)
            return (start, end)
        }
        return nil
    }

    private func boundingRect(of points: [CGPoint]) -> CGRect? {
        guard let first = points.first else { return nil }
        var minX = first.x
        var minY = first.y
        var maxX = first.x
        var maxY = first.y
        for p in points.dropFirst() {
            minX = min(minX, p.x)
            minY = min(minY, p.y)
            maxX = max(maxX, p.x)
            maxY = max(maxY, p.y)
        }
        return CGRect(x: minX, y: minY, width: max(0, maxX - minX), height: max(0, maxY - minY))
    }

    private func clampedOverlayFrame(_ rect: CGRect, canvasSize: CGSize) -> CGRect {
        guard canvasSize.width > 0, canvasSize.height > 0 else {
            return rect
        }
        let width = min(rect.width, canvasSize.width)
        let height = min(rect.height, canvasSize.height)
        let x = min(max(0, rect.origin.x), max(0, canvasSize.width - width))
        let y = min(max(0, rect.origin.y), max(0, canvasSize.height - height))
        return CGRect(x: x, y: y, width: width, height: height)
    }

    private func sanitizedWidth(_ raw: Double?, fallback: CGFloat) -> CGFloat {
        guard let raw, raw.isFinite, raw > 0 else {
            return fallback
        }
        return CGFloat(min(max(raw, 0.5), 120.0))
    }

    /// Maps the 11 supported co-pilot typography styles (`largeTitle`, `title1..3`, `headline`,
    /// `body`, `callout`, `subheadline`, `footnote`, `caption1..2`) to crisp macOS system fonts.
    internal static func resolveTypographyFont(style: String?, emphasized: Bool) -> NSFont {
        switch style {
        case "largeTitle":
            return .systemFont(ofSize: 26, weight: emphasized ? .bold : .regular)
        case "title1":
            return .systemFont(ofSize: 22, weight: emphasized ? .bold : .regular)
        case "title2":
            return .systemFont(ofSize: 17, weight: emphasized ? .bold : .semibold)
        case "title3":
            return .systemFont(ofSize: 15, weight: emphasized ? .semibold : .regular)
        case "headline":
            return .systemFont(ofSize: 13, weight: emphasized ? .bold : .semibold)
        case "callout":
            return .systemFont(ofSize: 12, weight: emphasized ? .semibold : .regular)
        case "subheadline":
            return .systemFont(ofSize: 11, weight: emphasized ? .semibold : .regular)
        case "footnote":
            return .systemFont(ofSize: 10, weight: emphasized ? .semibold : .regular)
        case "caption1":
            return .systemFont(ofSize: 10, weight: emphasized ? .semibold : .regular)
        case "caption2":
            return .systemFont(ofSize: 9, weight: emphasized ? .semibold : .medium)
        case "body", nil, _:
            return .systemFont(ofSize: 13, weight: emphasized ? .semibold : .regular)
        }
    }
}

// MARK: - Internal Overlay Representations & CADisplayLink Canvas

private enum VectorShapeGeometry {
    case circle(rect: CGRect)
    case box(rect: CGRect)
    case arrow(from: CGPoint, to: CGPoint)
    case line(from: CGPoint, to: CGPoint)
    case polyline(points: [CGPoint])

    func hitTestPolylines() -> [[CGPoint]] {
        switch self {
        case let .circle(rect):
            return [Self.sampleEllipsePerimeter(in: rect, segments: 64)]

        case let .box(rect):
            return [Self.sampleRoundedRectPerimeter(in: rect)]

        case let .line(from, to):
            return [[from, to]]

        case let .polyline(points):
            return [points]

        case let .arrow(from, to):
            let wings = Self.arrowHeadWings(from: from, to: to)
            return [
                [from, to],
                [wings.left, to, wings.right]
            ]
        }
    }

    static func sampleEllipsePerimeter(in rect: CGRect, segments: Int) -> [CGPoint] {
        let count = max(12, segments)
        let cx = rect.midX
        let cy = rect.midY
        let rx = rect.width * 0.5
        let ry = rect.height * 0.5
        var pts: [CGPoint] = []
        pts.reserveCapacity(count + 1)
        for i in 0...count {
            let angle = -Double.pi * 0.5 + (Double(i) / Double(count)) * (Double.pi * 2.0)
            pts.append(CGPoint(
                x: cx + rx * CGFloat(cos(angle)),
                y: cy + ry * CGFloat(sin(angle))
            ))
        }
        return pts
    }

    static func sampleRoundedRectPerimeter(in rect: CGRect) -> [CGPoint] {
        let radius = min(8.0, min(rect.width, rect.height) * 0.14)
        if radius <= 0.5 {
            return [
                CGPoint(x: rect.minX, y: rect.minY),
                CGPoint(x: rect.maxX, y: rect.minY),
                CGPoint(x: rect.maxX, y: rect.maxY),
                CGPoint(x: rect.minX, y: rect.maxY),
                CGPoint(x: rect.minX, y: rect.minY)
            ]
        }

        var pts: [CGPoint] = []
        let arcSteps = 6
        let corners: [(center: CGPoint, startAngle: Double)] = [
            (CGPoint(x: rect.maxX - radius, y: rect.minY + radius), -Double.pi * 0.5),
            (CGPoint(x: rect.maxX - radius, y: rect.maxY - radius), 0.0),
            (CGPoint(x: rect.minX + radius, y: rect.maxY - radius), Double.pi * 0.5),
            (CGPoint(x: rect.minX + radius, y: rect.minY + radius), Double.pi)
        ]

        for corner in corners {
            for step in 0...arcSteps {
                let theta = corner.startAngle + (Double(step) / Double(arcSteps)) * (Double.pi * 0.5)
                pts.append(CGPoint(
                    x: corner.center.x + radius * CGFloat(cos(theta)),
                    y: corner.center.y + radius * CGFloat(sin(theta))
                ))
            }
        }
        if let first = pts.first {
            pts.append(first)
        }
        return pts
    }

    static func arrowHeadWings(from: CGPoint, to: CGPoint) -> (left: CGPoint, right: CGPoint) {
        let dx = Double(to.x - from.x)
        let dy = Double(to.y - from.y)
        let len = hypot(dx, dy)
        let headLength = min(22.0, max(10.0, len * 0.24))
        let baseAngle = len > 1e-5 ? atan2(dy, dx) : 0.0
        let spread = Double.pi / 6.5

        let left = CGPoint(
            x: to.x - CGFloat(headLength * cos(baseAngle - spread)),
            y: to.y - CGFloat(headLength * sin(baseAngle - spread))
        )
        let right = CGPoint(
            x: to.x - CGFloat(headLength * cos(baseAngle + spread)),
            y: to.y - CGFloat(headLength * sin(baseAngle + spread))
        )
        return (left, right)
    }
}

private enum VectorAnnotationPayload {
    case ink(points: [CGPoint], color: NSColor, lineWidth: CGFloat)
    case shape(
        geometry: VectorShapeGeometry,
        strokeColor: NSColor,
        fillColor: NSColor?,
        lineWidth: CGFloat
    )

    var lineWidth: CGFloat {
        switch self {
        case let .ink(_, _, width):
            return width
        case let .shape(_, _, _, width):
            return width
        }
    }

    func hitTestPolylines() -> [[CGPoint]] {
        switch self {
        case let .ink(points, _, _):
            return [points]
        case let .shape(geometry, _, _, _):
            return geometry.hitTestPolylines()
        }
    }
}

@MainActor
private final class PlatterCardItem: NSObject {
    let id: String
    let glassView: ProgressiveGlassView
    let titleField: NSTextField
    let bodyField: NSTextField
    let dismissButton: NSButton
    private let onDismiss: @MainActor (String) -> Void

    init(
        id: String,
        frame: CGRect,
        title: String,
        bodyAttributed: NSAttributedString,
        tintColor: NSColor?,
        cornerRadius: CGFloat,
        onDismiss: @escaping @MainActor (String) -> Void
    ) {
        self.id = id
        self.onDismiss = onDismiss

        let glass = ProgressiveGlassView(
            frame: frame,
            cornerRadius: cornerRadius,
            tintColor: tintColor,
            forceFallbackVisualEffect: true
        )
        let titleField = NSTextField(labelWithString: "")
        titleField.lineBreakMode = .byTruncatingTail
        glass.contentView.addSubview(titleField)

        let bodyField = NSTextField(wrappingLabelWithString: "")
        bodyField.maximumNumberOfLines = 0
        bodyField.lineBreakMode = .byWordWrapping
        bodyField.cell?.wraps = true
        bodyField.cell?.isScrollable = false
        glass.contentView.addSubview(bodyField)

        let dismissBtn = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
        dismissBtn.title = "×"
        dismissBtn.bezelStyle = .circular
        dismissBtn.isBordered = false
        dismissBtn.wantsLayer = true
        dismissBtn.layer?.cornerRadius = 11
        dismissBtn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.16).cgColor
        dismissBtn.contentTintColor = .white
        dismissBtn.font = .systemFont(ofSize: 13, weight: .bold)

        self.glassView = glass
        self.titleField = titleField
        self.bodyField = bodyField
        self.dismissButton = dismissBtn

        super.init()

        dismissBtn.target = self
        dismissBtn.action = #selector(handleDismissClicked)
        glass.contentView.addSubview(dismissBtn)

        update(
            frame: frame,
            title: title,
            bodyAttributed: bodyAttributed,
            tintColor: tintColor,
            cornerRadius: cornerRadius
        )
    }

    @objc private func handleDismissClicked() {
        onDismiss(id)
    }

    func update(
        frame: CGRect,
        title: String,
        bodyAttributed: NSAttributedString,
        tintColor: NSColor?,
        cornerRadius: CGFloat
    ) {
        glassView.frame = frame
        glassView.cornerRadius = cornerRadius
        glassView.tintColor = tintColor

        let pad: CGFloat = 14
        let dismissSize: CGFloat = 22
        // Note: glassView.contentView is unflipped (bottom-left origin)
        dismissButton.frame = NSRect(
            x: max(pad, frame.width - pad - dismissSize),
            y: max(pad, frame.height - pad - dismissSize),
            width: dismissSize,
            height: dismissSize
        )

        let innerWidth = max(40, frame.width - pad * 2)
        let titleWidth = max(40, innerWidth - dismissSize - 6)

        if title.isEmpty {
            titleField.isHidden = true
            bodyField.frame = NSRect(
                x: pad,
                y: pad,
                width: innerWidth,
                height: max(20, frame.height - pad * 2 - 20)
            )
        } else {
            titleField.isHidden = false
            titleField.attributedStringValue = SFSymbolLabelParser.buildAttributedString(
                title,
                font: .systemFont(ofSize: 15, weight: .semibold),
                color: .white
            )
            titleField.frame = NSRect(
                x: pad,
                y: frame.height - pad - 22,
                width: titleWidth,
                height: 22
            )
            let bodyHeight = max(20, frame.height - pad * 2 - 28)
            bodyField.frame = NSRect(
                x: pad,
                y: pad,
                width: innerWidth,
                height: bodyHeight
            )
        }

        bodyField.attributedStringValue = bodyAttributed
    }
}

@MainActor
private final class LabelPillItem {
    let glassView: ProgressiveGlassView
    let textField: NSTextField

    init(
        frame: CGRect,
        attributedText: NSAttributedString,
        padding: NSEdgeInsets
    ) {
        let glass = ProgressiveGlassView(
            frame: frame,
            cornerRadius: min(18, frame.height * 0.5),
            tintColor: NSColor(srgbRed: 0.06, green: 0.08, blue: 0.14, alpha: 0.28)
        )
        let field = NSTextField(wrappingLabelWithString: "")
        field.maximumNumberOfLines = 0
        field.lineBreakMode = .byWordWrapping
        field.cell?.wraps = true
        field.cell?.isScrollable = false
        glass.contentView.addSubview(field)

        self.glassView = glass
        self.textField = field
        update(frame: frame, attributedText: attributedText, padding: padding)
    }

    func update(
        frame: CGRect,
        attributedText: NSAttributedString,
        padding: NSEdgeInsets
    ) {
        glassView.frame = frame
        glassView.cornerRadius = min(18, frame.height * 0.5)
        textField.attributedStringValue = attributedText
        textField.frame = NSRect(
            x: padding.left,
            y: padding.bottom,
            width: max(10, frame.width - padding.left - padding.right),
            height: max(10, frame.height - padding.top - padding.bottom)
        )
    }
}

@MainActor
private enum AnnotationEntry {
    case vector(
        payload: VectorAnnotationPayload,
        revealStartTime: CFTimeInterval,
        revealProgress: CGFloat
    )
    case platter(PlatterCardItem)
    case label(LabelPillItem)
}

@MainActor
private final class DisplayLinkProxy: NSObject {
    weak var owner: AnnotationOverlayCanvasView?

    @objc func handleDisplayLink(_ link: CADisplayLink) {
        guard let owner else {
            link.invalidate()
            return
        }
        owner.stepDisplayLink(timestamp: link.timestamp)
    }
}

@MainActor
private final class AnnotationOverlayCanvasView: NSView {
    private(set) var orderedIDs: [String] = []
    private var entries: [String: AnnotationEntry] = [:]
    private let displayLinkProxy = DisplayLinkProxy()
    private var activeDisplayLink: CADisplayLink?

    var onDismissRequested: (@MainActor (String?) -> Void)?

    private var clearAllPillView: ProgressiveGlassView?
    private var clearAllButton: NSButton?

    override var isFlipped: Bool {
        true
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        self.wantsLayer = true
        self.layer?.backgroundColor = NSColor.clear.cgColor
        self.displayLinkProxy.owner = self
        setupClearAllPill()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            stopDisplayLink()
        } else {
            ensureDisplayLinkRunningIfNeeded()
        }
    }

    /// Click-through hit-testing: ONLY active dismiss controls (`"× Clear"` pill and per-platter `"×"` buttons)
    /// accept mouse events; platter bodies, labels, and ink/shape drawings pass straight through.
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !orderedIDs.isEmpty else { return nil }
        let localPoint = superview != nil ? convert(point, from: superview) : point
        guard bounds.contains(localPoint) else { return nil }

        if let clearPill = clearAllPillView,
           !clearPill.isHidden,
           clearPill.frame.contains(localPoint),
           let clearButton = clearAllButton {
            return clearButton
        }

        // Hit-test platter dismiss buttons in reverse order (topmost platter first)
        for id in orderedIDs.reversed() {
            guard case let .platter(item) = entries[id] else { continue }
            let pointInButton = item.dismissButton.convert(localPoint, from: self)
            if item.dismissButton.bounds.contains(pointInButton) {
                return item.dismissButton
            }
        }

        return nil
    }

    func dismissHitRectsInCanvas() -> [CGRect] {
        guard !orderedIDs.isEmpty else { return [] }
        var rects: [CGRect] = []

        if let clearPill = clearAllPillView, !clearPill.isHidden {
            rects.append(clearPill.frame)
        }

        for id in orderedIDs {
            guard case let .platter(item) = entries[id] else { continue }
            item.glassView.layoutSubtreeIfNeeded()
            let rectInCanvas = convert(item.dismissButton.bounds, from: item.dismissButton)
            rects.append(rectInCanvas)
        }
        return rects
    }

    func relayoutClearPill() {
        guard let clearPill = clearAllPillView else { return }
        let pillWidth: CGFloat = 86
        let pillHeight: CGFloat = 28
        let x = max(12, bounds.width - pillWidth - 18)
        let y: CGFloat = 18
        clearPill.frame = NSRect(x: x, y: y, width: pillWidth, height: pillHeight)
        clearAllButton?.frame = NSRect(x: 0, y: 0, width: pillWidth, height: pillHeight)
        clearPill.isHidden = orderedIDs.isEmpty
    }

    private func setupClearAllPill() {
        let pillSize = NSSize(width: 86, height: 28)
        let pill = ProgressiveGlassView(
            frame: NSRect(origin: .zero, size: pillSize),
            cornerRadius: 14,
            tintColor: NSColor(srgbRed: 0.08, green: 0.10, blue: 0.16, alpha: 0.30),
            forceFallbackVisualEffect: true
        )
        pill.isHidden = true

        let btn = NSButton(
            title: "× Clear",
            target: self,
            action: #selector(handleClearAllButtonClicked)
        )
        btn.isBordered = false
        btn.font = .systemFont(ofSize: 12, weight: .semibold)
        btn.contentTintColor = .white
        btn.frame = NSRect(origin: .zero, size: pillSize)
        pill.contentView.addSubview(btn)

        addSubview(pill)
        self.clearAllPillView = pill
        self.clearAllButton = btn
        relayoutClearPill()
    }

    @objc private func handleClearAllButtonClicked() {
        onDismissRequested?(nil)
    }

    func upsertVectorAnnotation(
        id: String,
        payload: VectorAnnotationPayload,
        immediateReveal: Bool = false
    ) {
        let now = CACurrentMediaTime()
        let initialProgress: CGFloat = immediateReveal ? 1.0 : 0.0
        if let existing = entries[id] {
            switch existing {
            case let .vector(_, existingStart, existingProgress):
                entries[id] = .vector(
                    payload: payload,
                    revealStartTime: existingStart,
                    revealProgress: immediateReveal ? 1.0 : existingProgress
                )
            case let .platter(item):
                item.glassView.removeFromSuperview()
                entries[id] = .vector(payload: payload, revealStartTime: now, revealProgress: initialProgress)
            case let .label(item):
                item.glassView.removeFromSuperview()
                entries[id] = .vector(payload: payload, revealStartTime: now, revealProgress: initialProgress)
            }
        } else {
            orderedIDs.append(id)
            entries[id] = .vector(payload: payload, revealStartTime: now, revealProgress: initialProgress)
        }

        relayoutClearPill()
        ensureDisplayLinkRunningIfNeeded()
        needsDisplay = true
    }

    func upsertPlatterAnnotation(
        id: String,
        frame: CGRect,
        title: String,
        bodyAttributed: NSAttributedString,
        tintColor: NSColor?,
        cornerRadius: CGFloat
    ) {
        if let existing = entries[id] {
            switch existing {
            case let .platter(item):
                item.update(
                    frame: frame,
                    title: title,
                    bodyAttributed: bodyAttributed,
                    tintColor: tintColor,
                    cornerRadius: cornerRadius
                )
                relayoutClearPill()
                return
            case .vector:
                needsDisplay = true
            case let .label(item):
                item.glassView.removeFromSuperview()
            }
        } else {
            orderedIDs.append(id)
        }

        let item = PlatterCardItem(
            id: id,
            frame: frame,
            title: title,
            bodyAttributed: bodyAttributed,
            tintColor: tintColor,
            cornerRadius: cornerRadius
        ) { [weak self] platterID in
            self?.onDismissRequested?(platterID)
        }
        if let clearPill = clearAllPillView {
            addSubview(item.glassView, positioned: .below, relativeTo: clearPill)
        } else {
            addSubview(item.glassView)
        }
        entries[id] = .platter(item)
        relayoutClearPill()
        stopDisplayLinkIfIdle()
    }

    func upsertLabelAnnotation(
        id: String,
        frame: CGRect,
        attributedText: NSAttributedString,
        padding: NSEdgeInsets
    ) {
        if let existing = entries[id] {
            switch existing {
            case let .label(item):
                item.update(frame: frame, attributedText: attributedText, padding: padding)
                relayoutClearPill()
                return
            case .vector:
                needsDisplay = true
            case let .platter(item):
                item.glassView.removeFromSuperview()
            }
        } else {
            orderedIDs.append(id)
        }

        let item = LabelPillItem(frame: frame, attributedText: attributedText, padding: padding)
        if let clearPill = clearAllPillView {
            addSubview(item.glassView, positioned: .below, relativeTo: clearPill)
        } else {
            addSubview(item.glassView)
        }
        entries[id] = .label(item)
        relayoutClearPill()
        stopDisplayLinkIfIdle()
    }

    func eraseIntersectingVectorAnnotations(eraserPolyline: [CGPoint], eraserRadius: CGFloat) {
        guard !eraserPolyline.isEmpty else { return }

        var idsToRemove: Set<String> = []
        for id in orderedIDs {
            guard case let .vector(payload, _, _) = entries[id] else { continue }
            let threshold = eraserRadius + payload.lineWidth * 0.5
            let contours = payload.hitTestPolylines()
            if contours.contains(where: { Self.polylinesIntersect($0, eraserPolyline, maxDistance: threshold) }) {
                idsToRemove.insert(id)
            }
        }

        guard !idsToRemove.isEmpty else { return }
        orderedIDs.removeAll { idsToRemove.contains($0) }
        for id in idsToRemove {
            entries.removeValue(forKey: id)
        }
        relayoutClearPill()
        stopDisplayLinkIfIdle()
        needsDisplay = true
    }

    func removeAnnotation(id: String) {
        guard let removed = entries.removeValue(forKey: id) else { return }
        orderedIDs.removeAll { $0 == id }
        switch removed {
        case .vector:
            needsDisplay = true
        case let .platter(item):
            item.glassView.removeFromSuperview()
        case let .label(item):
            item.glassView.removeFromSuperview()
        }
        relayoutClearPill()
        stopDisplayLinkIfIdle()
    }

    func clearAll() {
        for entry in entries.values {
            switch entry {
            case .vector:
                break
            case let .platter(item):
                item.glassView.removeFromSuperview()
            case let .label(item):
                item.glassView.removeFromSuperview()
            }
        }
        entries.removeAll()
        orderedIDs.removeAll()
        relayoutClearPill()
        stopDisplayLink()
        needsDisplay = true
    }

    // MARK: - CADisplayLink Stroke Reveal Animation

    private var hasIncompleteVectorReveal: Bool {
        entries.values.contains { entry in
            if case let .vector(_, _, progress) = entry {
                return progress < 1.0
            }
            return false
        }
    }

    private func ensureDisplayLinkRunningIfNeeded() {
        guard window != nil, hasIncompleteVectorReveal else {
            stopDisplayLinkIfIdle()
            return
        }
        guard activeDisplayLink == nil else { return }
        let link = self.displayLink(
            target: displayLinkProxy,
            selector: #selector(DisplayLinkProxy.handleDisplayLink(_:))
        )
        link.add(to: .main, forMode: .common)
        activeDisplayLink = link
    }

    private func stopDisplayLink() {
        activeDisplayLink?.invalidate()
        activeDisplayLink = nil
    }

    private func stopDisplayLinkIfIdle() {
        if window == nil || !hasIncompleteVectorReveal {
            stopDisplayLink()
        }
    }

    fileprivate func stepDisplayLink(timestamp: CFTimeInterval) {
        guard window != nil else {
            stopDisplayLink()
            return
        }

        let now = CACurrentMediaTime()
        var stillAnimating = false

        for id in orderedIDs {
            guard case let .vector(payload, startTime, currentProgress) = entries[id] else {
                continue
            }
            if currentProgress >= 1.0 {
                continue
            }
            let elapsed = max(0, now - startTime)
            let linear = min(1.0, elapsed / DesktopAnnotationOverlay.strokeRevealDuration)
            // Cubic ease-out for responsive, crisp stroke reveal
            let eased = CGFloat(1.0 - pow(1.0 - linear, 3.0))
            entries[id] = .vector(
                payload: payload,
                revealStartTime: startTime,
                revealProgress: eased
            )
            if linear < 1.0 {
                stillAnimating = true
            }
        }

        needsDisplay = true
        if !stillAnimating {
            stopDisplayLink()
        }
    }

    // MARK: - Drawing

    override func draw(_ dirtyRect: NSRect) {
        guard let cgContext = NSGraphicsContext.current?.cgContext else { return }

        for id in orderedIDs {
            guard case let .vector(payload, _, rawProgress) = entries[id] else {
                continue
            }
            // Guarantee even freshly inserted strokes before the first displayLink tick render a visible seed
            let progress = max(0.04, min(1.0, rawProgress))

            switch payload {
            case let .ink(points, color, lineWidth):
                Self.strokePartialPolyline(
                    points,
                    progress: progress,
                    color: color,
                    lineWidth: lineWidth,
                    in: cgContext
                )

            case let .shape(geometry, strokeColor, fillColor, lineWidth):
                Self.drawShape(
                    geometry,
                    progress: progress,
                    strokeColor: strokeColor,
                    fillColor: fillColor,
                    lineWidth: lineWidth,
                    in: cgContext
                )
            }
        }
    }

    private static func drawShape(
        _ geometry: VectorShapeGeometry,
        progress: CGFloat,
        strokeColor: NSColor,
        fillColor: NSColor?,
        lineWidth: CGFloat,
        in context: CGContext
    ) {
        switch geometry {
        case let .circle(rect):
            if let fillColor {
                context.saveGState()
                context.setFillColor(fillColor.withAlphaComponent(fillColor.alphaComponent * progress).cgColor)
                context.fillEllipse(in: rect)
                context.restoreGState()
            }
            if progress >= 0.999 {
                context.saveGState()
                context.setStrokeColor(strokeColor.cgColor)
                context.setLineWidth(lineWidth)
                context.strokeEllipse(in: rect)
                context.restoreGState()
            } else {
                let perimeter = VectorShapeGeometry.sampleEllipsePerimeter(in: rect, segments: 64)
                strokePartialPolyline(
                    perimeter,
                    progress: progress,
                    color: strokeColor,
                    lineWidth: lineWidth,
                    in: context
                )
            }

        case let .box(rect):
            let radius = min(8.0, min(rect.width, rect.height) * 0.14)
            let boxPath = CGPath(
                roundedRect: rect,
                cornerWidth: radius,
                cornerHeight: radius,
                transform: nil
            )
            if let fillColor {
                context.saveGState()
                context.setFillColor(fillColor.withAlphaComponent(fillColor.alphaComponent * progress).cgColor)
                context.addPath(boxPath)
                context.fillPath()
                context.restoreGState()
            }
            if progress >= 0.999 {
                context.saveGState()
                context.setStrokeColor(strokeColor.cgColor)
                context.setLineWidth(lineWidth)
                context.setLineJoin(.round)
                context.addPath(boxPath)
                context.strokePath()
                context.restoreGState()
            } else {
                let perimeter = VectorShapeGeometry.sampleRoundedRectPerimeter(in: rect)
                strokePartialPolyline(
                    perimeter,
                    progress: progress,
                    color: strokeColor,
                    lineWidth: lineWidth,
                    in: context
                )
            }

        case let .line(from, to):
            strokePartialPolyline(
                [from, to],
                progress: progress,
                color: strokeColor,
                lineWidth: lineWidth,
                in: context
            )

        case let .polyline(points):
            strokePartialPolyline(
                points,
                progress: progress,
                color: strokeColor,
                lineWidth: lineWidth,
                in: context
            )

        case let .arrow(from, to):
            let shaftProgress = min(1.0, progress / 0.78)
            strokePartialPolyline(
                [from, to],
                progress: shaftProgress,
                color: strokeColor,
                lineWidth: lineWidth,
                in: context
            )
            if progress > 0.72 {
                let headProgress = min(1.0, (progress - 0.72) / 0.28)
                let wings = VectorShapeGeometry.arrowHeadWings(from: from, to: to)
                strokePartialPolyline(
                    [to, wings.left],
                    progress: headProgress,
                    color: strokeColor,
                    lineWidth: lineWidth,
                    in: context
                )
                strokePartialPolyline(
                    [to, wings.right],
                    progress: headProgress,
                    color: strokeColor,
                    lineWidth: lineWidth,
                    in: context
                )
            }
        }
    }

    private static func strokePartialPolyline(
        _ points: [CGPoint],
        progress: CGFloat,
        color: NSColor,
        lineWidth: CGFloat,
        in context: CGContext
    ) {
        guard let first = points.first else { return }

        context.saveGState()
        defer { context.restoreGState() }

        if points.count == 1 {
            context.setFillColor(color.cgColor)
            let r = lineWidth * 0.5
            context.fillEllipse(in: CGRect(x: first.x - r, y: first.y - r, width: r * 2, height: r * 2))
            return
        }

        context.setStrokeColor(color.cgColor)
        context.setLineWidth(lineWidth)
        context.setLineCap(.round)
        context.setLineJoin(.round)

        if progress >= 0.999 {
            context.move(to: first)
            for point in points.dropFirst() {
                context.addLine(to: point)
            }
            context.strokePath()
            return
        }

        var totalLength: CGFloat = 0
        for idx in 0..<(points.count - 1) {
            let a = points[idx]
            let b = points[idx + 1]
            totalLength += hypot(b.x - a.x, b.y - a.y)
        }

        guard totalLength > 1e-4 else {
            context.setFillColor(color.cgColor)
            let r = lineWidth * 0.5
            context.fillEllipse(in: CGRect(x: first.x - r, y: first.y - r, width: r * 2, height: r * 2))
            return
        }

        let targetLength = totalLength * max(0, min(1, progress))
        var remaining = targetLength

        context.move(to: first)
        for idx in 0..<(points.count - 1) {
            let a = points[idx]
            let b = points[idx + 1]
            let segLen = hypot(b.x - a.x, b.y - a.y)
            if segLen <= 1e-5 { continue }

            if remaining >= segLen {
                context.addLine(to: b)
                remaining -= segLen
            } else {
                let fraction = remaining / segLen
                let partial = CGPoint(
                    x: a.x + fraction * (b.x - a.x),
                    y: a.y + fraction * (b.y - a.y)
                )
                context.addLine(to: partial)
                break
            }
        }
        context.strokePath()
    }

    // MARK: - Polyline Intersection Math (for Eraser)

    private static func polylinesIntersect(
        _ polyA: [CGPoint],
        _ polyB: [CGPoint],
        maxDistance: CGFloat
    ) -> Bool {
        guard !polyA.isEmpty, !polyB.isEmpty else { return false }
        let thresholdSq = maxDistance * maxDistance

        if polyA.count == 1 && polyB.count == 1 {
            return distSquared(polyA[0], polyB[0]) <= thresholdSq
        }
        if polyA.count == 1 {
            return pointToPolylineDistSquared(polyA[0], polyline: polyB) <= thresholdSq
        }
        if polyB.count == 1 {
            return pointToPolylineDistSquared(polyB[0], polyline: polyA) <= thresholdSq
        }

        for i in 0..<(polyA.count - 1) {
            let a0 = polyA[i]
            let a1 = polyA[i + 1]
            for j in 0..<(polyB.count - 1) {
                let b0 = polyB[j]
                let b1 = polyB[j + 1]
                if segmentToSegmentDistSquared(a0, a1, b0, b1) <= thresholdSq {
                    return true
                }
            }
        }
        return false
    }

    private static func pointToPolylineDistSquared(_ point: CGPoint, polyline: [CGPoint]) -> CGFloat {
        guard polyline.count >= 2 else {
            return polyline.first.map { distSquared(point, $0) } ?? .greatestFiniteMagnitude
        }
        var best = CGFloat.greatestFiniteMagnitude
        for i in 0..<(polyline.count - 1) {
            best = min(best, pointToSegmentDistSquared(point, polyline[i], polyline[i + 1]))
        }
        return best
    }

    private static func segmentToSegmentDistSquared(
        _ p1: CGPoint,
        _ q1: CGPoint,
        _ p2: CGPoint,
        _ q2: CGPoint
    ) -> CGFloat {
        if segmentsProperlyOrCollinearlyIntersect(p1, q1, p2, q2) {
            return 0
        }
        return min(
            min(pointToSegmentDistSquared(p1, p2, q2), pointToSegmentDistSquared(q1, p2, q2)),
            min(pointToSegmentDistSquared(p2, p1, q1), pointToSegmentDistSquared(q2, p1, q1))
        )
    }

    private static func pointToSegmentDistSquared(_ p: CGPoint, _ a: CGPoint, _ b: CGPoint) -> CGFloat {
        let vx = b.x - a.x
        let vy = b.y - a.y
        let lenSq = vx * vx + vy * vy
        guard lenSq > 1e-9 else {
            return distSquared(p, a)
        }
        let t = max(0, min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq))
        let proj = CGPoint(x: a.x + t * vx, y: a.y + t * vy)
        return distSquared(p, proj)
    }

    private static func segmentsProperlyOrCollinearlyIntersect(
        _ p1: CGPoint,
        _ q1: CGPoint,
        _ p2: CGPoint,
        _ q2: CGPoint
    ) -> Bool {
        let o1 = orientation(p1, q1, p2)
        let o2 = orientation(p1, q1, q2)
        let o3 = orientation(p2, q2, p1)
        let o4 = orientation(p2, q2, q1)

        if o1 != o2 && o3 != o4 {
            return true
        }
        if o1 == 0 && onSegment(p1, p2, q1) { return true }
        if o2 == 0 && onSegment(p1, q2, q1) { return true }
        if o3 == 0 && onSegment(p2, p1, q2) { return true }
        if o4 == 0 && onSegment(p2, q1, q2) { return true }
        return false
    }

    private static func orientation(_ p: CGPoint, _ q: CGPoint, _ r: CGPoint) -> Int {
        let val = (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y)
        if abs(val) <= 1e-7 { return 0 }
        return val > 0 ? 1 : 2
    }

    private static func onSegment(_ p: CGPoint, _ q: CGPoint, _ r: CGPoint) -> Bool {
        q.x <= max(p.x, r.x) + 1e-7
            && q.x + 1e-7 >= min(p.x, r.x)
            && q.y <= max(p.y, r.y) + 1e-7
            && q.y + 1e-7 >= min(p.y, r.y)
    }

    private static func distSquared(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
        let dx = a.x - b.x
        let dy = a.y - b.y
        return dx * dx + dy * dy
    }
}
