import Foundation

public enum FenceDecision: String, Codable, Sendable, Equatable, Hashable {
    case allow
    case rejectStale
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

    public func recordUserInterruption(
        scope: InterruptionScope
    ) -> (revision: Int, minimumValidFrameId: Int) {
        interruptionRevision += 1
        minimumValidFrameId = max(minimumValidFrameId, latestCapturedFrameId + 1)
        if scope == .escape {
            lastEscapeMinimumFrameId = max(lastEscapeMinimumFrameId, minimumValidFrameId)
        }
        return (revision: interruptionRevision, minimumValidFrameId: minimumValidFrameId)
    }

    public func evaluate(
        dispatch: CommandDispatchPayload,
        currentDisplayGeneration: Int
    ) -> FenceDecision {
        switch dispatch.action {
        case .clearAnnotations, .inspect:
            return .allow

        case .ink, .shape, .platter, .label:
            guard self.currentDisplayGeneration > 0,
                  currentDisplayGeneration > 0,
                  dispatch.displayGeneration == currentDisplayGeneration,
                  dispatch.displayGeneration == self.currentDisplayGeneration,
                  dispatch.basisFrameId >= self.currentGenerationMinFrameId,
                  dispatch.basisFrameId >= lastEscapeMinimumFrameId
            else {
                return .rejectStale
            }
            return .allow

        case .move,
             .click,
             .doubleClick,
             .rightClick,
             .drag,
             .scroll,
             .type,
             .hotkey,
             .wait,
             .confirm:
            guard self.currentDisplayGeneration > 0,
                  currentDisplayGeneration > 0,
                  dispatch.displayGeneration == currentDisplayGeneration,
                  dispatch.displayGeneration == self.currentDisplayGeneration,
                  dispatch.basisFrameId >= self.currentGenerationMinFrameId,
                  dispatch.basisFrameId >= minimumValidFrameId
            else {
                return .rejectStale
            }
            return .allow
        }
    }
}
