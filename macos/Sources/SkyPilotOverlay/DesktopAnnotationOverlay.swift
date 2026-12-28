import AppKit
import CoreGraphics
import Foundation
import QuartzCore
import SkyPilotProtocol

public struct DisplayAnnotationSnapshot: Sendable, Equatable {
    public let displayID: UInt32
    public var orderedIDs: [String]
    public var actionsByID: [String: DesktopAction]
    fileprivate var platterOffsets: [String: CGPoint] = [:]
    fileprivate var pendingPlaybackIDs: [String] = []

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

private final class InkEditingState {
    var lasso: [NormalizedPoint] = []
    var selecting = false
    var drawing = false
    var preview: InkAction?
    var previousDrawing: DesktopAction?
    var clipboard: [(stroke: InkAction, backgroundHex: String?)] = []
    var markerPoint: NormalizedPoint?
    var marker: InkAction?
    var backgroundHex: String?
    var textBackgrounds: [String: String] = [:]
}

/// Full-display transparent click-through co-pilot annotation panel excluded from `ScreenCaptureKit`.
/// Renders `CADisplayLink`-animated Catmull-Rom ink strokes, vector shapes (`circle`, `box`, `arrow`,
/// `line`, `polyline`), `ProgressiveGlassView` floating platters, and rich `[[sf:...]]` SF Symbol labels.
/// Click-through outside the dismiss buttons and drag handles.
@MainActor
public final class DesktopAnnotationOverlay: NSPanel {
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
    package var onClearAll: (@MainActor () -> Void)?

    /// Overlay-local (flipped top-left) hit rectangles of currently visible dismiss controls.
    public var dismissHitRectsInOverlay: [CGRect] {
        canvasView.dismissHitRectsInCanvas() + (canvasView.receipt?.hitRects ?? [])
    }

    package var dragHandlesInOverlay: [UUID: CGRect] {
        Dictionary(uniqueKeysWithValues: canvasView.handles.map { ($0.dragID, canvasView.convert($0.bounds, from: $0)) })
    }

