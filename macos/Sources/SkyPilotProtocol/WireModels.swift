import Foundation

// MARK: - Normalized Geometry & Display Metadata

public struct NormalizedPoint: Codable, Sendable, Equatable, Hashable {
    public let x: Int
    public let y: Int

    public init(x: Int, y: Int) {
        self.x = x
        self.y = y
    }
}

public struct NormalizedRect: Codable, Sendable, Equatable, Hashable {
    public let x1: Int
    public let y1: Int
    public let x2: Int
    public let y2: Int

    public init(x1: Int, y1: Int, x2: Int, y2: Int) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
    }
}

public struct DisplayGeometry: Codable, Sendable, Equatable, Hashable {
    public let id: UInt32
    public let originX: Double
    public let originY: Double
    public let widthPoints: Double
    public let heightPoints: Double
    public let scaleFactor: Double

    /// Programmatic initializer kept unchecked so `CoordinateMapper` unit tests and callers
    /// can exercise degenerate or non-finite display geometries safely.
    public init(
        id: UInt32,
        originX: Double = 0.0,
        originY: Double = 0.0,
        widthPoints: Double,
        heightPoints: Double,
        scaleFactor: Double
    ) {
        self.id = id
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scaleFactor = scaleFactor
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case originX
        case originY
        case widthPoints
        case heightPoints
        case scaleFactor
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let id = try container.decode(UInt32.self, forKey: .id)
        let originX = try container.decodeIfPresent(Double.self, forKey: .originX) ?? 0.0
        let originY = try container.decodeIfPresent(Double.self, forKey: .originY) ?? 0.0
        let widthPoints = try container.decode(Double.self, forKey: .widthPoints)
        let heightPoints = try container.decode(Double.self, forKey: .heightPoints)
        let scaleFactor = try container.decode(Double.self, forKey: .scaleFactor)

        guard originX.isFinite else {
            throw DecodingError.dataCorruptedError(
                forKey: .originX,
                in: container,
                debugDescription: "DisplayGeometry.originX must be finite"
            )
        }
        guard originY.isFinite else {
            throw DecodingError.dataCorruptedError(
                forKey: .originY,
                in: container,
                debugDescription: "DisplayGeometry.originY must be finite"
            )
        }
        guard widthPoints.isFinite, widthPoints > 0 else {
            throw DecodingError.dataCorruptedError(
                forKey: .widthPoints,
                in: container,
                debugDescription: "DisplayGeometry.widthPoints must be finite and positive"
            )
        }
        guard heightPoints.isFinite, heightPoints > 0 else {
            throw DecodingError.dataCorruptedError(
                forKey: .heightPoints,
                in: container,
                debugDescription: "DisplayGeometry.heightPoints must be finite and positive"
            )
        }
        guard scaleFactor.isFinite, scaleFactor > 0 else {
            throw DecodingError.dataCorruptedError(
                forKey: .scaleFactor,
                in: container,
                debugDescription: "DisplayGeometry.scaleFactor must be finite and positive"
            )
        }

        self.id = id
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scaleFactor = scaleFactor
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(originX, forKey: .originX)
        try container.encode(originY, forKey: .originY)
        try container.encode(widthPoints, forKey: .widthPoints)
        try container.encode(heightPoints, forKey: .heightPoints)
        try container.encode(scaleFactor, forKey: .scaleFactor)
    }
}

public struct DisplaySummary: Codable, Sendable, Equatable, Hashable {
    public let id: UInt32
    public let originX: Double
    public let originY: Double
    public let widthPoints: Double
    public let heightPoints: Double
    public let scaleFactor: Double?
    public let thumbnailRect: NormalizedRect?

    public init(
        id: UInt32,
        originX: Double = 0.0,
        originY: Double = 0.0,
        widthPoints: Double,
        heightPoints: Double,
        scaleFactor: Double? = nil,
        thumbnailRect: NormalizedRect? = nil
    ) {
        self.id = id
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scaleFactor = scaleFactor
        self.thumbnailRect = thumbnailRect
    }

    public init(geometry: DisplayGeometry, thumbnailRect: NormalizedRect? = nil) {
        self.id = geometry.id
        self.originX = geometry.originX
        self.originY = geometry.originY
        self.widthPoints = geometry.widthPoints
        self.heightPoints = geometry.heightPoints
        self.scaleFactor = geometry.scaleFactor
        self.thumbnailRect = thumbnailRect
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case originX
        case originY
        case widthPoints
        case heightPoints
        case scaleFactor
        case thumbnailRect
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let id = try container.decode(UInt32.self, forKey: .id)
        let originX = try container.decodeIfPresent(Double.self, forKey: .originX) ?? 0.0
        let originY = try container.decodeIfPresent(Double.self, forKey: .originY) ?? 0.0
        let widthPoints = try container.decode(Double.self, forKey: .widthPoints)
        let heightPoints = try container.decode(Double.self, forKey: .heightPoints)
        let scaleFactor = try container.decodeIfPresent(Double.self, forKey: .scaleFactor)
        let thumbnailRect = try container.decodeIfPresent(NormalizedRect.self, forKey: .thumbnailRect)

        guard originX.isFinite, originY.isFinite else {
            throw DecodingError.dataCorruptedError(
                forKey: .originX,
                in: container,
                debugDescription: "DisplaySummary origin must be finite"
            )
        }
        guard widthPoints.isFinite, widthPoints > 0, heightPoints.isFinite, heightPoints > 0 else {
            throw DecodingError.dataCorruptedError(
                forKey: .widthPoints,
                in: container,
                debugDescription: "DisplaySummary dimensions must be finite and positive"
            )
        }
        if let scaleFactor {
            guard scaleFactor.isFinite, scaleFactor > 0 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .scaleFactor,
                    in: container,
                    debugDescription: "DisplaySummary.scaleFactor must be finite and positive"
                )
            }
        }

        self.id = id
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scaleFactor = scaleFactor
        self.thumbnailRect = thumbnailRect
    }
}

// MARK: - Protocol Enumerations

public enum InterruptionScope: String, Codable, Sendable, Equatable, Hashable {
    case pointer
    case keyboard
    case click
    case escape
}

public enum CommandResultStatus: String, Codable, Sendable, Equatable, Hashable {
    case ok
    case skippedStale = "skipped_stale"
    case blockedSafety = "blocked_safety"
    case cancelledByUser = "cancelled_by_user"
    case error
}

public enum DispatchOperation: String, Codable, Sendable, Equatable, Hashable {
    case begin
    case delta
    case ready
    case cancelled
}

public enum CommandTargetMode: String, Codable, Sendable, Equatable {
    case focused
    case documentNavigation
}

public enum InteractionStatus: String, Codable, Sendable, Equatable, Hashable {
    case inProgress = "IN_PROGRESS"
    case idle = "IDLE"
}

public struct TaskView: Codable, Sendable, Equatable {
    public enum Phase: String, Codable, Sendable {
        case accepted, thinking, acting, checking, waiting, paused, done, failed, stopped
    }

    public enum Activity: String, Codable, Sendable {
        case open, search, edit, organize, read, submit, other
    }

    public enum Reason: String, Codable, Sendable {
        case external, loading, model, takeover, uncertain, stalled, offline, user
        case missingTarget = "missing_target"
        case activeTime = "active_time"
        case stepLimit = "step_limit"
        case goalCheck = "goal_check"
        case documentCheck = "document_check"
    }

    public let runId: Int
    public let inputId: UUID?
    public let taskId: Int?
    public let revision: Int
    public let phase: Phase
    public let activity: Activity
    public let verified: Int?
    public let total: Int?
    public let reason: Reason?

    public var isActive: Bool {
        switch phase {
        case .accepted, .thinking, .acting, .checking, .waiting: true
        case .paused, .done, .failed, .stopped: false
        }
    }

    public init(runId: Int, taskId: Int? = nil, revision: Int, phase: Phase, activity: Activity,
                verified: Int? = nil, total: Int? = nil, reason: Reason? = nil, inputId: UUID? = nil) {
        self.runId = runId
        self.inputId = inputId
        self.taskId = taskId
        self.revision = revision
        self.phase = phase
        self.activity = activity
        self.verified = verified
        self.total = total
        self.reason = reason
    }
}

public struct PendingTask: Codable, Sendable, Equatable {
    public enum State: String, Codable, Sendable {
        case queued, paused
    }

    public let taskId: Int
    public let activity: TaskView.Activity
    public let state: State
    public let verified: Int?
    public let total: Int?
    public let afterTaskId: Int?

