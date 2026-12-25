import AppKit
import SkyPilotProtocol

public struct DrawingError: LocalizedError, Equatable {
    public let message: String
    public var errorDescription: String? { message }

    init(_ message: String) { self.message = message }
}

/// One nonactivating drawing panel per board. A board has its own normalized coordinates and ink state.
@MainActor
public final class DesktopCanvasWindows: NSObject, NSWindowDelegate {
    public static let maxCanvases = 32
    public private(set) var canvases: [String: DesktopAnnotationOverlay] = [:]
    public var onWindowsChanged: (@MainActor () -> Void)?
    public var excludedWindowIDs: Set<CGWindowID> {
        Set(canvases.values.compactMap(\.excludedWindowID))
    }

    private let desktop: DesktopAnnotationOverlay

    public init(desktop: DesktopAnnotationOverlay) {
        self.desktop = desktop
    }

    public func windowWillClose(_ notification: Notification) {
        guard let panel = notification.object as? DesktopAnnotationOverlay,
              let id = canvases.first(where: { $0.value === panel })?.key else { return }
        canvases.removeValue(forKey: id)
        onWindowsChanged?()
    }

    public func closeAll() {
        for panel in canvases.values { panel.close() }
    }

    public func setSharingType(_ sharingType: NSWindow.SharingType) {
        for panel in canvases.values {
            panel.sharingType = sharingType
        }
    }

    public func cancelDrawing(_ action: DesktopAction) {
        let target = action.canvasId.map { canvases[$0] } ?? desktop
        target?.cancelDrawing(action)
    }

    @discardableResult
    public func apply(
        _ action: DesktopAction, in display: DisplayGeometry, op: DispatchOperation = .ready
    ) throws -> String? {
        switch action {
        case .canvasList:
            struct Board: Encodable {
                let canvasId: String
                let title: String
                let drawingIds: [String]
            }
            let boards = canvases.map { id, panel in
                Board(canvasId: id, title: panel.title, drawingIds: panel.activeAnnotationIDs)
            }.sorted { $0.canvasId < $1.canvasId }
            return String(decoding: try JSONEncoder().encode(boards), as: UTF8.self)

        case let .canvas(operation, id, title, rect):
            switch operation {
            case .open: try open(id: id, title: title, rect: rect, in: display)
            case .focus: try canvas(id).orderFrontRegardless()
            case .clear: try canvas(id).clearAllAnnotationsAcrossDisplays()
            case .close: try canvas(id).close()
            }
            return nil

        default:
            let target = try action.canvasId.map(canvas) ?? desktop
            let surface = target === desktop ? display : target.attachedDisplay!
            if let id = action.drawingID {
                try validateID(id, target: target, displayID: surface.id)
            }
            if let error = target.apply(action, in: surface, op: op) {
                throw DrawingError(error)
            }
            return nil
        }
    }

    private func canvas(_ id: String) throws -> DesktopAnnotationOverlay {
        guard let panel = canvases[id] else {
            throw DrawingError("Canvas \(id) is not open. Use canvas_list or open it first.")
        }
        return panel
    }

    private func validateID(_ id: String, target: DesktopAnnotationOverlay, displayID: UInt32) throws {
        let otherDesktop = desktop.snapshotsByDisplayID.contains { key, snapshot in
            (target !== desktop || key != displayID) && snapshot.actionsByID[id] != nil
        }
        let otherCanvas = canvases.values.contains { $0 !== target && $0.activeAnnotationIDs.contains(id) }
        if (target === desktop && otherCanvas) || (target !== desktop && otherDesktop) || canvases[id] != nil {
            throw DrawingError("\(id) exists on both the desktop and a canvas. Use unique drawing IDs.")
        }
        if otherCanvas || otherDesktop {
            throw DrawingError("\(id) is already used on another surface. Use unique drawing IDs.")
        }
    }

    private func open(id: String, title: String?, rect: NormalizedRect?, in display: DisplayGeometry) throws {
        let panel: DesktopAnnotationOverlay
        if let existing = canvases[id] {
            panel = existing
        } else {
            guard canvases.count < Self.maxCanvases else { throw DrawingError("too_many_canvases") }
            panel = DesktopAnnotationOverlay(isCanvas: true, allowScreenRecording: desktop.sharingType != .none)
            try validateID(id, target: panel, displayID: display.id)
            panel.delegate = self
            panel.onDismissHitRectsChanged = { [weak self] in self?.onWindowsChanged?() }
            canvases[id] = panel
        }
        panel.title = title ?? (panel.title.isEmpty ? id : panel.title)
        if panel.attachedDisplay == nil || rect != nil {
            let frame = CoordinateMapper.toScreenRect(
                rect ?? NormalizedRect(x1: 180, y1: 150, x2: 820, y2: 850), in: display
            )
            panel.attachToDisplay(DisplayGeometry(
                id: panel.attachedDisplay?.id ?? display.id, originX: frame.minX, originY: frame.minY,
                widthPoints: frame.width, heightPoints: frame.height, scaleFactor: display.scaleFactor
            ))
        }
        panel.orderFrontRegardless()
        onWindowsChanged?()
    }
}