    package var reduceMotion = { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    package func cancelPendingAnnotations() {
        for button in canvasView.handles where button.isTrackingDrag { button.cancelOperation(nil) }
        for id in canvasView.pendingPlaybackIDs { dismissAnnotation(id: id) }
        for (displayID, snapshot) in snapshotsByDisplayID where !snapshot.pendingPlaybackIDs.isEmpty {
            for id in snapshot.pendingPlaybackIDs { removeIDFromSnapshot(id, displayID: displayID) }
            snapshotsByDisplayID[displayID]?.pendingPlaybackIDs = []
        }
    }

    public var taskReceiptAnchor: CGRect? { canvasView.receipt?.anchor }

    private var receiptHome: CGRect?

    package func showLauncherReceipt(_ receipt: TaskReceipt, near launcher: CGRect, visibleFrame: CGRect, avoiding: [CGRect]) {
        dismissTaskReceipt()
        // An empty overlay can host a result on the launcher's display without moving the capture or any drawings.
        let surface = canvasView.isEmpty && !frame.contains(visibleFrame) ? visibleFrame : frame
        func local(_ rect: CGRect) -> CGRect {
            CGRect(x: rect.minX - surface.minX, y: surface.maxY - rect.maxY, width: rect.width, height: rect.height)
        }
        showTaskReceipt(receipt, anchor: local(launcher), avoiding: avoiding.map(local),
                        surface: surface, visible: local(visibleFrame))
    }

    public func showTaskReceipt(_ receipt: TaskReceipt, anchor: CGRect, avoiding: [CGRect] = []) {
        dismissTaskReceipt()
        let visible = screen.map { canvasView.convert(convertFromScreen($0.visibleFrame), from: nil) } ?? canvasView.bounds
        showTaskReceipt(receipt, anchor: anchor, avoiding: avoiding, surface: frame, visible: visible)
    }

    private func showTaskReceipt(_ receipt: TaskReceipt, anchor: CGRect, avoiding: [CGRect], surface: CGRect, visible: CGRect) {
        let teaching = canvasView.teachingFrames
        guard !teaching.contains(where: { $0.intersects(anchor) }) else { return }
        let bounds = CGRect(origin: .zero, size: surface.size)
        guard let view = TaskReceiptView(receipt: receipt, anchor: anchor, bounds: bounds, visible: visible.intersection(bounds),
                                         avoiding: avoiding + teaching + canvasView.dismissHitRectsInCanvas()) else { return }
        if surface != frame {
            receiptHome = frame
            setFrame(surface, display: true)
        }
        view.onDismiss = { [weak self] in self?.dismissTaskReceipt() }
        view.onInteractionChanged = canvasView.onInteractionChanged
        canvasView.receipt = view
        canvasView.addSubview(view)
        view.present()
        syncMouseHoverMonitors()
    }

    public func dismissTaskReceipt() {
        guard let view = canvasView.receipt else { return }
        view.remove()
        canvasView.receipt = nil
        if let receiptHome {
            self.receiptHome = nil
            setFrame(receiptHome, display: true)
        }
        syncMouseHoverMonitors()
    }

    /// Per-display annotation storage ("Drawings persist per display" across display switches & Thumbnail Peek).
    public private(set) var snapshotsByDisplayID: [UInt32: DisplayAnnotationSnapshot] = [:]

    private let canvasView: AnnotationOverlayCanvasView
    private(set) var attachedDisplay: DisplayGeometry?
    private var edits: [UInt32: InkEditingState] = [:]
    var frontmostWindowBounds: @MainActor () -> CGRect? = {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        for window in windows {
            guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
                  window[kCGWindowLayer as String] as? Int == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary else { continue }
            return CGRect(dictionaryRepresentation: bounds)
        }
        return nil
    }
    private var attachedPrimaryScreenHeight: CGFloat?
    private var isRestoringDisplaySnapshot = false
    private var localMouseMonitor: Any?
    private var globalMouseMonitor: Any?

    public init(isCanvas: Bool = false, allowScreenRecording: Bool = false) {
        _ = NSApplication.shared
        let initialRect = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let canvas = AnnotationOverlayCanvasView(frame: initialRect)
        self.canvasView = canvas

        super.init(
            contentRect: initialRect,
            styleMask: isCanvas ? [.titled, .nonactivatingPanel] : [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        self.isOpaque = false
        self.backgroundColor = isCanvas ? .white : .clear
        self.hasShadow = isCanvas
        self.ignoresMouseEvents = true
        self.level = .floating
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

        canvas.onInteractionChanged = { [weak self] point in
            guard let self else { return }
            guard let point else { return self.syncMouseHoverMonitors() }
            self.updatePointerHover(atOverlayPoint: point)
            self.onDismissHitRectsChanged?()
        }
        canvas.onPlatterMoved = { [weak self] id, delta in
            guard let self, let displayID = self.attachedDisplay?.id else { return }
            let previous = self.snapshotsByDisplayID[displayID]?.platterOffsets[id] ?? .zero
            self.snapshotsByDisplayID[displayID]?.platterOffsets[id] = CGPoint(x: previous.x + delta.x, y: previous.y + delta.y)
        }
        canvas.onDismissRequested = { [weak self] targetID in
            guard let self else { return }
            if let targetID {
                self.dismissAnnotation(id: targetID)
            } else {
                self.onClearAll?()
                self.canvasView.clearAll()
                self.clearSnapshotForCurrentDisplay()
                self.syncMouseHoverMonitors()
            }
        }
    }

    // AppKit otherwise relocates titled panels, shifting the model's requested drawing surface.
    public override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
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
        dismissTaskReceipt()
        canvasView.clearAll()
        snapshotsByDisplayID.removeAll()
        edits.removeAll()
        removeMouseHoverMonitors()
        self.ignoresMouseEvents = true
        super.close()
    }

    /// Clears all annotations across both the active canvas and every stored display snapshot.
    public func clearAllAnnotationsAcrossDisplays() {
        dismissTaskReceipt()
        onClearAll?()
        canvasView.clearAll()
        snapshotsByDisplayID.removeAll()
        edits.removeAll()
        syncMouseHoverMonitors()
    }

    /// Dismisses a single annotation by `id` and restores click-through state if no annotations remain.
    public func dismissAnnotation(id: String) {
        canvasView.removeAnnotation(id: id)
        removeIDFromSnapshot(id, displayID: attachedDisplay?.id)
        syncMouseHoverMonitors()
    }

    /// Evaluates whether `overlayLocalPoint` (in flipped overlay-local coordinates) hovers over a dismiss pill,
    /// toggling `ignoresMouseEvents` to `false` only inside dismiss hit rects and `true` everywhere else.
    public func updatePointerHover(atOverlayPoint overlayLocalPoint: CGPoint) {
        let receipt = canvasView.receipt
        receipt?.updateHover(overlayLocalPoint)
        let hoveringDismiss = canvasView.dismissHitRectsInCanvas(includeHandles: false).contains {
            $0.insetBy(dx: -2, dy: -2).contains(overlayLocalPoint)
        }
        let dragging = canvasView.handles.contains {
            $0.isTrackingDrag || $0.bounds.contains($0.convert(overlayLocalPoint, from: canvasView))
        }
        let desiredIgnore = !hoveringDismiss && !dragging && receipt?.hitTest(overlayLocalPoint) == nil
        if ignoresMouseEvents != desiredIgnore {
            ignoresMouseEvents = desiredIgnore
        }
    }

    /// Positions and sizes the full-display overlay panel to cover `display` in AppKit global screen space.
    /// Preserves per-display annotations in `snapshotsByDisplayID` and restores `display`'s saved drawings.
    public func attachToDisplay(_ display: DisplayGeometry, primaryScreenHeight: CGFloat? = nil) {
        if receiptHome != nil { dismissTaskReceipt() }
        let previousDisplay = attachedDisplay
        let didChangeDisplay = previousDisplay != nil && previousDisplay != display
        if let prev = previousDisplay {
            syncActiveOrderIntoDisplaySnapshot(displayID: prev.id)
            if didChangeDisplay { snapshotsByDisplayID[prev.id]?.pendingPlaybackIDs = canvasView.pendingPlaybackIDs }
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

        setFrame(frameRect(forContentRect: appKitFrame), display: true)
        canvasView.frame = NSRect(origin: .zero, size: appKitFrame.size)

        if didChangeDisplay {
            canvasView.clearAll()
            restoreSnapshotIfAvailable(for: display)
        } else if previousDisplay == nil, snapshotsByDisplayID[display.id] != nil {
            canvasView.clearAll()
            restoreSnapshotIfAvailable(for: display)
        }

        if let state = edits[display.id] {
            canvasView.showSelection(state.lasso.map { mapPoint($0, in: display) })
        }
        canvasView.relayoutClearPill()
        canvasView.needsDisplay = true
        syncMouseHoverMonitors()
    }

    /// Applies an overlay `DesktopAction` (`ink`, `shape`, `platter`, `label`, or `clearAnnotations`),
    /// upserting in-place when `id` matches an existing annotation.
    @discardableResult
    public func apply(_ action: DesktopAction, in display: DisplayGeometry, op: DispatchOperation = .ready) -> String? {
        if receiptHome != nil { dismissTaskReceipt() }
        if attachedDisplay != display {
            attachToDisplay(display, primaryScreenHeight: attachedPrimaryScreenHeight)
        }

        defer { syncMouseHoverMonitors() }
        switch action {
        case let .ink(ink):
            if let error = ink.validationError(dispatch: op) { return error }
            return applyInk(ink, in: display, dispatch: op)

        case let .shape(shape):
            if let error = shape.validationError { return error }
            return applyShape(shape, in: display)

        case let .platter(id, rect, title, body, tintHex, cornerRadius, canvasId):
            applyPlatter(
                id: id,
                rect: rect,
                title: title,
                body: body,
                tintHex: tintHex,
                cornerRadius: cornerRadius,
                canvasId: canvasId,
                in: display
            )

        case let .label(id, point, text, style, colorHex, emphasized, backgroundHex, canvasId):
            applyLabel(
                id: id,
                point: point,
                text: text,
                style: style,
                colorHex: colorHex,
                emphasized: emphasized,
                backgroundHex: backgroundHex ?? (isRestoringDisplaySnapshot ? nil : edits[display.id]?.backgroundHex),
                canvasId: canvasId,
                in: display
            )

        case let .clearAnnotations(targetId, _):
            if let targetId {
                canvasView.removeAnnotation(id: targetId)
                removeIDFromSnapshot(targetId, displayID: display.id)
            } else {
                onClearAll?()
                canvasView.clearAll()
                clearSnapshotForCurrentDisplay()
            }

        default:
            break
        }

        return nil
    }

    func cancelDrawing(_ action: DesktopAction) {
        if case let .ink(ink) = action, ink.tool == .selection {
            if let id = attachedDisplay?.id {
                edits[id]?.lasso = []
                edits[id]?.selecting = false
                canvasView.showSelection([])
            }
        } else if let id = action.drawingID {
            if case .ink = action, let displayID = attachedDisplay?.id {
                edits[displayID]?.drawing = false
                if let state = edits[displayID], state.preview?.id == id {
                    state.preview = nil
                    if let previous = state.previousDrawing, let display = attachedDisplay {
                        state.previousDrawing = nil
                        apply(previous, in: display)
                        return
                    }
                }
                if edits[displayID]?.marker?.id == id { edits[displayID]?.marker = nil }
            }
            dismissAnnotation(id: id)
        }
    }

    // MARK: - Mouse Hover Monitors (Click-Through Outside Dismiss Pills)

    private func syncMouseHoverMonitors() {
        onDismissHitRectsChanged?()
        if activeAnnotationCount == 0 && canvasView.receipt?.hitRects.isEmpty != false {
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
        "\(prefix)_auto_\(UUID().uuidString)"
    }

    private func mapPoint(_ norm: NormalizedPoint, in display: DisplayGeometry) -> CGPoint {
        let cgGlobal = CoordinateMapper.toScreenPoint(norm, in: display)
        return OverlayCoordinateSpace.cgPointToOverlayLocal(cgGlobal, in: display)
    }

    private func mapRect(_ norm: NormalizedRect, in display: DisplayGeometry) -> CGRect {
        let cgGlobal = CoordinateMapper.toScreenRect(norm, in: display)
        return OverlayCoordinateSpace.cgRectToOverlayLocal(cgGlobal, in: display)
    }

    private func applySelection(
        _ ink: InkAction, in display: DisplayGeometry, state: InkEditingState, dispatch: DispatchOperation
    ) -> String? {
        if state.drawing || state.marker != nil { return "Lift other tools before selecting." }
        guard let edit = ink.selectionEdit else {
            let starting = ink.op == .begin || dispatch == .begin
            if starting && state.selecting { return "Finish the selection first." }
            let preview = starting || ink.op == .delta || dispatch == .delta
            let complete = ink.points.count >= 4 && ink.points.first == ink.points.last
            let cumulative = ink.points.count > 1 && ink.points.first == state.lasso.first
            if state.selecting && !complete && !cumulative {
                state.lasso += ink.points
            } else {
                state.lasso = ink.points
            }
            state.selecting = preview
            if !preview {
                let path = state.lasso
                let area = zip(path, path.dropFirst()).reduce(0) { sum, pair in
                    sum + pair.0.x * pair.1.y - pair.1.x * pair.0.y
                }
                guard path.count >= 4, path.first == path.last, area != 0 else {
                    state.lasso = []
                    canvasView.showSelection([])
                    return "Close the selection at its starting point around a nonempty area."
                }
            }
            canvasView.showSelection(state.lasso.map { mapPoint($0, in: display) })
            return nil
        }
        if state.selecting { return "Lift selection before cutting, copying or pasting." }
        if edit == .paste {
            let points = state.clipboard.flatMap { $0.stroke.points }
            guard let left = points.map(\.x).min(), let top = points.map(\.y).min() else {
                return "Copy or cut ink on this display or canvas before pasting."
            }
            if let id = ink.id, activeAnnotationIDs.contains(id) { return "Use a unique drawing ID for paste." }
            let dx = (ink.pasteAt?.x ?? left) - left
            let dy = (ink.pasteAt?.y ?? top) - top
            if points.contains(where: { !(0...1000).contains($0.x + dx) || !(0...1000).contains($0.y + dy) }) {
                return "Selection too large to paste there. Move pasteAt inside the drawing area."
            }
            for (index, original) in state.clipboard.enumerated() {
                var copy = original.stroke
                copy.id = (index == 0 ? ink.id : nil) ?? UUID().uuidString
                copy.points = copy.points.map { NormalizedPoint(x: $0.x + dx, y: $0.y + dy) }
                drawStroke(copy, in: display, state: state, textBackground: original.backgroundHex)
            }
            return nil
        }

        let boundary = state.lasso.map { mapPoint($0, in: display) }
        let path = CGMutablePath()
        path.addLines(between: boundary)
        path.closeSubpath()
        let snapshot = snapshotsByDisplayID[display.id]
        let selected = activeAnnotationIDs.compactMap { id -> InkAction? in
            guard case let .ink(stroke) = snapshot?.actionsByID[id],
                  let start = stroke.points.first, path.contains(mapPoint(start, in: display), using: .evenOdd),
                  !canvasView.inkIntersectsBoundary(id: id, boundary: boundary)
            else { return nil }
            return stroke
        }
        guard !selected.isEmpty else { return "Select ink before copying or cutting." }
        state.clipboard = selected.map { stroke in
            (stroke, stroke.id.flatMap { state.textBackgrounds[$0] })
        }
        if edit == .cut {
            for stroke in selected {
                if let id = stroke.id { canvasView.removeAnnotation(id: id) }
            }
            syncActiveOrderIntoDisplaySnapshot(displayID: display.id)
            state.lasso = []
            canvasView.showSelection([])
        }
        return nil
    }

    private func applyInk(_ ink: InkAction, in display: DisplayGeometry, dispatch: DispatchOperation) -> String? {
        let state = edits[display.id] ?? InkEditingState()
        edits[display.id] = state
        if ink.tool == .selection {
            return applySelection(ink, in: display, state: state, dispatch: dispatch)
        }
        if !isRestoringDisplaySnapshot {
            if state.selecting { return "Finish the selection first." }
            state.drawing = ink.op == .begin || ink.op == .delta || dispatch == .begin || dispatch == .delta
        }
        if ink.tool == .bg {
            switch ink.op {
            case .on, .off:
                state.backgroundHex = ink.op == .off ? "off" : ink.colorHex
                return nil
            case .down:
                guard let start = state.markerPoint else { return "Position bg with move before down." }
                var marker = ink
                marker.id = ink.id ?? nextAutoID(prefix: "marker")
                marker.op = nil
                marker.points = [start] + ink.points
                state.marker = marker
                drawStroke(marker, in: display, state: state)
                return nil
            case .move, .lift:
                state.markerPoint = ink.points.last ?? state.markerPoint
                if var marker = state.marker {
                    marker.points += ink.points
                    marker.speed = ink.speed ?? marker.speed
                    drawStroke(marker, in: display, state: state)
                    state.marker = ink.op == .lift ? nil : marker
                }
                return nil
            default: break
            }
        }
        var stroke = ink
        if dispatch == .begin {
            state.preview = ink
            state.previousDrawing = ink.id.flatMap { snapshotsByDisplayID[display.id]?.actionsByID[$0] }
        } else if dispatch == .delta, var preview = state.preview {
            guard preview.id == ink.id && preview.tool == ink.tool else { return "Invalid ink delta." }
            preview.points += ink.points
            state.preview = preview
            stroke = preview
        } else if dispatch == .ready, let preview = state.preview, preview.id == ink.id {
            guard ink.points.starts(with: preview.points) else { return "Invalid ink delta." }
            state.preview = nil
            state.previousDrawing = nil
            if ink == preview { return nil }
        }
        if !stroke.points.isEmpty { drawStroke(stroke, in: display, state: state, textBackground: state.backgroundHex) }
        return nil
    }

    private func drawStroke(
        _ ink: InkAction, in display: DisplayGeometry, state: InkEditingState, textBackground: String? = nil
    ) {
        let tool = ink.tool
        let points = ink.points
        let colorHex = ink.colorHex
        let lineWidth = ink.lineWidth
        let localPoints = points.map { mapPoint($0, in: display) }
        let smoothed = InkInterpolator.smoothCatmullRom(localPoints, subdivisionsPerSegment: 8)
        guard !smoothed.isEmpty else { return }

        if tool == .eraser {
            let eraserWidth = sanitizedWidth(lineWidth, fallback: 24.0)
            canvasView.eraseIntersectingVectorAnnotations(
                eraserPolyline: smoothed,
                eraserRadius: eraserWidth * 0.5
            )
            canvasView.showEraser(points: smoothed, width: eraserWidth, speed: ink.speed ?? 4)
            syncActiveOrderIntoDisplaySnapshot(displayID: display.id)
            return
        }

        let resolvedID = ink.id ?? nextAutoID(prefix: "ink")
        var stored = ink
        stored.id = resolvedID
        stored.op = nil
        defer { recordActionInDisplaySnapshot(displayID: display.id, id: resolvedID, action: .ink(stored)) }
        let strokeColor: NSColor
        let strokeWidth: CGFloat

        switch tool {
        case .pen:
            let defaultPen = NSColor(srgbRed: 0.14, green: 0.64, blue: 1.0, alpha: 0.96)
            strokeColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultPen)
            strokeWidth = sanitizedWidth(lineWidth, fallback: 3.5)

        case .pen2, .pen3, .pen4, .pen5, .pen6, .pen7:
            let pens: [InkTool: (NSColor, CGFloat)] = [
                .pen2: (.systemRed, 2), .pen3: (.systemGreen, 3), .pen4: (.systemOrange, 4),
                .pen5: (.systemPurple, 5), .pen6: (.systemPink, 6), .pen7: (.black, 7)
            ]
            let (color, width) = pens[tool]!
            strokeColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: color)
            strokeWidth = sanitizedWidth(lineWidth, fallback: width)

        case .text1:
            if !isRestoringDisplaySnapshot { state.textBackgrounds[resolvedID] = textBackground }
            applyLabel(id: resolvedID, point: points[0], text: ink.text!, style: nil, colorHex: colorHex,
                       emphasized: nil, backgroundHex: state.textBackgrounds[resolvedID], canvasId: ink.canvasId,
                       size: lineWidth, inkText: state.preview == nil, in: display)
            return

        case .highlighter, .bg:
            let defaultHighlighter = NSColor(srgbRed: 1.0, green: 0.90, blue: 0.18, alpha: 0.36)
            let parsed = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultHighlighter)
            strokeColor = parsed.alphaComponent > 0.55
                ? parsed.withAlphaComponent(0.36)
                : parsed
            strokeWidth = sanitizedWidth(lineWidth, fallback: 18.0)

        case .eraser, .selection:
            return
        }

        let payload = VectorAnnotationPayload.ink(
            points: smoothed,
            color: strokeColor,
            lineWidth: strokeWidth,
            speed: ink.speed ?? 4
        )
        canvasView.upsertVectorAnnotation(
            id: resolvedID,
            payload: payload,
            immediateReveal: isRestoringDisplaySnapshot || state.preview != nil || reduceMotion()
        )
    }

    private func applyShape(_ input: ShapeAction, in display: DisplayGeometry) -> String? {
        var action = input
        let resolvedID = action.id ?? nextAutoID(prefix: "shape")
        action.id = resolvedID
        let shape = action.shape
        if action.windowTarget == .frontmost {
            let screen = CGRect(x: display.originX, y: display.originY, width: display.widthPoints, height: display.heightPoints)
            guard let target = frontmostWindowBounds()?.intersection(screen), !target.isEmpty else {
                return "The frontmost window is not visible on this surface. Specify a spotlight rectangle."
            }
            let start = CoordinateMapper.toNormalizedPoint(target.origin, in: display)
            let end = CoordinateMapper.toNormalizedPoint(CGPoint(x: target.maxX, y: target.maxY), in: display)
            action.rect = NormalizedRect(x1: start.x, y1: start.y, x2: end.x, y2: end.y)
            action.windowTarget = nil
        }
        let rect = action.rect
        let points = action.points
        let colorHex = action.colorHex
        let fillHex = action.fillHex
        let lineWidth = action.lineWidth
        let defaultStroke = NSColor(srgbRed: 0.18, green: 0.68, blue: 1.0, alpha: 0.96)
        let strokeColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: defaultStroke)
        var fillColor: NSColor? = fillHex.map {
            OverlayCoordinateSpace.parseHexColor($0, defaultColor: strokeColor.withAlphaComponent(0.14))
        }
        let width = sanitizedWidth(lineWidth, fallback: 3.0)

        let mappedPoints = points?.map { mapPoint($0, in: display) } ?? []
        let mappedRect = rect.map { mapRect($0, in: display) }

        let geometry: VectorShapeGeometry?
        switch shape {
        case .rect, .fill:
            let bounds = mappedRect ?? boundingRect(of: mappedPoints)!
            if shape == .fill { fillColor = fillColor ?? strokeColor }
            geometry = .rect(rect: bounds, stroke: shape == .rect || (fillHex != nil && colorHex != nil))

        case .arc:
            let center = mapPoint(action.center!, in: display)
            let radius = CGFloat(action.radius!) * min(display.widthPoints, display.heightPoints) / 1000
            let start = action.startAngleDeg!.truncatingRemainder(dividingBy: 360)
            let end = action.endAngleDeg!.truncatingRemainder(dividingBy: 360)
            let delta = (end - start).truncatingRemainder(dividingBy: 360)
            let sweep = delta > 0 ? delta : delta + 360
            let arc = (0...180).map { index -> CGPoint in
                let angle = (start + sweep * Double(index) / 180) * .pi / 180
                return CGPoint(x: center.x + radius * cos(angle), y: center.y + radius * sin(angle))
            }
            geometry = .polyline(points: arc)

        case .spotlight:
            geometry = .spotlight(cutout: mappedRect!, opacity: action.dimOpacity ?? 0.55, bounds: canvasView.bounds)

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

        guard let geometry else { return "Supply the requested shape geometry." }
        let payload = VectorAnnotationPayload.shape(
            geometry: geometry,
            strokeColor: strokeColor,
            fillColor: fillColor,
            lineWidth: width
        )
        canvasView.upsertVectorAnnotation(
            id: resolvedID,
            payload: payload,
            immediateReveal: isRestoringDisplaySnapshot || reduceMotion()
        )
        recordActionInDisplaySnapshot(displayID: display.id, id: resolvedID, action: .shape(action))
        return nil
    }

    private func applyPlatter(
        id: String?,
        rect: NormalizedRect,
        title: String,
        body: String,
        tintHex: String?,
        cornerRadius: Double?,
        canvasId: String?,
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

        var platterFrame = clampedOverlayFrame(
            CGRect(
                x: rawLocalRect.origin.x,
                y: rawLocalRect.origin.y,
                width: platterWidth,
                height: platterHeight
            ),
            canvasSize: canvasView.bounds.size
        )

        if let offset = snapshotsByDisplayID[display.id]?.platterOffsets[resolvedID] {
            platterFrame = clampedOverlayFrame(platterFrame.offsetBy(dx: offset.x, dy: offset.y), canvasSize: canvasView.bounds.size)
        }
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
                cornerRadius: cornerRadius,
                canvasId: canvasId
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
        backgroundHex: String?,
        canvasId: String?,
        size: Double? = nil,
        inkText: Bool = false,
        in display: DisplayGeometry
    ) {
        let resolvedID = id ?? nextAutoID(prefix: "label")
        let anchor = mapPoint(point, in: display)
        let font = size.map { NSFont.systemFont(ofSize: $0) } ??
            Self.resolveTypographyFont(style: style, emphasized: emphasized ?? false)
        let background = backgroundHex.map { OverlayCoordinateSpace.parseHexColor($0, defaultColor: .clear) }
        let textColor = OverlayCoordinateSpace.parseHexColor(colorHex, defaultColor: background == .clear ? .black : .white)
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

        let start = isRestoringDisplaySnapshot || reduceMotion() ? nil :
            canvasView.playbackStart(afterInk: true) ?? (inkText ? CACurrentMediaTime() : nil)
        canvasView.upsertLabelAnnotation(
            id: resolvedID,
            frame: clampedFrame,
            attributedText: attributed,
            background: background,
            playbackStart: start,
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
                emphasized: emphasized,
                backgroundHex: backgroundHex,
                canvasId: canvasId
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
        if action.kind != .platter { snapshot.platterOffsets[id] = nil }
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

    private func removeIDFromSnapshot(_ id: String, displayID: UInt32?) {
        guard !isRestoringDisplaySnapshot, let displayID else { return }
        guard var snapshot = snapshotsByDisplayID[displayID] else { return }
        snapshot.orderedIDs.removeAll { $0 == id }
        snapshot.actionsByID.removeValue(forKey: id)
        snapshot.platterOffsets[id] = nil
        if snapshot.orderedIDs.isEmpty {
            snapshotsByDisplayID.removeValue(forKey: displayID)
        } else {
            snapshotsByDisplayID[displayID] = snapshot
        }
    }

    private func clearSnapshotForCurrentDisplay() {
        guard !isRestoringDisplaySnapshot, let displayID = attachedDisplay?.id else { return }
        snapshotsByDisplayID.removeValue(forKey: displayID)
        edits.removeValue(forKey: displayID)
    }

    private func restoreSnapshotIfAvailable(for display: DisplayGeometry) {
        guard let snapshot = snapshotsByDisplayID[display.id], !snapshot.orderedIDs.isEmpty else {
            return
        }
        snapshotsByDisplayID[display.id]?.pendingPlaybackIDs = []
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
        switch style?.lowercased() {
        case "largetitle":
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
            return .systemFont(ofSize: 10.5, weight: emphasized ? .semibold : .regular)
        case "caption1":
            return .systemFont(ofSize: 10, weight: emphasized ? .semibold : .regular)
        case "caption2":
            return .systemFont(ofSize: 9.5, weight: emphasized ? .semibold : .medium)
        case "body", nil, _:
            return .systemFont(ofSize: 13, weight: emphasized ? .semibold : .regular)
        }
    }
}

// MARK: - Internal Overlay Representations & CADisplayLink Canvas

private enum VectorShapeGeometry {
    case rect(rect: CGRect, stroke: Bool)
    case spotlight(cutout: CGRect, opacity: CGFloat, bounds: CGRect)
    case circle(rect: CGRect)
    case box(rect: CGRect)
    case arrow(from: CGPoint, to: CGPoint)
    case line(from: CGPoint, to: CGPoint)
    case polyline(points: [CGPoint])

    func hitTestPolylines() -> [[CGPoint]] {
        switch self {
        case let .rect(rect, _), let .spotlight(rect, _, _):
            return [[rect.origin, CGPoint(x: rect.maxX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.maxY),
                     CGPoint(x: rect.minX, y: rect.maxY), rect.origin]]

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
    case ink(points: [CGPoint], color: NSColor, lineWidth: CGFloat, speed: Double)
    case shape(
        geometry: VectorShapeGeometry,
        strokeColor: NSColor,
        fillColor: NSColor?,
        lineWidth: CGFloat
    )

    var revealDuration: CFTimeInterval {
        if case let .ink(_, _, _, speed) = self { return 1 / speed }
        return 0.25
    }

    var pulses: Bool {
        if case .shape(.spotlight, _, _, _) = self { return true }
        return false
    }

    var lineWidth: CGFloat {
        switch self {
        case let .ink(_, _, width, _):
            return width
        case let .shape(_, _, _, width):
            return width
        }
    }

    func hitTestPolylines() -> [[CGPoint]] {
        switch self {
        case let .ink(points, _, _, _):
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
    let handle = TaskReceiptButton(frame: .zero)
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

        let dismissBtn = TaskReceiptButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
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
        dismissBtn.setAccessibilityLabel("关闭讲解卡")
        glass.contentView.addSubview(dismissBtn)
        handle.isBordered = false
        handle.image = NSImage(systemSymbolName: "arrow.up.and.down.and.arrow.left.and.right", accessibilityDescription: "拖动讲解卡")
        handle.setAccessibilityLabel("拖动讲解卡")
        handle.contentTintColor = .white
        glass.contentView.addSubview(handle)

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
        handle.frame = dismissButton.frame.offsetBy(dx: -dismissSize - 6, dy: 0)
        let titleWidth = max(40, innerWidth - 2 * (dismissSize + 6))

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
    let glassView: NSView
    let textField: NSTextField
    let background: NSColor?
    private(set) var playback: (start: CFTimeInterval, text: NSAttributedString, ends: [Int])?
    static let duration: CFTimeInterval = 0.25

    func queue(at start: CFTimeInterval, text: NSAttributedString) {
        let string = text.string
        let ends = string.indices.map { string.index(after: $0).utf16Offset(in: string) }
        playback = (start, text, ends)
        glassView.isHidden = true
    }

    func reveal(at now: CFTimeInterval) {
        guard let playback, now >= playback.start else { return }
        glassView.isHidden = false
        let fraction = (now - playback.start) / Self.duration
        let count = Int(fraction * Double(playback.ends.count))
        if count >= playback.ends.count {
            textField.attributedStringValue = playback.text
            self.playback = nil
        } else {
            textField.attributedStringValue = playback.text.attributedSubstring(from: NSRange(location: 0, length: playback.ends[count]))
        }
    }

    init(
        frame: CGRect,
        attributedText: NSAttributedString,
        background: NSColor?,
        padding: NSEdgeInsets
    ) {
        self.background = background
        let content: NSView
        if let background {
            let view = NSView(frame: frame)
            view.wantsLayer = true
            view.layer?.backgroundColor = background.cgColor
            glassView = view
            content = view
        } else {
            let glass = ProgressiveGlassView(
                frame: frame,
                cornerRadius: min(18, frame.height * 0.5),
                tintColor: NSColor(srgbRed: 0.06, green: 0.08, blue: 0.14, alpha: 0.28)
            )
            glassView = glass
            content = glass.contentView
        }
        let field = NSTextField(wrappingLabelWithString: "")
        field.maximumNumberOfLines = 0
        field.lineBreakMode = .byWordWrapping
        field.cell?.wraps = true
        field.cell?.isScrollable = false
        content.addSubview(field)
        self.textField = field
        update(frame: frame, attributedText: attributedText, padding: padding)
    }

    func update(
        frame: CGRect,
        attributedText: NSAttributedString,
        padding: NSEdgeInsets
    ) {
        glassView.frame = frame
        if let glass = glassView as? ProgressiveGlassView {
            glass.cornerRadius = min(18, frame.height * 0.5)
        } else {
            glassView.layer?.cornerRadius = min(18, frame.height * 0.5)
        }
        playback = nil
        glassView.isHidden = false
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
    var receipt: TaskReceiptView?
    var isEmpty: Bool {
        orderedIDs.isEmpty && selectionOutline.superlayer == nil && eraserCursor.animation(forKey: "erase") == nil
    }
    var handles: [TaskReceiptButton] {
        var result: [TaskReceiptButton] = []
        if let receipt, !receipt.hitRects.isEmpty { result.append(receipt.handle) }
        for id in orderedIDs {
            if case let .platter(item) = entries[id] { result.append(item.handle) }
        }
        return result
    }
    var onInteractionChanged: ((CGPoint?) -> Void)?
    var onPlatterMoved: ((String, CGPoint) -> Void)?
    var teachingFrames: [CGRect] {
        entries.values.compactMap {
            switch $0 {
            case let .platter(item): item.glassView.frame
            case let .label(item): item.glassView.frame
            case .vector: nil
            }
        }
    }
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

    /// Only drag handles and dismiss controls receive clicks. Card bodies and drawings pass through.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let localPoint = superview != nil ? convert(point, from: superview) : point
        guard bounds.contains(localPoint) else { return nil }
        if let control = receipt?.hitTest(localPoint) { return control }
        guard !orderedIDs.isEmpty else { return nil }

        if let clearPill = clearAllPillView,
           !clearPill.isHidden,
           clearPill.frame.contains(localPoint),
           let clearButton = clearAllButton {
            return clearButton
        }

        // Hit-test the topmost platter first.
        for id in orderedIDs.reversed() {
            guard case let .platter(item) = entries[id] else { continue }
            for button in [item.dismissButton, item.handle] where button.bounds.contains(button.convert(localPoint, from: self)) {
                return button
            }
        }

        return nil
    }

    func dismissHitRectsInCanvas(includeHandles: Bool = true) -> [CGRect] {
        guard !orderedIDs.isEmpty else { return [] }
        var rects: [CGRect] = []

        if let clearPill = clearAllPillView, !clearPill.isHidden {
            rects.append(clearPill.frame)
        }

        for id in orderedIDs {
            guard case let .platter(item) = entries[id] else { continue }
            item.glassView.layoutSubtreeIfNeeded()
            rects.append(convert(item.dismissButton.bounds, from: item.dismissButton))
            if includeHandles { rects.append(convert(item.handle.bounds, from: item.handle)) }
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

    var pendingPlaybackIDs: [String] {
        let now = CACurrentMediaTime()
        return orderedIDs.filter { id in
            switch entries[id] {
            case let .label(item): return item.playback != nil
            case let .vector(_, start, progress): return progress == 0 && start > now
            default: return false
            }
        }
    }

    // Keep streaming previews immediate. Only queued text separates consecutive pen strokes.
    func playbackStart(afterInk: Bool) -> CFTimeInterval? {
        let now = CACurrentMediaTime()
        var start = now
        for entry in entries.values {
            switch entry {
            case let .label(item):
                if let playback = item.playback { start = max(start, playback.start + LabelPillItem.duration) }
            case let .vector(payload, time, progress) where afterInk && progress < 1:
                if case .ink = payload { start = max(start, time + payload.revealDuration) }
            default: break
            }
        }
        return start > now ? start : nil
    }

    func upsertVectorAnnotation(
        id: String,
        payload: VectorAnnotationPayload,
        immediateReveal: Bool = false
    ) {
        var now = CACurrentMediaTime()
        if case .ink = payload, !immediateReveal, let afterLabel = playbackStart(afterInk: false) { now = afterLabel }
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
        item.handle.onDrag = { [weak self, weak item] event in
            guard let self, let item else { return }
            let old = item.glassView.frame.origin
            let point = item.handle.track(event, moving: item.glassView, within: self.bounds,
                                          avoiding: [self.clearAllPillView?.frame, self.receipt?.card.frame].compactMap { $0 })
            let origin = item.glassView.frame.origin
            if origin != old {
                self.onPlatterMoved?(id, CGPoint(x: origin.x - old.x, y: origin.y - old.y))
            }
            self.onInteractionChanged?(point)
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
        background: NSColor?,
        playbackStart: CFTimeInterval?,
        padding: NSEdgeInsets
    ) {
        if let existing = entries[id] {
            switch existing {
            case let .label(item):
                if item.background == background {
                    let start = item.playback?.start
                    item.update(frame: frame, attributedText: attributedText, padding: padding)
                    if let playbackStart {
                        item.queue(at: start ?? playbackStart, text: attributedText)
                        ensureDisplayLinkRunningIfNeeded()
                    }
                    relayoutClearPill()
                    return
                }
                item.glassView.removeFromSuperview()
            case .vector:
                needsDisplay = true
            case let .platter(item):
                item.glassView.removeFromSuperview()
            }
        } else {
            orderedIDs.append(id)
        }

        let item = LabelPillItem(frame: frame, attributedText: attributedText, background: background, padding: padding)
        if let clearPill = clearAllPillView {
            addSubview(item.glassView, positioned: .below, relativeTo: clearPill)
        } else {
            addSubview(item.glassView)
        }
        if let playbackStart { item.queue(at: playbackStart, text: attributedText) }
        entries[id] = .label(item)
        relayoutClearPill()
        ensureDisplayLinkRunningIfNeeded()
    }

    private let selectionOutline = CAShapeLayer()
    private let selectionAnts = CAShapeLayer()
    private let eraserCursor = CAShapeLayer()

    func showSelection(_ points: [CGPoint]) {
        selectionAnts.removeAllAnimations()
        selectionOutline.removeFromSuperlayer()
        guard !points.isEmpty else { return }
        let path = CGMutablePath()
        path.addLines(between: points)
        if points.count > 1 && points.first == points.last { path.closeSubpath() }
        for outline in [selectionOutline, selectionAnts] {
            outline.frame = bounds
            outline.path = path
            outline.lineWidth = 2
            outline.fillColor = nil
        }
        selectionOutline.strokeColor = NSColor.white.cgColor
        selectionAnts.strokeColor = NSColor.black.cgColor
        selectionAnts.lineDashPattern = [5, 5]
        selectionOutline.addSublayer(selectionAnts)
        layer?.addSublayer(selectionOutline)
        let march = CABasicAnimation(keyPath: "lineDashPhase")
        march.fromValue = 0
        march.toValue = -10
        march.duration = 0.5
        march.repeatCount = .infinity
        selectionAnts.add(march, forKey: "march")
    }

    func showEraser(points: [CGPoint], width: CGFloat, speed: Double) {
        let path = CGMutablePath()
        path.addLines(between: points)
        eraserCursor.path = CGPath(ellipseIn: CGRect(x: -width / 2, y: -width / 2, width: width, height: width), transform: nil)
        eraserCursor.strokeColor = NSColor.gray.cgColor
        eraserCursor.fillColor = NSColor.white.withAlphaComponent(0.5).cgColor
        eraserCursor.opacity = 0
        layer?.addSublayer(eraserCursor)
        let move = CAKeyframeAnimation(keyPath: "position")
        move.path = path
        move.calculationMode = .paced
        let show = CABasicAnimation(keyPath: "opacity")
        show.fromValue = 1
        show.toValue = 1
        let group = CAAnimationGroup()
        group.animations = [move, show]
        group.duration = 1 / speed
        eraserCursor.add(group, forKey: "erase")
    }

    func inkIntersectsBoundary(id: String, boundary: [CGPoint]) -> Bool {
        guard case let .vector(.ink(points, _, width, _), _, _) = entries[id] else { return false }
        return Self.polylinesIntersect(points, boundary, maxDistance: width * 0.5)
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
        receipt?.remove()
        receipt = nil
        showSelection([])
        eraserCursor.removeAllAnimations()
        eraserCursor.removeFromSuperlayer()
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

    private var hasIncompleteReveal: Bool {
        entries.values.contains { entry in
            if case let .vector(payload, _, progress) = entry {
                return payload.pulses || progress < 1.0
            }
            if case let .label(item) = entry { return item.playback != nil }
            return false
        }
    }

    private func ensureDisplayLinkRunningIfNeeded() {
        guard window != nil, hasIncompleteReveal else {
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
        if window == nil || !hasIncompleteReveal {
            stopDisplayLink()
        }
    }

    fileprivate func stepDisplayLink(timestamp: CFTimeInterval) {
        guard window != nil else {
            stopDisplayLink()
            return
        }

        let now = timestamp
        var stillAnimating = false

        for id in orderedIDs {
            if case let .label(item) = entries[id] {
                item.reveal(at: now)
                if item.playback != nil { stillAnimating = true }
                continue
            }
            guard case let .vector(payload, startTime, currentProgress) = entries[id] else {
                continue
            }
            if payload.pulses { stillAnimating = true }
            if currentProgress >= 1.0 {
                continue
            }
            let elapsed = max(0, now - startTime)
            let linear = min(1.0, elapsed / payload.revealDuration)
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
            guard case let .vector(payload, startTime, rawProgress) = entries[id],
                  rawProgress > 0 || startTime <= CACurrentMediaTime() else { continue }
            // Guarantee even freshly inserted strokes before the first displayLink tick render a visible seed
            let progress = max(0.04, min(1.0, rawProgress))

            switch payload {
            case let .ink(points, color, lineWidth, _):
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
        case let .rect(rect, stroke):
            context.saveGState()
            if let fillColor {
                context.setFillColor(fillColor.cgColor)
                context.fill(rect)
            }
            if stroke {
                context.setLineWidth(lineWidth)
                context.setStrokeColor(strokeColor.cgColor)
                context.stroke(rect)
            }
            context.restoreGState()

        case let .spotlight(cutout, opacity, bounds):
            context.saveGState()
            context.addRect(bounds)
            context.addRect(cutout)
            context.setFillColor(NSColor.black.withAlphaComponent(opacity).cgColor)
            context.fillPath(using: .evenOdd)
            let pulse = 0.75 + 0.25 * sin(CACurrentMediaTime() * .pi)
            context.setLineWidth(lineWidth)
            context.setStrokeColor(strokeColor.withAlphaComponent(pulse).cgColor)
            context.setShadow(offset: .zero, blur: 8, color: strokeColor.cgColor)
            context.stroke(cutout)
            context.restoreGState()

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