    public init(taskId: Int, activity: TaskView.Activity, state: State,
                verified: Int? = nil, total: Int? = nil, afterTaskId: Int? = nil) {
        self.taskId = taskId
        self.activity = activity
        self.state = state
        self.verified = verified
        self.total = total
        self.afterTaskId = afterTaskId
    }
}

public struct TaskControl: Codable, Sendable, Equatable {
    public enum Action: String, Codable, Sendable {
        case pause, resume, dismiss
    }

    public let action: Action
    public let taskId: Int?
    public let runId: Int?

    public init(action: Action, taskId: Int? = nil, runId: Int? = nil) {
        self.action = action
        self.taskId = taskId
        self.runId = runId
    }
}

public struct MemoryControl: Codable, Sendable, Equatable {
    public enum Action: String, Codable, Sendable {
        case list, clearCompleted, deleteNote
    }

    public let action: Action
    public let path: String?

    public init(action: Action, path: String? = nil) {
        self.action = action
        self.path = path
    }
}

public struct TaskReceipt: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable {
        case success, info, paused, error
    }

    public let kind: Kind
    public let text: String
    public let commandId: String?

    public init(kind: Kind, text: String, commandId: String? = nil) {
        self.kind = kind
        self.text = text
        self.commandId = commandId
    }
}

public enum TranscriptRole: String, Codable, Sendable, Equatable, Hashable {
    case user
    case assistant
}

public enum MovementPreset: String, Codable, Sendable, Equatable, Hashable {
    case deliberate
    case balanced
    case fast
}

public enum MouseButton: String, Codable, Sendable, Equatable, Hashable {
    case left
    case right
    case middle
}

public enum InkTool: String, Codable, Sendable, Equatable, Hashable {
    case pen, pen2, pen3, pen4, pen5, pen6, pen7
    case highlighter, eraser, selection, bg, text1
}

public enum AnnotationShapeKind: String, Codable, Sendable, Equatable, Hashable {
    case circle
    case box
    case arrow
    case line
    case polyline
    case rect, fill, arc, spotlight
}

public enum InkOperation: String, Codable, Sendable {
    case begin, delta, ready, move, down, lift, on, off
}

public enum InkSelectionEdit: String, Codable, Sendable {
    case copy, cut, paste
}

public enum CanvasAction: String, Codable, Sendable {
    case open, close, clear, focus
}

public enum WindowTarget: String, Codable, Sendable {
    case frontmost
}

private extension NormalizedPoint {
    var isInBounds: Bool { (0...1000).contains(x) && (0...1000).contains(y) }
}

private extension NormalizedRect {
    var isArea: Bool { x1 >= 0 && y1 >= 0 && x1 < x2 && y1 < y2 && x2 <= 1000 && y2 <= 1000 }
}

public struct InkAction: Codable, Equatable, Sendable {
    public var id: String?
    public var tool: InkTool
    public var points: [NormalizedPoint]
    public var colorHex: String?
    public var lineWidth: Double?
    public var op: InkOperation?
    public var speed: Double?
    public var text: String?
    public var selectionEdit: InkSelectionEdit?
    public var pasteAt: NormalizedPoint?
    public var canvasId: String?

    public func validationError(dispatch: DispatchOperation) -> String? {
        if let lineWidth, !lineWidth.isFinite || lineWidth <= 0 { return "ink lineWidth must be finite and positive" }
        if let speed, !(1...10000).contains(speed) { return "Use speed 1 to 10000 on pens, bg or eraser." }
        if !points.allSatisfy(\.isInBounds) || pasteAt?.isInBounds == false { return "Use coordinates in 0...1000." }
        let background = op == .on || op == .off
        let marker = background || op == .move || op == .down || op == .lift
        if marker && tool != .bg { return "Only bg accepts move, down, lift, on and off." }
        if background && (!points.isEmpty || speed != nil || lineWidth != nil || (op == .off && colorHex != nil)) {
            return "Use bg on with optional color or bg off without arguments."
        }
        if selectionEdit != nil && (tool != .selection || !points.isEmpty || op != nil) {
            return "Use selection copy, cut or paste without drawing points."
        }
        if pasteAt != nil && selectionEdit != .paste { return "Only selection paste accepts pasteAt." }
        if tool == .selection && (colorHex != nil || speed != nil || lineWidth != nil) {
            return "Selection does not accept color, size or speed."
        }
        if tool == .text1 {
            if points.count != 1 || text?.isEmpty != false || speed != nil { return "Use text1 with one point and text." }
        } else if text != nil {
            return "Only text1 accepts text."
        }
        if points.isEmpty && dispatch != .begin && dispatch != .cancelled && op != .begin && selectionEdit == nil &&
            !background && op != .lift && op != .down {
            return "Supply at least one drawing point."
        }
        return nil
    }
}

public struct ShapeAction: Codable, Equatable, Sendable {
    public var id: String?
    public let shape: AnnotationShapeKind
    public var rect: NormalizedRect?
    public var points: [NormalizedPoint]?
    public let colorHex: String?
    public let fillHex: String?
    public let lineWidth: Double?
    public var center: NormalizedPoint?
    public let radius: Int?
    public let startAngleDeg: Double?
    public let endAngleDeg: Double?
    public var windowTarget: WindowTarget?
    public let dimOpacity: Double?
    public let canvasId: String?

    public var validationError: String? {
        if let lineWidth, !lineWidth.isFinite || lineWidth <= 0 { return "shape lineWidth must be finite and positive" }
        if let points, points.count < 2 || !points.allSatisfy(\.isInBounds) { return "Use at least two points in 0...1000." }
        if let radius, !(1...1000).contains(radius) { return "Use a positive radius up to 1000." }
        if let dimOpacity, !(0...1).contains(dimOpacity) { return "Use dimOpacity in 0...1." }
        switch shape {
        case .arc:
            guard center?.isInBounds == true, radius != nil, startAngleDeg?.isFinite == true, endAngleDeg?.isFinite == true
            else { return "Arc requires center, radius, startAngleDeg and endAngleDeg." }
        case .spotlight:
            if rect != nil ? (rect?.isArea != true || windowTarget != nil) : windowTarget == nil {
                return "Use a nonempty spotlight rectangle or windowTarget frontmost."
            }
        case .rect, .fill:
            if let rect {
                if !rect.isArea { return "Use nonempty top-left to bottom-right corners." }
            } else if let points, points.count == 2, points[0].x < points[1].x, points[0].y < points[1].y {
                return nil
            } else {
                return "Specify a nonempty rect or two top-left to bottom-right points."
            }
        case .polyline:
            if points == nil && rect == nil { return "polyline shape requires either points or rect" }
        default:
            if rect == nil { return "\(shape.rawValue) shape requires rect" }
        }
        return nil
    }
}

// MARK: - DesktopAction

public enum DesktopActionKind: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case move
    case click
    case doubleClick = "double_click"
    case rightClick = "right_click"
    case drag
    case scroll
    case type
    case hotkey
    case authorizeOpen = "authorize_open"
    case hold
    case release
    case angle
    case wait
    case inspect
    case confirm
    case ink
    case shape
    case platter
    case label
    case clearAnnotations = "clear_annotations"
    case canvas
    case canvasList = "canvas_list"
}

public enum DesktopAction: Codable, Sendable, Equatable {
    case move(point: NormalizedPoint, preset: MovementPreset? = nil)
    case click(point: NormalizedPoint, button: MouseButton = .left, clickCount: Int? = nil)
    case doubleClick(point: NormalizedPoint)
    case rightClick(point: NormalizedPoint)
    case drag(
        from: NormalizedPoint,
        to: NormalizedPoint,
        waypoints: [NormalizedPoint]? = nil
    )
    case scroll(point: NormalizedPoint, deltaX: Int, deltaY: Int)
    case type(
        text: String,
        point: NormalizedPoint? = nil,
        pressEnter: Bool = false,
        clearFirst: Bool = false
    )
    case hotkey(keys: [String], requiredBrowserBundleId: String? = nil)
    case authorizeOpen(appName: String)
    case hold(point: NormalizedPoint, button: MouseButton? = nil, keys: [String] = [])
    case release
    case angle(degrees: Double)
    case wait(milliseconds: Int)
    case inspect(localOnly: Bool = false, point: NormalizedPoint? = nil, includeUserReference: Bool = false)
    case confirm(
        confirmId: String,
        point: NormalizedPoint,
        title: String,
        timeoutMs: Int
    )
    case ink(InkAction)
    case shape(ShapeAction)
    case platter(
        id: String? = nil,
        rect: NormalizedRect,
        title: String = "",
        body: String,
        tintHex: String? = nil,
        cornerRadius: Double? = nil,
        canvasId: String? = nil
    )
    case label(
        id: String? = nil,
        point: NormalizedPoint,
        text: String,
        style: String? = nil,
        colorHex: String? = nil,
        emphasized: Bool? = nil,
        backgroundHex: String? = nil,
        canvasId: String? = nil
    )
    case clearAnnotations(targetId: String? = nil, canvasId: String? = nil)
    case canvas(action: CanvasAction, canvasId: String, title: String? = nil, rect: NormalizedRect? = nil)
    case canvasList

