import Foundation

public enum FenceDecision: String, Codable, Sendable, Equatable, Hashable {
    case allow
    case rejectStale
}

public enum ActionFenceCategory: Sendable {
    case exempt, annotation, mutating
}

public extension DesktopAction {
    var fenceCategory: ActionFenceCategory {
        switch self {
        case .clearAnnotations, .canvasList, .inspect, .wait, .release:
            return .exempt
        case .canvas, .ink, .shape, .platter, .label, .angle:
            return .annotation
        case .move, .click, .doubleClick, .rightClick, .drag, .scroll, .type, .hotkey, .authorizeOpen, .hold, .confirm:
            return .mutating
        }
    }
}

public actor ClientFrameFence {
    public private(set) var latestCapturedFrameId: Int = 0
    public private(set) var currentDisplayGeneration: Int = 0
    public private(set) var currentGenerationMinFrameId: Int = 1
    public private(set) var interruptionRevision: Int = 0
    public private(set) var minimumValidFrameId: Int = 1
    public private(set) var lastEscapeMinimumFrameId: Int = 0

    public init() {}

    public func reset() {
        latestCapturedFrameId = 0
        currentDisplayGeneration = 0
        currentGenerationMinFrameId = 1
        interruptionRevision = 0
        minimumValidFrameId = 1
        lastEscapeMinimumFrameId = 0
    }

    public func recordCapturedFrame(frameId: Int, displayGeneration: Int) {
        guard frameId >= 1,
              displayGeneration >= 1,
              frameId > latestCapturedFrameId,
              displayGeneration >= currentDisplayGeneration
        else {
            return
        }

        if currentDisplayGeneration == 0 || displayGeneration > currentDisplayGeneration {
            currentDisplayGeneration = displayGeneration
            currentGenerationMinFrameId = frameId
            minimumValidFrameId = max(minimumValidFrameId, frameId)
        }

        latestCapturedFrameId = frameId
    }

    package func requireFreshFrame() {
        minimumValidFrameId = max(minimumValidFrameId, latestCapturedFrameId + 1)
    }

    public func recordUserInterruption(
        scope: InterruptionScope
    ) -> (revision: Int, minimumValidFrameId: Int) {
        interruptionRevision += 1
        requireFreshFrame()
        if scope == .escape {
            lastEscapeMinimumFrameId = max(lastEscapeMinimumFrameId, minimumValidFrameId)
        }
        return (revision: interruptionRevision, minimumValidFrameId: minimumValidFrameId)
    }

    public func evaluate(
        dispatch: CommandDispatchPayload,
        currentDisplayGeneration: Int
    ) -> FenceDecision {
        let category = dispatch.action.fenceCategory
        if category == .exempt { return .allow }
        let minimum = category == .annotation ? lastEscapeMinimumFrameId : minimumValidFrameId
        guard self.currentDisplayGeneration > 0,
              dispatch.displayGeneration == currentDisplayGeneration,
              dispatch.displayGeneration == self.currentDisplayGeneration,
              dispatch.basisFrameId >= self.currentGenerationMinFrameId,
              dispatch.basisFrameId >= minimum
        else {
            return .rejectStale
        }
        return .allow
    }
}