    // Keep the original labeled constructors while carrying the complete payload through projection and replay.
    public static var inspect: DesktopAction { .inspect(localOnly: false) }

    public static func ink(
        id: String? = nil, tool: InkTool = .pen, points: [NormalizedPoint],
        colorHex: String? = nil, lineWidth: Double? = nil, op: InkOperation? = nil, speed: Double? = nil,
        text: String? = nil, selectionEdit: InkSelectionEdit? = nil, pasteAt: NormalizedPoint? = nil,
        canvasId: String? = nil
    ) -> DesktopAction {
        .ink(InkAction(id: id, tool: tool, points: points, colorHex: colorHex, lineWidth: lineWidth, op: op,
                       speed: speed, text: text, selectionEdit: selectionEdit, pasteAt: pasteAt, canvasId: canvasId))
    }

    public static func shape(
        id: String? = nil, shape: AnnotationShapeKind, rect: NormalizedRect? = nil,
        points: [NormalizedPoint]? = nil, colorHex: String? = nil, fillHex: String? = nil,
        lineWidth: Double? = nil, center: NormalizedPoint? = nil, radius: Int? = nil,
        startAngleDeg: Double? = nil, endAngleDeg: Double? = nil, windowTarget: WindowTarget? = nil,
        dimOpacity: Double? = nil, canvasId: String? = nil
    ) -> DesktopAction {
        .shape(ShapeAction(id: id, shape: shape, rect: rect, points: points, colorHex: colorHex,
                           fillHex: fillHex, lineWidth: lineWidth, center: center, radius: radius,
                           startAngleDeg: startAngleDeg, endAngleDeg: endAngleDeg, windowTarget: windowTarget,
                           dimOpacity: dimOpacity, canvasId: canvasId))
    }

    public var canvasId: String? {
        switch self {
        case let .ink(ink): return ink.canvasId
        case let .shape(shape): return shape.canvasId
        case let .platter(_, _, _, _, _, _, canvasId),
             let .label(_, _, _, _, _, _, _, canvasId),
             let .clearAnnotations(_, canvasId): return canvasId
        case let .canvas(_, canvasId, _, _): return canvasId
        default: return nil
        }
    }

    public var drawingID: String? {
        switch self {
        case let .ink(ink): return ink.id
        case let .shape(shape): return shape.id
        case let .platter(id, _, _, _, _, _, _), let .label(id, _, _, _, _, _, _, _): return id
        default: return nil
        }
    }

    public var kind: DesktopActionKind {
        switch self {
        case .move: return .move
        case .click: return .click
        case .doubleClick: return .doubleClick
        case .rightClick: return .rightClick
        case .drag: return .drag
        case .scroll: return .scroll
        case .type: return .type
        case .hotkey: return .hotkey
        case .authorizeOpen: return .authorizeOpen
        case .hold: return .hold
        case .release: return .release
        case .angle: return .angle
        case .wait: return .wait
        case .inspect: return .inspect
        case .confirm: return .confirm
        case .ink: return .ink
        case .shape: return .shape
        case .platter: return .platter
        case .label: return .label
        case .clearAnnotations: return .clearAnnotations
        case .canvas: return .canvas
        case .canvasList: return .canvasList
        }
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case point
        case preset
        case button
        case clickCount
        case from
        case to
        case waypoints
        case deltaX
        case deltaY
        case text
        case pressEnter
        case clearFirst
        case keys
        case requiredBrowserBundleId
        case appName
        case degrees
        case milliseconds
        case localOnly
        case includeUserReference
        case confirmId
        case title
        case timeoutMs
        case id
        case colorHex
        case backgroundHex
        case action
        case canvasId
        case rect
        case body
        case tintHex
        case cornerRadius
        case style
        case emphasized
        case targetId
    }

    public init(from decoder: any Decoder) throws {
        try self.init(from: decoder, dispatch: .ready)
    }

    fileprivate init(from decoder: any Decoder, dispatch: DispatchOperation) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(DesktopActionKind.self, forKey: .kind)
        let canvasId = try container.decodeIfPresent(String.self, forKey: .canvasId)
        if canvasId?.isEmpty == true {
            throw DecodingError.dataCorruptedError(forKey: .canvasId, in: container, debugDescription: "Supply a canvas ID.")
        }

        switch kind {
        case .move:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let preset = try container.decodeIfPresent(MovementPreset.self, forKey: .preset)
            self = .move(point: point, preset: preset)

        case .click:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let button = try container.decodeIfPresent(MouseButton.self, forKey: .button) ?? .left
            let clickCount = try container.decodeIfPresent(Int.self, forKey: .clickCount)
            if let clickCount {
                guard (1...3).contains(clickCount) else {
                    throw DecodingError.dataCorruptedError(
                        forKey: .clickCount,
                        in: container,
                        debugDescription: "click clickCount must be between 1 and 3"
                    )
                }
            }
            self = .click(point: point, button: button, clickCount: clickCount)

        case .doubleClick:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            self = .doubleClick(point: point)

        case .rightClick:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            self = .rightClick(point: point)

        case .drag:
            let from = try container.decode(NormalizedPoint.self, forKey: .from)
            let to = try container.decode(NormalizedPoint.self, forKey: .to)
            let waypoints = try container.decodeIfPresent([NormalizedPoint].self, forKey: .waypoints)
            self = .drag(from: from, to: to, waypoints: waypoints)

        case .scroll:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let deltaX = try container.decode(Int.self, forKey: .deltaX)
            let deltaY = try container.decode(Int.self, forKey: .deltaY)
            self = .scroll(point: point, deltaX: deltaX, deltaY: deltaY)

        case .type:
            let text = try container.decode(String.self, forKey: .text)
            let point = try container.decodeIfPresent(NormalizedPoint.self, forKey: .point)
            let pressEnter = try container.decodeIfPresent(Bool.self, forKey: .pressEnter) ?? false
            let clearFirst = try container.decodeIfPresent(Bool.self, forKey: .clearFirst) ?? false
            self = .type(text: text, point: point, pressEnter: pressEnter, clearFirst: clearFirst)

        case .hotkey:
            let keys = try container.decode([String].self, forKey: .keys)
            guard !keys.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .keys,
                    in: container,
                    debugDescription: "hotkey action requires at least one key"
                )
            }
            self = .hotkey(
                keys: keys,
                requiredBrowserBundleId: try container.decodeIfPresent(String.self, forKey: .requiredBrowserBundleId)
            )

        case .authorizeOpen:
            self = .authorizeOpen(appName: try container.decode(String.self, forKey: .appName))

        case .hold:
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let button = try container.decodeIfPresent(MouseButton.self, forKey: .button)
            let keys = try container.decodeIfPresent([String].self, forKey: .keys) ?? []
            guard (button != nil || !keys.isEmpty), !keys.contains("") else {
                throw DecodingError.dataCorruptedError(
                    forKey: .keys, in: container, debugDescription: "hold requires a button or keys"
                )
            }
            self = .hold(point: point, button: button, keys: keys)

        case .release:
            self = .release

        case .angle:
            let degrees = try container.decode(Double.self, forKey: .degrees)
            guard (-360...360).contains(degrees) else {
                throw DecodingError.dataCorruptedError(
                    forKey: .degrees, in: container, debugDescription: "angle must be in -360...360"
                )
            }
            self = .angle(degrees: degrees)

        case .wait:
            let milliseconds = try container.decode(Int.self, forKey: .milliseconds)
            guard milliseconds >= 0 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .milliseconds,
                    in: container,
                    debugDescription: "wait milliseconds must be non-negative"
                )
            }
            self = .wait(milliseconds: milliseconds)

        case .inspect:
            self = .inspect(
                localOnly: try container.decodeIfPresent(Bool.self, forKey: .localOnly) ?? false,
                point: try container.decodeIfPresent(NormalizedPoint.self, forKey: .point),
                includeUserReference: try container.decodeIfPresent(Bool.self, forKey: .includeUserReference) ?? false
            )

        case .confirm:
            let confirmId = try container.decode(String.self, forKey: .confirmId)
            guard !confirmId.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .confirmId,
                    in: container,
                    debugDescription: "confirmId must be non-empty"
                )
            }
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let title = try container.decode(String.self, forKey: .title)
            let timeoutMs = try container.decode(Int.self, forKey: .timeoutMs)
            guard timeoutMs > 0 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .timeoutMs,
                    in: container,
                    debugDescription: "confirm timeoutMs must be positive"
                )
            }
            self = .confirm(
                confirmId: confirmId,
                point: point,
                title: title,
                timeoutMs: timeoutMs
            )

        case .ink:
            let ink = try InkAction(from: decoder)
            if let message = ink.validationError(dispatch: dispatch) {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: message)
            }
            self = .ink(ink)

        case .shape:
            let shape = try ShapeAction(from: decoder)
            if let message = shape.validationError {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: message)
            }
            self = .shape(shape)

        case .platter:
            let id = try container.decodeIfPresent(String.self, forKey: .id)
            let rect = try container.decode(NormalizedRect.self, forKey: .rect)
            let title = try container.decode(String.self, forKey: .title)
            let body = try container.decode(String.self, forKey: .body)
            let tintHex = try container.decodeIfPresent(String.self, forKey: .tintHex)
            let cornerRadius = try container.decodeIfPresent(Double.self, forKey: .cornerRadius)
            if let cornerRadius {
                guard cornerRadius.isFinite, cornerRadius >= 0 else {
                    throw DecodingError.dataCorruptedError(
                        forKey: .cornerRadius,
                        in: container,
                        debugDescription: "platter cornerRadius must be finite and non-negative"
                    )
                }
            }
            self = .platter(
                id: id,
                rect: rect,
                title: title,
                body: body,
                tintHex: tintHex,
                cornerRadius: cornerRadius,
                canvasId: canvasId
            )

        case .label:
            let id = try container.decodeIfPresent(String.self, forKey: .id)
            let point = try container.decode(NormalizedPoint.self, forKey: .point)
            let text = try container.decode(String.self, forKey: .text)
            let style = try container.decodeIfPresent(String.self, forKey: .style).map { value in
                ["largeTitle", "title1", "title2", "title3", "headline", "body", "callout",
                 "subheadline", "footnote", "caption1", "caption2"].first { $0.lowercased() == value.lowercased() } ?? value
            }
            let colorHex = try container.decodeIfPresent(String.self, forKey: .colorHex)
            let emphasized = try container.decodeIfPresent(Bool.self, forKey: .emphasized)
            self = .label(
                id: id,
                point: point,
                text: text,
                style: style,
                colorHex: colorHex,
                emphasized: emphasized,
                backgroundHex: try container.decodeIfPresent(String.self, forKey: .backgroundHex),
                canvasId: canvasId
            )

        case .clearAnnotations:
            let targetId = try container.decodeIfPresent(String.self, forKey: .targetId)
            self = .clearAnnotations(targetId: targetId, canvasId: canvasId)

        case .canvas:
            guard let canvasId else {
                throw DecodingError.keyNotFound(CodingKeys.canvasId, .init(codingPath: decoder.codingPath, debugDescription: "Supply a canvas ID."))
            }
            let rect = try container.decodeIfPresent(NormalizedRect.self, forKey: .rect)
            if rect?.isArea == false {
                throw DecodingError.dataCorruptedError(forKey: .rect, in: container, debugDescription: "Use a nonempty canvas rect.")
            }
            self = .canvas(action: try container.decode(CanvasAction.self, forKey: .action), canvasId: canvasId,
                           title: try container.decodeIfPresent(String.self, forKey: .title), rect: rect)

        case .canvasList:
            self = .canvasList
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind, forKey: .kind)

        switch self {
        case let .move(point, preset):
            try container.encode(point, forKey: .point)
            try container.encodeIfPresent(preset, forKey: .preset)

        case let .click(point, button, clickCount):
            try container.encode(point, forKey: .point)
            try container.encode(button, forKey: .button)
            try container.encodeIfPresent(clickCount, forKey: .clickCount)

        case let .doubleClick(point):
            try container.encode(point, forKey: .point)

        case let .rightClick(point):
            try container.encode(point, forKey: .point)

        case let .drag(from, to, waypoints):
            try container.encode(from, forKey: .from)
            try container.encode(to, forKey: .to)
            try container.encodeIfPresent(waypoints, forKey: .waypoints)

        case let .scroll(point, deltaX, deltaY):
            try container.encode(point, forKey: .point)
            try container.encode(deltaX, forKey: .deltaX)
            try container.encode(deltaY, forKey: .deltaY)

        case let .type(text, point, pressEnter, clearFirst):
            try container.encodeIfPresent(point, forKey: .point)
            try container.encode(text, forKey: .text)
            try container.encode(pressEnter, forKey: .pressEnter)
            try container.encode(clearFirst, forKey: .clearFirst)

        case let .hotkey(keys, requiredBrowserBundleId):
            try container.encode(keys, forKey: .keys)
            try container.encodeIfPresent(requiredBrowserBundleId, forKey: .requiredBrowserBundleId)

        case let .authorizeOpen(appName):
            try container.encode(appName, forKey: .appName)

        case let .hold(point, button, keys):
            try container.encode(point, forKey: .point)
            try container.encodeIfPresent(button, forKey: .button)
            if !keys.isEmpty {
                try container.encode(keys, forKey: .keys)
            }

        case .release:
            break

        case let .angle(degrees):
            try container.encode(degrees, forKey: .degrees)

        case let .wait(milliseconds):
            try container.encode(milliseconds, forKey: .milliseconds)

        case let .inspect(localOnly, point, includeUserReference):
            if localOnly { try container.encode(true, forKey: .localOnly) }
            if includeUserReference { try container.encode(true, forKey: .includeUserReference) }
            try container.encodeIfPresent(point, forKey: .point)

        case let .confirm(confirmId, point, title, timeoutMs):
            try container.encode(confirmId, forKey: .confirmId)
            try container.encode(point, forKey: .point)
            try container.encode(title, forKey: .title)
            try container.encode(timeoutMs, forKey: .timeoutMs)

        case let .ink(ink):
            try ink.encode(to: encoder)

        case let .shape(shape):
            try shape.encode(to: encoder)

        case let .platter(id, rect, title, body, tintHex, cornerRadius, canvasId):
            try container.encodeIfPresent(canvasId, forKey: .canvasId)
            try container.encodeIfPresent(id, forKey: .id)
            try container.encode(rect, forKey: .rect)
            try container.encode(title, forKey: .title)
            try container.encode(body, forKey: .body)
            try container.encodeIfPresent(tintHex, forKey: .tintHex)
            try container.encodeIfPresent(cornerRadius, forKey: .cornerRadius)

        case let .label(id, point, text, style, colorHex, emphasized, backgroundHex, canvasId):
            try container.encodeIfPresent(canvasId, forKey: .canvasId)
            try container.encodeIfPresent(backgroundHex, forKey: .backgroundHex)
            try container.encodeIfPresent(id, forKey: .id)
            try container.encode(point, forKey: .point)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(style, forKey: .style)
            try container.encodeIfPresent(colorHex, forKey: .colorHex)
            try container.encodeIfPresent(emphasized, forKey: .emphasized)

        case let .clearAnnotations(targetId, canvasId):
            try container.encodeIfPresent(canvasId, forKey: .canvasId)
            try container.encodeIfPresent(targetId, forKey: .targetId)

        case let .canvas(action, canvasId, title, rect):
            try container.encode(action, forKey: .action)
            try container.encode(canvasId, forKey: .canvasId)
            try container.encodeIfPresent(title, forKey: .title)
            try container.encodeIfPresent(rect, forKey: .rect)

        case .canvasList:
            break
        }
    }
}

// MARK: - Client -> Gateway Envelope

public struct MediaFramePayload: Codable, Sendable, Equatable {
    public let frameId: Int
    public let captureNtpMs: Int64
    public let displayGeneration: Int
    public let widthPx: Int
    public let heightPx: Int
    public let jpegBase64: String
    public let displays: [DisplaySummary]?
    public let activeDisplayId: UInt32?
    public let mouseDisplayId: UInt32?
    public let isPeekingDisplay: Bool?
    public let changedRect: NormalizedRect?
    public let busyAnimation: Bool?
    public let frontmostBundleId: String?
    public let activeBrowser: String?
    public let supportsApplicationOpened: Bool?
    public package(set) var sentAtNtpMs: Int64?

    public init(
        frameId: Int,
        captureNtpMs: Int64,
        displayGeneration: Int,
        widthPx: Int,
        heightPx: Int,
        jpegBase64: String,
        displays: [DisplaySummary]? = nil,
        activeDisplayId: UInt32? = nil,
        mouseDisplayId: UInt32? = nil,
        isPeekingDisplay: Bool? = nil,
        changedRect: NormalizedRect? = nil,
        busyAnimation: Bool? = nil,
        frontmostBundleId: String? = nil,
        activeBrowser: String? = nil,
        supportsApplicationOpened: Bool? = nil,
        sentAtNtpMs: Int64? = nil
    ) {
        self.frameId = frameId
        self.captureNtpMs = captureNtpMs
        self.displayGeneration = displayGeneration
        self.widthPx = widthPx
        self.heightPx = heightPx
        self.jpegBase64 = jpegBase64
        self.displays = displays
        self.activeDisplayId = activeDisplayId
        self.mouseDisplayId = mouseDisplayId
        self.isPeekingDisplay = isPeekingDisplay
        self.changedRect = changedRect
        self.busyAnimation = busyAnimation
        self.frontmostBundleId = frontmostBundleId
        self.activeBrowser = activeBrowser
        self.supportsApplicationOpened = supportsApplicationOpened
        self.sentAtNtpMs = sentAtNtpMs
    }

    public var hasMultiDisplayMetadata: Bool {
        displays != nil || activeDisplayId != nil || mouseDisplayId != nil || isPeekingDisplay != nil
    }
}

public struct AXControl: Codable, Sendable, Equatable {
    public let role: String
    public let title: String
    public let enabled: Bool
    public let bounds: NormalizedRect

    public init(role: String, title: String, enabled: Bool, bounds: NormalizedRect) {
        self.role = role
        self.title = title
        self.enabled = enabled
        self.bounds = bounds
    }
}

public struct AXControlSnapshot: Codable, Sendable, Equatable {
    public let frameId: Int
    public let displayGeneration: Int
    public let activeDisplayId: UInt32
    public let lineageId: String
    public let bundleId: String?
    public let controls: [AXControl]

    public init(
        frameId: Int, displayGeneration: Int, activeDisplayId: UInt32, lineageId: String,
        bundleId: String?, controls: [AXControl]
    ) {
        self.frameId = frameId
        self.displayGeneration = displayGeneration
        self.activeDisplayId = activeDisplayId
        self.lineageId = lineageId
        self.bundleId = bundleId
        self.controls = controls
    }
}

public struct DocumentCheck: Codable, Sendable, Equatable {
    public let expectedRef: String?
    public let writeCommandId: String?

    public init(expectedRef: String? = nil, writeCommandId: String? = nil) {
        self.expectedRef = expectedRef
        self.writeCommandId = writeCommandId
    }
}

public struct DocumentObservation: Codable, Sendable, Equatable {
    public let ref: String
    public let bodyFocused: Bool
    public let empty: Bool?
    public let writeMatch: String?
    public let prefixLength: Int?

    public init(ref: String, bodyFocused: Bool, empty: Bool? = nil, writeMatch: String? = nil, prefixLength: Int? = nil) {
        self.ref = ref
        self.bodyFocused = bodyFocused
        self.empty = empty
        self.writeMatch = writeMatch
        self.prefixLength = prefixLength
    }
}

public struct CommandResultPayload: Codable, Sendable, Equatable {
    public let commandId: String
    public let status: CommandResultStatus
    public let detail: String?
    public let axSnapshot: String?
    public let axControls: AXControlSnapshot?
    public let document: DocumentObservation?
    public let userPoint: NormalizedPoint?
    public let newDisplayGeneration: Int?
    public let partialTypedText: String?
    public let actionCompletedAtNtpMs: Int64?
    public let reticleJpegBase64: String?

    public init(
        commandId: String,
        status: CommandResultStatus,
        detail: String? = nil,
        axSnapshot: String? = nil,
        axControls: AXControlSnapshot? = nil,
        userPoint: NormalizedPoint? = nil,
        newDisplayGeneration: Int? = nil,
        partialTypedText: String? = nil,
        actionCompletedAtNtpMs: Int64? = nil,
        reticleJpegBase64: String? = nil,
        document: DocumentObservation? = nil
    ) {
        self.commandId = commandId
        self.status = status
        self.detail = detail
        self.axSnapshot = axSnapshot
        self.axControls = axControls
        self.document = document
        self.userPoint = userPoint
        self.newDisplayGeneration = newDisplayGeneration
        self.partialTypedText = partialTypedText
        self.actionCompletedAtNtpMs = actionCompletedAtNtpMs
        self.reticleJpegBase64 = reticleJpegBase64
    }
}

private struct PlaybackID: Decodable {
    let value: String

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        value = try container.decode(String.self)
        guard (1...256).contains(value.utf16.count) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid playbackId length")
        }
    }
}

public enum ClientEnvelope: Codable, Sendable, Equatable {
    case sessionStart(
        sessionId: String,
        display: DisplayGeometry,
        customInstructions: String? = nil,
        voiceName: String? = nil,
        singleWindow: Bool? = nil
    )
    case mediaAudio(pcm16Base64: String, sampleRate: Int = 16_000)
    case mediaAudioEnd
    case mediaPlayed(playbackId: String)
    case mediaFrame(
        frameId: Int,
        captureNtpMs: Int64,
        displayGeneration: Int,
        widthPx: Int,
        heightPx: Int,
        jpegBase64: String
    )
    case mediaFramePayload(MediaFramePayload)
    case inputText(text: String, inputId: UUID? = nil)
    case taskControl(TaskControl)
    case memoryControl(MemoryControl)
    case inputNack(
        revision: Int,
        scope: InterruptionScope,
        observedAtNtpMs: Int64,
        latestValidFrameId: Int
    )
    case commandResult(
        commandId: String,
        status: CommandResultStatus,
        detail: String? = nil,
        axSnapshot: String? = nil
    )
    case commandResultPayload(CommandResultPayload)
    case confirmDecision(confirmId: String, approved: Bool)

    public static func mediaFrame(_ payload: MediaFramePayload) -> ClientEnvelope {
        if payload.hasMultiDisplayMetadata || payload.changedRect != nil || payload.busyAnimation != nil
            || payload.frontmostBundleId != nil || payload.activeBrowser != nil
            || payload.supportsApplicationOpened != nil || payload.sentAtNtpMs != nil {
            return .mediaFramePayload(payload)
        }
        return .mediaFrame(
            frameId: payload.frameId,
            captureNtpMs: payload.captureNtpMs,
            displayGeneration: payload.displayGeneration,
            widthPx: payload.widthPx,
            heightPx: payload.heightPx,
            jpegBase64: payload.jpegBase64
        )
    }

    public static func commandResult(_ payload: CommandResultPayload) -> ClientEnvelope {
        if payload.newDisplayGeneration != nil || payload.partialTypedText != nil || payload.axControls != nil || payload.document != nil
            || payload.actionCompletedAtNtpMs != nil || payload.reticleJpegBase64 != nil || payload.userPoint != nil {
            return .commandResultPayload(payload)
        }
        return .commandResult(
            commandId: payload.commandId,
            status: payload.status,
            detail: payload.detail,
            axSnapshot: payload.axSnapshot
        )
    }

    public var mediaFrameValue: MediaFramePayload? {
        switch self {
        case let .mediaFrame(frameId, captureNtpMs, displayGeneration, widthPx, heightPx, jpegBase64):
            return MediaFramePayload(
                frameId: frameId,
                captureNtpMs: captureNtpMs,
                displayGeneration: displayGeneration,
                widthPx: widthPx,
                heightPx: heightPx,
                jpegBase64: jpegBase64
            )
        case let .mediaFramePayload(payload):
            return payload
        default:
            return nil
        }
    }

    public var commandResultValue: CommandResultPayload? {
        switch self {
        case let .commandResult(commandId, status, detail, axSnapshot):
            return CommandResultPayload(
                commandId: commandId,
                status: status,
                detail: detail,
                axSnapshot: axSnapshot
            )
        case let .commandResultPayload(payload):
            return payload
        default:
            return nil
        }
    }

    /// Truncates `text` strictly along Swift `Character` boundaries so `result.utf16.count <= maxUTF16Units`
    /// (matching JavaScript / Zod `.max(8192)` UTF-16 string length validation without splitting astral emojis).
    public static func truncateInputTextToUTF16Limit(
        _ text: String,
        maxUTF16Units: Int = 8_192
    ) -> String {
        let limit = max(0, maxUTF16Units)
        if text.utf16.count <= limit {
            return text
        }
        var output = ""
        output.reserveCapacity(min(text.utf8.count, limit))
        var usedUnits = 0
        for ch in text {
            let chUnits = ch.utf16.count
            if usedUnits + chUnits > limit {
                break
            }
            output.append(ch)
            usedUnits += chUnits
        }
        return output
    }

    private enum MessageType: String, Codable {
        case sessionStart = "session.start"
        case mediaAudio = "media.audio"
        case mediaAudioEnd = "media.audio_end"
        case mediaPlayed = "media.played"
        case mediaFrame = "media.frame"
        case inputText = "input.text"
        case taskControl = "task.control"
        case memoryControl = "memory.control"
        case inputNack = "input.nack"
        case commandResult = "command.result"
        case confirmDecision = "confirm.decision"
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case sessionId
        case display
        case customInstructions
        case voiceName
        case singleWindow
        case pcm16Base64
        case playbackId
        case sampleRate
        case frameId
        case captureNtpMs
        case displayGeneration
        case widthPx
        case heightPx
        case jpegBase64
        case displays
        case activeDisplayId
        case mouseDisplayId
        case isPeekingDisplay
        case changedRect
        case busyAnimation
        case frontmostBundleId
        case activeBrowser
        case supportsApplicationOpened
        case sentAtNtpMs
        case text
        case inputId
        case revision
        case scope
        case observedAtNtpMs
        case latestValidFrameId
        case commandId
        case status
        case detail
        case axSnapshot
        case axControls
        case document
        case userPoint
        case newDisplayGeneration
        case partialTypedText
        case actionCompletedAtNtpMs
        case reticleJpegBase64
        case confirmId
        case approved
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let messageType = try container.decode(MessageType.self, forKey: .type)

        switch messageType {
        case .sessionStart:
            let sessionId = try container.decode(String.self, forKey: .sessionId)
            guard !sessionId.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .sessionId,
                    in: container,
                    debugDescription: "sessionId must be non-empty"
                )
            }
            let display = try container.decode(DisplayGeometry.self, forKey: .display)
            guard display.originX.isFinite,
                  display.originY.isFinite,
                  display.widthPoints.isFinite, display.widthPoints > 0,
                  display.heightPoints.isFinite, display.heightPoints > 0,
                  display.scaleFactor.isFinite, display.scaleFactor > 0
            else {
                throw DecodingError.dataCorruptedError(
                    forKey: .display,
                    in: container,
                    debugDescription: "session.start display geometry must have positive finite dimensions"
                )
            }
            self = .sessionStart(
                sessionId: sessionId,
                display: display,
                customInstructions: try container.decodeIfPresent(String.self, forKey: .customInstructions),
                voiceName: try container.decodeIfPresent(String.self, forKey: .voiceName),
                singleWindow: try container.decodeIfPresent(Bool.self, forKey: .singleWindow)
            )

        case .mediaAudio:
            let pcm16Base64 = try container.decode(String.self, forKey: .pcm16Base64)
            let sampleRate = try container.decode(Int.self, forKey: .sampleRate)
            guard !pcm16Base64.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .pcm16Base64,
                    in: container,
                    debugDescription: "pcm16Base64 must be non-empty"
                )
            }
            guard sampleRate == 16_000 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .sampleRate,
                    in: container,
                    debugDescription: "media.audio sampleRate must be 16000"
                )
            }
            self = .mediaAudio(pcm16Base64: pcm16Base64, sampleRate: sampleRate)

        case .mediaAudioEnd:
            self = .mediaAudioEnd

        case .mediaPlayed:
            self = .mediaPlayed(playbackId: try container.decode(PlaybackID.self, forKey: .playbackId).value)

        case .mediaFrame:
            let frameId = try container.decode(Int.self, forKey: .frameId)
            let captureNtpMs = try container.decode(Int64.self, forKey: .captureNtpMs)
            let displayGeneration = try container.decode(Int.self, forKey: .displayGeneration)
            let widthPx = try container.decode(Int.self, forKey: .widthPx)
            let heightPx = try container.decode(Int.self, forKey: .heightPx)
            let jpegBase64 = try container.decode(String.self, forKey: .jpegBase64)
            let displays = try container.decodeIfPresent([DisplaySummary].self, forKey: .displays)
            let activeDisplayId = try container.decodeIfPresent(UInt32.self, forKey: .activeDisplayId)
            let mouseDisplayId = try container.decodeIfPresent(UInt32.self, forKey: .mouseDisplayId)
            let isPeekingDisplay = try container.decodeIfPresent(Bool.self, forKey: .isPeekingDisplay)
            let changedRect = try container.decodeIfPresent(NormalizedRect.self, forKey: .changedRect)
            let busyAnimation = try container.decodeIfPresent(Bool.self, forKey: .busyAnimation)
            guard frameId >= 1, changedRect?.isArea != false,
                  captureNtpMs >= 0,
                  displayGeneration >= 1,
                  widthPx >= 1,
                  heightPx >= 1,
                  !jpegBase64.isEmpty
            else {
                throw DecodingError.dataCorruptedError(
                    forKey: .frameId,
                    in: container,
                    debugDescription: "media.frame metadata violates positive/non-negative wire bounds"
                )
            }
            self = Self.mediaFrame(
                MediaFramePayload(
                    frameId: frameId,
                    captureNtpMs: captureNtpMs,
                    displayGeneration: displayGeneration,
                    widthPx: widthPx,
                    heightPx: heightPx,
                    jpegBase64: jpegBase64,
                    displays: displays,
                    activeDisplayId: activeDisplayId,
                    mouseDisplayId: mouseDisplayId,
                    isPeekingDisplay: isPeekingDisplay,
                    changedRect: changedRect,
                    busyAnimation: busyAnimation,
                    frontmostBundleId: try container.decodeIfPresent(String.self, forKey: .frontmostBundleId),
                    activeBrowser: try container.decodeIfPresent(String.self, forKey: .activeBrowser),
                    supportsApplicationOpened: try container.decodeIfPresent(Bool.self, forKey: .supportsApplicationOpened),
                    sentAtNtpMs: try container.decodeIfPresent(Int64.self, forKey: .sentAtNtpMs)
                )
            )

        case .taskControl:
            self = .taskControl(try TaskControl(from: decoder))

        case .memoryControl:
            self = .memoryControl(try MemoryControl(from: decoder))

        case .inputText:
            let text = try container.decode(String.self, forKey: .text)
            guard !text.isEmpty, text.utf16.count <= 8_192 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .text,
                    in: container,
                    debugDescription: "input.text must contain 1...8192 UTF-16 code units"
                )
            }
            self = .inputText(text: text, inputId: try container.decodeIfPresent(UUID.self, forKey: .inputId))

        case .inputNack:
            let revision = try container.decode(Int.self, forKey: .revision)
            let scope = try container.decode(InterruptionScope.self, forKey: .scope)
            let observedAtNtpMs = try container.decode(Int64.self, forKey: .observedAtNtpMs)
            let latestValidFrameId = try container.decode(Int.self, forKey: .latestValidFrameId)
            guard revision >= 1, observedAtNtpMs >= 0, latestValidFrameId >= 0 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .revision,
                    in: container,
                    debugDescription: "input.nack fields violate positive/non-negative wire bounds"
                )
            }
            self = .inputNack(
                revision: revision,
                scope: scope,
                observedAtNtpMs: observedAtNtpMs,
                latestValidFrameId: latestValidFrameId
            )

        case .commandResult:
            let commandId = try container.decode(String.self, forKey: .commandId)
            guard !commandId.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .commandId,
                    in: container,
                    debugDescription: "commandId must be non-empty"
                )
            }
            let newDisplayGeneration = try container.decodeIfPresent(Int.self, forKey: .newDisplayGeneration)
            if let newDisplayGeneration, newDisplayGeneration < 1 {
                throw DecodingError.dataCorruptedError(
                    forKey: .newDisplayGeneration,
                    in: container,
                    debugDescription: "newDisplayGeneration must be positive"
                )
            }
            self = Self.commandResult(
                CommandResultPayload(
                    commandId: commandId,
                    status: try container.decode(CommandResultStatus.self, forKey: .status),
                    detail: try container.decodeIfPresent(String.self, forKey: .detail),
                    axSnapshot: try container.decodeIfPresent(String.self, forKey: .axSnapshot),
                    axControls: try container.decodeIfPresent(AXControlSnapshot.self, forKey: .axControls),
                    userPoint: try container.decodeIfPresent(NormalizedPoint.self, forKey: .userPoint),
                    newDisplayGeneration: newDisplayGeneration,
                    partialTypedText: try container.decodeIfPresent(String.self, forKey: .partialTypedText),
                    actionCompletedAtNtpMs: try container.decodeIfPresent(Int64.self, forKey: .actionCompletedAtNtpMs),
                    reticleJpegBase64: try container.decodeIfPresent(String.self, forKey: .reticleJpegBase64),
                    document: try container.decodeIfPresent(DocumentObservation.self, forKey: .document)
                )
            )

        case .confirmDecision:
            let confirmId = try container.decode(String.self, forKey: .confirmId)
            guard !confirmId.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .confirmId,
                    in: container,
                    debugDescription: "confirmId must be non-empty"
                )
            }
            self = .confirmDecision(
                confirmId: confirmId,
                approved: try container.decode(Bool.self, forKey: .approved)
            )
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)

        switch self {
        case let .sessionStart(sessionId, display, customInstructions, voiceName, singleWindow):
            try container.encode(MessageType.sessionStart, forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(display, forKey: .display)
            try container.encodeIfPresent(customInstructions, forKey: .customInstructions)
            try container.encodeIfPresent(voiceName, forKey: .voiceName)
            try container.encodeIfPresent(singleWindow, forKey: .singleWindow)

        case let .mediaAudio(pcm16Base64, sampleRate):
            try container.encode(MessageType.mediaAudio, forKey: .type)
            try container.encode(pcm16Base64, forKey: .pcm16Base64)
            try container.encode(sampleRate, forKey: .sampleRate)

        case .mediaAudioEnd:
            try container.encode(MessageType.mediaAudioEnd, forKey: .type)

        case let .mediaPlayed(playbackId):
            try container.encode(MessageType.mediaPlayed, forKey: .type)
            try container.encode(playbackId, forKey: .playbackId)

        case let .mediaFrame(frameId, captureNtpMs, displayGeneration, widthPx, heightPx, jpegBase64):
            try container.encode(MessageType.mediaFrame, forKey: .type)
            try container.encode(frameId, forKey: .frameId)
            try container.encode(captureNtpMs, forKey: .captureNtpMs)
            try container.encode(displayGeneration, forKey: .displayGeneration)
            try container.encode(widthPx, forKey: .widthPx)
            try container.encode(heightPx, forKey: .heightPx)
            try container.encode(jpegBase64, forKey: .jpegBase64)

        case let .mediaFramePayload(payload):
            try container.encode(MessageType.mediaFrame, forKey: .type)
            try container.encode(payload.frameId, forKey: .frameId)
            try container.encode(payload.captureNtpMs, forKey: .captureNtpMs)
            try container.encode(payload.displayGeneration, forKey: .displayGeneration)
            try container.encode(payload.widthPx, forKey: .widthPx)
            try container.encode(payload.heightPx, forKey: .heightPx)
            try container.encode(payload.jpegBase64, forKey: .jpegBase64)
            try container.encodeIfPresent(payload.displays, forKey: .displays)
            try container.encodeIfPresent(payload.activeDisplayId, forKey: .activeDisplayId)
            try container.encodeIfPresent(payload.mouseDisplayId, forKey: .mouseDisplayId)
            try container.encodeIfPresent(payload.isPeekingDisplay, forKey: .isPeekingDisplay)
            try container.encodeIfPresent(payload.changedRect, forKey: .changedRect)
            try container.encodeIfPresent(payload.busyAnimation, forKey: .busyAnimation)
            try container.encodeIfPresent(payload.frontmostBundleId, forKey: .frontmostBundleId)
            try container.encodeIfPresent(payload.activeBrowser, forKey: .activeBrowser)
            try container.encodeIfPresent(payload.supportsApplicationOpened, forKey: .supportsApplicationOpened)
            try container.encodeIfPresent(payload.sentAtNtpMs, forKey: .sentAtNtpMs)

        case let .taskControl(control):
            try container.encode(MessageType.taskControl, forKey: .type)
            try control.encode(to: encoder)

        case let .memoryControl(control):
            try container.encode(MessageType.memoryControl, forKey: .type)
            try control.encode(to: encoder)

        case let .inputText(text, inputId):
            try container.encodeIfPresent(inputId, forKey: .inputId)
            try container.encode(MessageType.inputText, forKey: .type)
            try container.encode(text, forKey: .text)

        case let .inputNack(revision, scope, observedAtNtpMs, latestValidFrameId):
            try container.encode(MessageType.inputNack, forKey: .type)
            try container.encode(revision, forKey: .revision)
            try container.encode(scope, forKey: .scope)
            try container.encode(observedAtNtpMs, forKey: .observedAtNtpMs)
            try container.encode(latestValidFrameId, forKey: .latestValidFrameId)

        case let .commandResult(commandId, status, detail, axSnapshot):
            try container.encode(MessageType.commandResult, forKey: .type)
            try container.encode(commandId, forKey: .commandId)
            try container.encode(status, forKey: .status)
            try container.encodeIfPresent(detail, forKey: .detail)
            try container.encodeIfPresent(axSnapshot, forKey: .axSnapshot)

        case let .commandResultPayload(payload):
            try container.encode(MessageType.commandResult, forKey: .type)
            try container.encode(payload.commandId, forKey: .commandId)
            try container.encode(payload.status, forKey: .status)
            try container.encodeIfPresent(payload.detail, forKey: .detail)
            try container.encodeIfPresent(payload.axSnapshot, forKey: .axSnapshot)
            try container.encodeIfPresent(payload.axControls, forKey: .axControls)
            try container.encodeIfPresent(payload.document, forKey: .document)
            try container.encodeIfPresent(payload.userPoint, forKey: .userPoint)
            try container.encodeIfPresent(payload.newDisplayGeneration, forKey: .newDisplayGeneration)
            try container.encodeIfPresent(payload.partialTypedText, forKey: .partialTypedText)
            try container.encodeIfPresent(payload.actionCompletedAtNtpMs, forKey: .actionCompletedAtNtpMs)
            try container.encodeIfPresent(payload.reticleJpegBase64, forKey: .reticleJpegBase64)

        case let .confirmDecision(confirmId, approved):
            try container.encode(MessageType.confirmDecision, forKey: .type)
            try container.encode(confirmId, forKey: .confirmId)
            try container.encode(approved, forKey: .approved)
        }
    }
}

// MARK: - Gateway -> Client Command Dispatch & Envelope

public struct CommandDispatchPayload: Codable, Sendable, Equatable {
    public let commandId: String
    public let basisFrameId: Int
    public let basisCaptureNtpMs: Int64
    public let displayGeneration: Int
    public let op: DispatchOperation
    public let intent: String?
    public let userConfirmed: Bool?
    public let requiredBundleId: String?
    public let targetMode: CommandTargetMode?
    public let documentCheck: DocumentCheck?
    public let action: DesktopAction

    public init(
        commandId: String,
        basisFrameId: Int,
        basisCaptureNtpMs: Int64,
        displayGeneration: Int,
        op: DispatchOperation,
        intent: String? = nil,
        userConfirmed: Bool? = nil,
        requiredBundleId: String? = nil,
        targetMode: CommandTargetMode? = nil,
        documentCheck: DocumentCheck? = nil,
        action: DesktopAction
    ) {
        self.commandId = commandId
        self.basisFrameId = basisFrameId
        self.basisCaptureNtpMs = basisCaptureNtpMs
        self.displayGeneration = displayGeneration
        self.op = op
        self.intent = intent
        self.userConfirmed = userConfirmed
        self.requiredBundleId = requiredBundleId
        self.targetMode = targetMode
        self.documentCheck = documentCheck
        self.action = action
    }

    private enum CodingKeys: String, CodingKey {
        case commandId
        case basisFrameId
        case basisCaptureNtpMs
        case displayGeneration
        case op
        case intent
        case userConfirmed
        case requiredBundleId
        case targetMode
        case documentCheck
        case action
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let commandId = try container.decode(String.self, forKey: .commandId)
        let basisFrameId = try container.decode(Int.self, forKey: .basisFrameId)
        let basisCaptureNtpMs = try container.decode(Int64.self, forKey: .basisCaptureNtpMs)
        let displayGeneration = try container.decode(Int.self, forKey: .displayGeneration)

        guard !commandId.isEmpty,
              basisFrameId >= 0,
              basisCaptureNtpMs >= 0,
              displayGeneration >= 0
        else {
            throw DecodingError.dataCorruptedError(
                forKey: .commandId,
                in: container,
                debugDescription: "command.dispatch header violates wire invariants"
            )
        }

        self.commandId = commandId
        self.basisFrameId = basisFrameId
        self.basisCaptureNtpMs = basisCaptureNtpMs
        self.displayGeneration = displayGeneration
        self.op = try container.decode(DispatchOperation.self, forKey: .op)
        self.intent = try container.decodeIfPresent(String.self, forKey: .intent)
        self.userConfirmed = try container.decodeIfPresent(Bool.self, forKey: .userConfirmed)
        self.requiredBundleId = try container.decodeIfPresent(String.self, forKey: .requiredBundleId)
        self.targetMode = try container.decodeIfPresent(CommandTargetMode.self, forKey: .targetMode)
        self.documentCheck = try container.decodeIfPresent(DocumentCheck.self, forKey: .documentCheck)
        self.action = try DesktopAction(from: container.superDecoder(forKey: .action), dispatch: op)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(commandId, forKey: .commandId)
        try container.encode(basisFrameId, forKey: .basisFrameId)
        try container.encode(basisCaptureNtpMs, forKey: .basisCaptureNtpMs)
        try container.encode(displayGeneration, forKey: .displayGeneration)
        try container.encode(op, forKey: .op)
        try container.encodeIfPresent(intent, forKey: .intent)
        try container.encodeIfPresent(userConfirmed, forKey: .userConfirmed)
        try container.encodeIfPresent(requiredBundleId, forKey: .requiredBundleId)
        try container.encodeIfPresent(targetMode, forKey: .targetMode)
        try container.encodeIfPresent(documentCheck, forKey: .documentCheck)
        try container.encode(action, forKey: .action)
    }
}

public enum ServerEnvelope: Codable, Sendable, Equatable {
    case sessionReady(sessionId: String, modelLive: String, modelCua: String, features: [String]? = nil)
    case voiceAudio(pcm24Base64: String, playbackId: String? = nil)
    case voiceTranscript(role: TranscriptRole, text: String, `final`: Bool)
    case voiceInterrupted
    case sessionStatus(interactionStatus: InteractionStatus, activeTask: String? = nil, receipt: TaskReceipt? = nil, task: TaskView? = nil, pendingTasks: [PendingTask]? = nil, inputId: UUID? = nil)
    case memoryResult(deleted: Int, notes: [String])
    case commandDispatch(CommandDispatchPayload)
    case applicationOpened(appName: String? = nil, urlScheme: String? = nil)
    case sessionError(code: String, message: String, inputId: UUID? = nil)

    private enum MessageType: String, Codable {
        case sessionReady = "session.ready"
        case voiceAudio = "voice.audio"
        case voiceTranscript = "voice.transcript"
        case voiceInterrupted = "voice.interrupted"
        case sessionStatus = "session.status"
        case memoryResult = "memory.result"
        case commandDispatch = "command.dispatch"
        case applicationOpened = "application.opened"
        case sessionError = "session.error"
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case sessionId
        case modelLive
        case modelCua
        case features
        case task
        case pendingTasks
        case deleted
        case notes
        case pcm24Base64
        case playbackId
        case role
        case text
        case `final`
        case interactionStatus
        case activeTask
        case receipt
        case appName
        case urlScheme
        case code
        case inputId
        case message
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let messageType = try container.decode(MessageType.self, forKey: .type)

        switch messageType {
        case .sessionReady:
            let sessionId = try container.decode(String.self, forKey: .sessionId)
            let modelLive = try container.decode(String.self, forKey: .modelLive)
            let modelCua = try container.decode(String.self, forKey: .modelCua)
            guard !sessionId.isEmpty, !modelLive.isEmpty, !modelCua.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .sessionId,
                    in: container,
                    debugDescription: "session.ready identifiers must be non-empty"
                )
            }
            self = .sessionReady(sessionId: sessionId, modelLive: modelLive, modelCua: modelCua,
                features: try container.decodeIfPresent([String].self, forKey: .features))

        case .voiceAudio:
            let pcm24Base64 = try container.decode(String.self, forKey: .pcm24Base64)
            guard !pcm24Base64.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .pcm24Base64,
                    in: container,
                    debugDescription: "voice.audio pcm24Base64 must be non-empty"
                )
            }
            self = .voiceAudio(
                pcm24Base64: pcm24Base64,
                playbackId: try container.decodeIfPresent(PlaybackID.self, forKey: .playbackId)?.value
            )

        case .voiceTranscript:
            self = .voiceTranscript(
                role: try container.decode(TranscriptRole.self, forKey: .role),
                text: try container.decode(String.self, forKey: .text),
                final: try container.decode(Bool.self, forKey: .final)
            )

        case .voiceInterrupted:
            self = .voiceInterrupted

        case .memoryResult:
            self = .memoryResult(deleted: try container.decode(Int.self, forKey: .deleted),
                                 notes: try container.decode([String].self, forKey: .notes))

        case .sessionStatus:
            self = .sessionStatus(
                interactionStatus: try container.decode(InteractionStatus.self, forKey: .interactionStatus),
                activeTask: try container.decodeIfPresent(String.self, forKey: .activeTask),
                receipt: try container.decodeIfPresent(TaskReceipt.self, forKey: .receipt),
                task: try container.decodeIfPresent(TaskView.self, forKey: .task),
                pendingTasks: try container.decodeIfPresent([PendingTask].self, forKey: .pendingTasks),
                inputId: try container.decodeIfPresent(UUID.self, forKey: .inputId)
            )

        case .commandDispatch:
            self = .commandDispatch(try CommandDispatchPayload(from: decoder))

        case .applicationOpened:
            let name = try container.decodeIfPresent(String.self, forKey: .appName)
            let scheme = try container.decodeIfPresent(String.self, forKey: .urlScheme)
            guard ((1...80).contains(name?.utf16.count ?? 0) && !container.contains(.urlScheme))
                || (!container.contains(.appName) && (scheme == "https" || scheme == "http")) else {
                throw DecodingError.dataCorruptedError(
                    forKey: .appName, in: container, debugDescription: "Expected an application name or HTTP(S) scheme"
                )
            }
            self = .applicationOpened(appName: name, urlScheme: scheme)

        case .sessionError:
            let code = try container.decode(String.self, forKey: .code)
            guard !code.isEmpty else {
                throw DecodingError.dataCorruptedError(
                    forKey: .code,
                    in: container,
                    debugDescription: "session.error code must be non-empty"
                )
            }
            self = .sessionError(
                code: code,
                message: try container.decode(String.self, forKey: .message),
                inputId: try container.decodeIfPresent(UUID.self, forKey: .inputId)
            )
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)

        switch self {
        case let .sessionReady(sessionId, modelLive, modelCua, features):
            try container.encode(MessageType.sessionReady, forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(modelLive, forKey: .modelLive)
            try container.encode(modelCua, forKey: .modelCua)
            try container.encodeIfPresent(features, forKey: .features)

        case let .voiceAudio(pcm24Base64, playbackId):
            try container.encode(MessageType.voiceAudio, forKey: .type)
            try container.encode(pcm24Base64, forKey: .pcm24Base64)
            try container.encodeIfPresent(playbackId, forKey: .playbackId)

        case let .voiceTranscript(role, text, isFinal):
            try container.encode(MessageType.voiceTranscript, forKey: .type)
            try container.encode(role, forKey: .role)
            try container.encode(text, forKey: .text)
            try container.encode(isFinal, forKey: .final)

        case .voiceInterrupted:
            try container.encode(MessageType.voiceInterrupted, forKey: .type)

        case let .memoryResult(deleted, notes):
            try container.encode(MessageType.memoryResult, forKey: .type)
            try container.encode(deleted, forKey: .deleted)
            try container.encode(notes, forKey: .notes)

        case let .sessionStatus(interactionStatus, activeTask, receipt, task, pendingTasks, inputId):
            try container.encode(MessageType.sessionStatus, forKey: .type)
            try container.encode(interactionStatus, forKey: .interactionStatus)
            try container.encodeIfPresent(activeTask, forKey: .activeTask)
            try container.encodeIfPresent(receipt, forKey: .receipt)
            try container.encodeIfPresent(task, forKey: .task)
            try container.encodeIfPresent(pendingTasks, forKey: .pendingTasks)
            try container.encodeIfPresent(inputId, forKey: .inputId)

        case let .commandDispatch(payload):
            try container.encode(MessageType.commandDispatch, forKey: .type)
            try payload.encode(to: encoder)

        case let .applicationOpened(name, scheme):
            try container.encode(MessageType.applicationOpened, forKey: .type)
            try container.encodeIfPresent(name, forKey: .appName)
            try container.encodeIfPresent(scheme, forKey: .urlScheme)

        case let .sessionError(code, message, inputId):
            try container.encodeIfPresent(inputId, forKey: .inputId)
            try container.encode(MessageType.sessionError, forKey: .type)
            try container.encode(code, forKey: .code)
            try container.encode(message, forKey: .message)
        }
    }
}
