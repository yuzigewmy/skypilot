import AppKit
import ApplicationServices
import Combine
import CoreGraphics
import CoreMedia
import Foundation
import os
import SkyPilotCapture
import SkyPilotControl
import SkyPilotOverlay
import SkyPilotProtocol

// MARK: - Injectable Transport & Subsystem Protocols

public protocol SessionWebSocketTransport: AnyObject, Sendable {
    func connect(
        url: URL,
        onReceive: @escaping @Sendable (ServerEnvelope) -> Void,
        onDisconnect: @escaping @Sendable ((any Error)?) -> Void
    ) async throws
    func send(_ envelope: ClientEnvelope) async throws
    func disconnect() async
}

public protocol DesktopActionExecuting: AnyObject, Sendable {
    func execute(
        _ action: DesktopAction,
        in display: DisplayGeometry,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws
    @MainActor func prepareLiveTyping(at point: NormalizedPoint?, in display: DisplayGeometry) throws -> LiveTypingTarget?
    func executeLiveTyping(
        _ text: String, point: NormalizedPoint?, target: LiveTypingTarget?, in display: DisplayGeometry,
        didType: @escaping @Sendable (Character) -> Void,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws
    func emergencyReleaseAllHeldInputs()
    func preflightError(for action: DesktopAction) -> DesktopActionExecutorError?
    var hasHeldMouseButtons: Bool { get }
    var hasHeldInputs: Bool { get }
}

public extension DesktopActionExecuting {
    @MainActor func prepareLiveTyping(at point: NormalizedPoint?, in display: DisplayGeometry) throws -> LiveTypingTarget? { nil }
    func executeLiveTyping(
        _ text: String, point: NormalizedPoint?, target: LiveTypingTarget?, in display: DisplayGeometry,
        didType: @escaping @Sendable (Character) -> Void,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        try await execute(.type(text: text, point: point), in: display, cursorUpdater: cursorUpdater)
        text.forEach(didType)
    }
    func preflightError(for action: DesktopAction) -> DesktopActionExecutorError? { nil }
    var hasHeldMouseButtons: Bool { false }
    var hasHeldInputs: Bool { hasHeldMouseButtons }
}

extension DesktopActionExecutor: DesktopActionExecuting {}

public protocol ScreenCapturing: AnyObject, Sendable {
    func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int,
        fps: Double,
        jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws
    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async
    func updateModelCursorNormalizedPosition(_ point: NormalizedPoint?)
    func setAudioSampleBufferHandler(_ handler: (@Sendable (CMSampleBuffer) -> Void)?)
    func setSystemAudioEnabled(_ enabled: Bool) async
    func setSharingHandler(_ handler: @escaping @Sendable (Bool, Bool) -> Void)
    func switchActiveDisplay(displayID: UInt32, isPeeking: Bool) async -> CapturedScreenFrame?
    func invalidatePendingFrames() -> Int
    func captureNow() async -> CapturedScreenFrame?
    func captureReticle(at point: NormalizedPoint, in display: DisplayGeometry, generation: Int) async -> Data?
    func stop() async
}

public extension ScreenCapturing {
    func invalidatePendingFrames() -> Int { 0 }
    func captureReticle(at point: NormalizedPoint, in display: DisplayGeometry, generation: Int) async -> Data? { nil }
    func updateModelCursorNormalizedPosition(_ point: NormalizedPoint?) {}
    func setAudioSampleBufferHandler(_ handler: (@Sendable (CMSampleBuffer) -> Void)?) {}
    func setSystemAudioEnabled(_ enabled: Bool) async {}
    func setSharingHandler(_ handler: @escaping @Sendable (Bool, Bool) -> Void) {}
    func switchActiveDisplay(displayID: UInt32, isPeeking: Bool) async -> CapturedScreenFrame? {
        await captureNow()
    }
}

extension ScreenStreamCapturer: ScreenCapturing {}

public protocol SafetyEvaluating: Sendable {
    @MainActor func evaluate(action: DesktopAction, in display: DisplayGeometry) -> SafetyDecision
}

public struct LiveSafetyEvaluator: SafetyEvaluating {
    public init() {}

    @MainActor
    public func evaluate(action: DesktopAction, in display: DisplayGeometry) -> SafetyDecision {
        SafetyGuard.evaluateLive(action: action, in: display)
    }
}

public struct ClosureSafetyEvaluator: SafetyEvaluating {
    private let closure: @Sendable (DesktopAction, DisplayGeometry) -> SafetyDecision

    public init(_ closure: @escaping @Sendable (DesktopAction, DisplayGeometry) -> SafetyDecision) {
        self.closure = closure
    }

    public func evaluate(action: DesktopAction, in display: DisplayGeometry) -> SafetyDecision {
        closure(action, display)
    }
}

// MARK: - Production URLSession WebSocket Transport

public enum WebSocketTransportError: Error, Sendable {
    case notConnected
    case encodingFailed
}

private final class CompanionGatewayDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// Production WebSocket transport backed by `URLSessionWebSocketTask` (`maximumMessageSize = 8 MiB`).
public final class URLSessionWebSocketTransport: SessionWebSocketTransport, @unchecked Sendable {
    public static let maxMessageSizeBytes: Int = 8 * 1024 * 1024

    private let lock = NSLock()
    private var session: URLSession?
    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveLoopTask: Task<Void, Never>?
    private var isClosingIntentionally = false
    private let companionToken: String?

    public init(companionToken: String? = nil) {
        self.companionToken = companionToken
    }

    deinit {
        receiveLoopTask?.cancel()
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        session?.invalidateAndCancel()
    }

    public func connect(
        url: URL,
        onReceive: @escaping @Sendable (ServerEnvelope) -> Void,
        onDisconnect: @escaping @Sendable ((any Error)?) -> Void
    ) async throws {
        await disconnect()

        var request = URLRequest(url: url)
        let config = companionToken == nil ? URLSessionConfiguration.default : .ephemeral
        if let companionToken {
            config.connectionProxyDictionary = [:]
            request.setValue("Bearer \(companionToken)", forHTTPHeaderField: "Authorization")
        }
        config.timeoutIntervalForRequest = 30
        let urlSession = URLSession(
            configuration: config, delegate: companionToken == nil ? nil : CompanionGatewayDelegate(), delegateQueue: nil
        )
        let task = urlSession.webSocketTask(with: request)
        task.maximumMessageSize = Self.maxMessageSizeBytes

        lock.withLock {
            self.session = urlSession
            self.webSocketTask = task
            self.isClosingIntentionally = false
        }

        task.resume()

        let loopTask = Task.detached(priority: .userInitiated) { [weak self] in
            let decoder = JSONDecoder()
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    let payloadData: Data?
                    switch message {
                    case let .string(text):
                        payloadData = text.data(using: .utf8)
                    case let .data(binary):
                        payloadData = binary
                    @unknown default:
                        payloadData = nil
                    }

                    if let payloadData,
                       let envelope = try? decoder.decode(ServerEnvelope.self, from: payloadData) {
                        onReceive(envelope)
                    }
                } catch {
                    guard let self else { return }
                    let (intentional, activeSession): (Bool, URLSession?) = {
                        self.lock.lock()
                        defer { self.lock.unlock() }
                        let wasIntentional = self.isClosingIntentionally
                        let currentSession: URLSession?
                        if self.webSocketTask === task {
                            currentSession = self.session
                            self.webSocketTask = nil
                            self.receiveLoopTask = nil
                            self.session = nil
                        } else {
                            currentSession = nil
                        }
                        return (wasIntentional, currentSession)
                    }()
                    activeSession?.invalidateAndCancel()
                    if !intentional {
                        onDisconnect(error)
                    }
                    return
                }
            }
        }

        lock.withLock {
            self.receiveLoopTask = loopTask
        }
    }

    public func send(_ envelope: ClientEnvelope) async throws {
        let task: URLSessionWebSocketTask? = {
            lock.lock()
            defer { lock.unlock() }
            return webSocketTask
        }()
        guard let task else {
            throw WebSocketTransportError.notConnected
        }

        let encoder = JSONEncoder()
        let data = try encoder.encode(envelope)
        guard let jsonText = String(data: data, encoding: .utf8) else {
            throw WebSocketTransportError.encodingFailed
        }
        try await task.send(.string(jsonText))
    }

    public func disconnect() async {
        let (task, loop, urlSession): (URLSessionWebSocketTask?, Task<Void, Never>?, URLSession?) = {
            lock.lock()
            defer { lock.unlock() }
            isClosingIntentionally = true
            let t = webSocketTask
            let l = receiveLoopTask
            let s = session
            webSocketTask = nil
            receiveLoopTask = nil
            session = nil
            return (t, l, s)
        }()

        loop?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        urlSession?.invalidateAndCancel()
    }
}

// MARK: - Session Coordinator

/// Only the current operation and one unambiguous local target can produce a card.
private struct ReceiptTarget: Sendable {
    typealias Operation = (id: String, point: CGPoint?, query: String?, elementID: Int?, windowID: CGWindowID?)
    enum Evidence: Sendable {
        case searchField(Int)
        case renameItem(Int, String)
        case selection(String, named: Bool)
        case document(String)
        case confirmed(id: String, summary: String, label: String)
    }
    let anchor: CGRect
    let evidence: Evidence

    var commandID: String? {
        switch evidence {
        case .searchField, .renameItem: return nil
        case let .confirmed(id, _, _), let .selection(id, _), let .document(id): return id
        }
    }

    func label(for summary: String) -> String? {
        switch evidence {
        case let .confirmed(_, expected, label) where expected == summary: return label
        case .selection(_, true) where summary == "已点击": return "已选中"
        case .selection where summary.wholeMatch(of: /已选中 [0-9]+\/[0-9]+ 项/) != nil: return summary
        case .document where summary.wholeMatch(of: /已将 [0-9]+ 项写入新文档，未保存/) != nil: return "已写入新文档\n未保存"
        default: return nil
        }
    }

    static func isSensitive(_ text: String) -> Bool {
        AXWindowInspector.sensitiveReference(text) || text.range(of: #"删除|(?<!不要)(?<!别)(?<!不用)(?:发送|提交)|\b(?:send|submit|delete)\b"#,
                   options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func requestedValue(_ text: String, in goal: String, rename: Bool = false) -> Bool {
        guard !text.isEmpty, !isSensitive(goal), !AXWindowInspector.sensitiveReference(text) else { return false }
        let verb = rename ? #"(?:改名|重命名)(?:为|成)?|rename (?:.+? to )?"# : #"输入(?!框)|键入|填入|填写|填|type +|enter +"#
        let value = NSRegularExpression.escapedPattern(for: text)
        let end = #"(?:[”」"]|[，,。！？;；.!?]?\s*(?:$|(?:先)?(?:别|不要)(?:按)?(?:回车|提交|发送)|(?:do not|don't|without)\b))"#
        return goal.range(of: "(?:" + verb + #")[ “「"]*"# + value + end,
                          options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func isRename(_ goal: String) -> Bool {
        goal.contains("改名") || goal.contains("重命名") || goal.localizedCaseInsensitiveContains("rename")
    }

    static func match(
        _ node: RawAXNode, at frame: CGRect, elementID: Int, goal: String, commandID: String,
        action: Operation?, localOnly: Bool
    ) -> Self? {
        guard node.isEnabled else { return nil }
        let title = node.title ?? ""
        let evidence: Evidence
        let name = title + " " + (node.identifier ?? "")
        switch node.role {
        case "AXSearchField", "AXTextField", "AXComboBox":
            guard !isSensitive(name), action?.elementID == nil || action?.elementID == elementID else { return nil }
            if node.role == "AXTextField", isRename(goal), node.isFocused, let action,
               name.firstMatch(of: /(?i)文件名|名称|改名|命名|\b(?:file ?name|rename|name)\b/) != nil,
               let text = action.query, node.value == text,
               action.point.map(frame.contains) ?? true {
                return Self(anchor: frame, evidence: .confirmed(id: action.id, summary: "已填写，尚未提交", label: "已填入新名称\n未提交"))
            }
            guard goal.range(of: #"输入|键入|填|type |enter "#, options: [.regularExpression, .caseInsensitive]) != nil,
                  node.role == "AXSearchField" || name.localizedCaseInsensitiveContains("search") || name.contains("搜索") else { return nil }
            if node.isFocused, action?.point.map(frame.contains) ?? true,
               let value = node.value, requestedValue(value, in: goal) {
                if let action, action.query == value {
                    evidence = .confirmed(id: action.id, summary: "已填写，尚未提交", label: "已填入\n未提交")
                } else if action == nil && localOnly {
                    evidence = .confirmed(id: commandID, summary: "已有内容，尚未提交", label: "已有内容\n未提交")
                } else { return nil }
            } else if action == nil && !localOnly {
                evidence = .searchField(elementID)
            } else { return nil }
        case "AXRow", "AXCell":
            guard node.isSelected, !isSensitive(name) else { return nil }
            if isRename(goal) {
                guard !title.isEmpty else { return nil }
                if let action {
                    guard action.elementID == elementID, action.query == title else { return nil }
                    evidence = .confirmed(id: action.id, summary: "已输入，已按回车", label: "已改名")
                } else {
                    evidence = .renameItem(elementID, title)
                }
                break
            }
            fallthrough
        case "AXRadioButton", "AXSwitch", "AXCheckBox":
            guard let action, action.query == nil, let point = action.point, frame.contains(point),
                  !title.isEmpty, !isSensitive(name) else { return nil }
            func requested(_ verbs: String) -> Bool {
                let name = NSRegularExpression.escapedPattern(for: title)
                let pattern = #"(?:^|[，,])\s*(?:请)?(?:帮我)?(?:please )?(?:"# + verbs + #")\s*"# + name + #"(?:开关| switch)?\s*[。.!！]?$"#
                return goal.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
            }
            let selected = node.role == "AXRow" || node.role == "AXCell" ? node.isSelected : node.value == "1"
            if node.role != "AXSwitch", selected {
                let named = requested("勾选|点选|选中|选择|select|check")
                if named || goal.firstMatch(of: /(?i)勾选|点选|选中|选择|\b(?:select|check)\b/) != nil {
                    return Self(anchor: frame, evidence: .selection(action.id, named: named))
                }
            }
            guard node.role == "AXSwitch" || node.role == "AXCheckBox" else { return nil }
            let on = requested("开启|打开|启用|turn on|enable")
            let off = requested("关闭|停用|禁用|turn off|disable")
            guard on != off, node.value == (on ? "1" : "0") else { return nil }
            evidence = .confirmed(id: action.id, summary: "已点击", label: on ? "已开启" : "已关闭")
        case "AXHeading":
            guard action?.query == nil, goal.firstMatch(of: /(?i)(?:^|[^a-z])(?:PR|pull request)(?:$|[^a-z])/) != nil,
                  let number = (node.title ?? node.value)?.firstMatch(of: /#([0-9]+)\b/)?.1 else { return nil }
            evidence = .confirmed(id: commandID, summary: "已打开 PR #\(number)", label: "已打开 #\(number)")
        default: return nil
        }
        return Self(anchor: frame, evidence: evidence)
    }
}

/// Orchestrates the closed-loop SkyPilot runtime across:
/// - Gateway WebSocket (`/v1/session`)
/// - Self-excluding `ScreenStreamCapturer` (`LauncherPanel`, `AgentCursorPanel`, `DesktopAnnotationOverlay`)
/// - Full-duplex `VoiceAudioEngine` (16kHz PCM16 mic + `SpeechEnvelopeFFT` -> `BlossomOrbView` + 24kHz barge-in flush)
/// - `< 15ms` `PhysicalInputMonitor` emergency release + `ClientFrameFence` `input.nack` causal gating
/// - `SafetyGuard` live context protection + `AgentCursorPanel` `ConfirmPill` + `DesktopActionExecutor`
@MainActor
public final class SessionCoordinator: ObservableObject {
    public static let defaultGatewayURL = URL(string: "ws://127.0.0.1:8787/v1/session")!
    public static let sendSystemAudioDefaultsKey = "skypilot.sendSystemAudio"
    public static let showInScreenRecordingsDefaultsKey = "skypilot.showInScreenRecordings"
    private static let singleAppDefaultsKey = "skypilot.singleAppMode"
    private static let reselectMessage = "采集已停止，请右键胶囊重新指定窗口"
    public static let systemAudioVolumeDefaultsKey = "skypilot.systemAudioVolume"
    public static let stripBackgroundGuidanceMessage =
        "Move to a thumbnail and click to peek at that display, or move inside the large view."
    private static let defaultLocalConfirmTimeoutMs: Int = 10_000
    private static let serverConfirmFallbackBufferMs: Int = 1_500

    private struct TypedPrompt: Sendable {
        let text: String
        let revision: Int
        let previousRun: Int?
        let id = UUID()
    }

    private enum CoordinatorEvent: Sendable {
        case capturedFrame(CapturedScreenFrame)
        case sharing(screen: Bool, systemAudio: Bool)
        case humanInterruption(InterruptionScope, observedAtNtpMs: Int64)
        case textPrompt(TypedPrompt)
        case serverEnvelope(ServerEnvelope)
        case audioPlayed(String)
        case transportDisconnected(String?)
    }

    private struct ExcludedWindowSyncState: Equatable {
        var windowIDs: Set<CGWindowID> = []
        var visibleWindowIDs: Set<CGWindowID> = []
    }

    var localGateway: LocalGateway?
    private var pendingGatewaySession: Task<Void, Error>?
    let isCompanion: Bool
    @Published public private(set) var gatewayURL: URL
    @Published public private(set) var isConnected: Bool = false
    @Published public private(set) var isMicrophoneActive: Bool = false
    @Published public var isSystemAudioEnabled: Bool {
        didSet {
            guard isSystemAudioEnabled != oldValue else { return }
            handleSystemAudioEnabledChanged()
        }
    }
    @Published public var systemAudioVolume: Float {
        didSet {
            let clamped = ScreenAudioMixer.clampVolume(systemAudioVolume, fallback: oldValue)
            if systemAudioVolume != clamped {
                systemAudioVolume = clamped
                return
            }
            guard systemAudioVolume != oldValue else { return }
            handleSystemAudioVolumeChanged()
        }
    }
    @Published public private(set) var interactionStatus: InteractionStatus = .idle
    @Published public private(set) var activeTaskDescription: String?
    @Published public private(set) var taskView: TaskView?
    @Published public private(set) var pendingTasks: [PendingTask] = []
    private var sessionFeatures: [String] = []
    private var retiredRunId: Int?
    @Published public private(set) var latestTranscript: String = ""
    @Published public private(set) var statusMessage: String = "Disconnected"
    @Published public private(set) var lastSessionErrorMessage: String?
    @Published public private(set) var isScreenRecordingPermissionRequired: Bool = false
    /// Temporary toggle allowing external screen recorders (QuickTime / macOS Screenshot / OBS)
    /// to capture SkyPilot's floating orb, launcher, AI cursor, and overlays while still self-excluding by
    /// `CGWindowID` from SkyPilot's own AI model screen stream.
    /// macOS WindowServer enforces a one-way `.readOnly -> .none` ratchet per CGSWindow, so enabling triggers
    /// a seamless 200ms companion relaunch with windows born `.readOnly`; disabling downgrades in-place immediately.
    @Published public var isVisibleInScreenRecordings: Bool = false {
        didSet {
            guard isVisibleInScreenRecordings != oldValue else { return }
            handleScreenRecordingVisibilityChanged()
        }
    }
    var onRelaunchForWindowSharingRequired: (@MainActor () -> Void)?
    @Published public private(set) var currentDisplayGeometry: DisplayGeometry
    @Published public private(set) var currentDisplayGeneration: Int = 0
    @Published public private(set) var currentMultiDisplayLayout: MultiDisplayLayout?

    public var hasActiveSession: Bool {
        isSessionActive || pendingGatewaySession != nil
    }

    public var customInstructions: String?
    public var voiceName: String?

    public let launcherPanel: LauncherPanel
    let permissionGuide: PermissionGuideController
    let composerFlight: ComposerFlightController
    public let cursorPanel: AgentCursorPanel
    public let annotationOverlay: DesktopAnnotationOverlay
    public let canvasWindows: DesktopCanvasWindows
    public let frameFence: ClientFrameFence
    public let screenAudioMixer: ScreenAudioMixer

    private let transportFactory: @Sendable () -> any SessionWebSocketTransport
    private let voiceEngine: any VoiceAudioControlling
    private let actionExecutor: any DesktopActionExecuting
    private let screenCapturer: any ScreenCapturing
    private let userDefaults: UserDefaults
    private let inputMonitor: PhysicalInputMonitor
    private var focusObservers: [(NotificationCenter, NSObjectProtocol)] = []
    private let safetyEvaluator: any SafetyEvaluating
    var frontmostBundleId: @MainActor () -> String? = {
        AXWindowInspector.refreshFrontmostAppSnapshotOnMain()?.bundleIdentifier
    }
    private(set) var captureScope = CaptureScope.desktop
    private var scopeRevision = 0
    private var captureRevision = 0
    private var closingSession: Task<Void, Never>?
    private var scopeChange: Task<Void, Never>?
    private var restartAfterScopeChange = false
    private var targetExitObserver: NSObjectProtocol?
    private typealias RoutineTarget = (bundle: String, pid: pid_t?, navigation: Bool)
    private var activeRoutinePID: pid_t?
    private let desktopGeometry: DisplayGeometry
    var currentSingleApp: @MainActor () -> SingleAppTarget? = SingleAppTarget.current
    var targetGeometry: @MainActor (SingleAppTarget) -> DisplayGeometry? = { $0.currentGeometry() }
    var foregroundPID: @MainActor () -> pid_t? = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
    var focusedFieldID: @MainActor (pid_t) -> Int? = { pid in
        WindowTargetResolver.currentField(pid: pid).map { Int(bitPattern: CFHash($0)) }
    }
    var isTopmost: (pid_t, CGPoint, CGWindowID?) -> Bool = WindowTargetResolver.isTopmost
    var userPointer: @MainActor () -> CGPoint? = { nil }
    var referenceWindow: @MainActor () -> (pid: pid_t, id: CGWindowID, bounds: CGRect)? = { nil }
    private struct UserReference {
        let id = UUID()
        let window: (pid: pid_t, id: CGWindowID, bounds: CGRect)
        let point: CGPoint?
        let fromSpeech: Bool
    }
    private var editorReference: UserReference?
    private var userReference: UserReference?
    private var transcribingUser = false
    typealias DocumentWrite = (ref: String, offset: Int?, text: String)
    var documentInspector: @Sendable (pid_t, CGWindowID?, DocumentWrite?, DisplayGeometry) -> DocumentInspection? = {
        DocumentInspection.capture(pid: $0, windowID: $1, write: $2,
                                   privateTitles: SafetyGuard.privateBrowsingTitleMarkers, activeDisplay: $3)
    }
    private var documentWrite: (commandID: String, frameID: Int, write: DocumentWrite)?
    var scopedInspector: @Sendable (String?, String?, DisplayGeometry, SingleAppTarget) -> AXWindowInspector.Inspection = {
        AXWindowInspector.inspectFrontmostApplicationWithBaseline(
            previousSnapshot: $0, previousLineageID: $1, activeDisplay: $2, target: $3
        )
    }
    private var recentApplications: [String] = []
    private var authorizedOpens: [(commandId: String, name: String, deadline: ContinuousClock.Instant)] = []
    var raiseOpenedApplication: @MainActor (String?, String?) -> Bool = WindowTargetResolver.raiseOpenedApplication
    var axInspectorWithBaseline:
        @Sendable (String?, String?, DisplayGeometry, MultiDisplayLayout?) -> AXWindowInspector.Inspection
    private let installHardwareEventTap: Bool
    var startInputTap: (@escaping @Sendable (InterruptionScope) -> Void) -> Bool
    private let localConfirmTimeoutMs: Int

    private var activeTransport: (any SessionWebSocketTransport)?
    private var isSessionActive: Bool = false
    private var eventLoopTask: Task<Void, Never>?
    private var permissionRecoveryTask: Task<Void, Never>?
    private var systemAudioChange: Task<Void, Never>?
    private var systemAudioDrainTask: Task<Void, Never>?
    private var lastSystemAudioDrainInstant: ContinuousClock.Instant?
    private var systemAudioEnvelopeFFT = SpeechEnvelopeFFT()
    private var microphoneCaptureGeneration: UInt64 = 0
    private var pendingMicrophoneStart: (request: UInt64, revision: Int)?
    private let startupStop = OSAllocatedUnfairLock(initialState: 0)
    private var startupRevision: Int { startupStop.withLock { $0 } }
    private var eventContinuation: AsyncStream<CoordinatorEvent>.Continuation?

    private var startingText: [TypedPrompt] = []
    private var pendingText: (prompt: TypedPrompt, writing: Bool)?
    private var outboundQueue: [(ClientEnvelope, DisplayGeometry?, TypedPrompt?)] = []
    private var outboundDrainTask: Task<Void, Never>?

    private var lastRecordedFrameId: Int = 0
    private var keyboardFocus: (since: Int, target: FrameFocus?) = (0, nil)
    private var invalidatedFrameId: Int = 0
    private var freshFrameRequested = false
    private var freshFrameTask: Task<Void, Never>?
    private var lastExcludedSyncState = ExcludedWindowSyncState()
    private var lastAXTreeBaseline: String?
    private var lastAXLineageID: String?
    private var receiptAction: ReceiptTarget.Operation?
    private var receiptTarget: ReceiptTarget?
    private var awaitingTaskReceipt = false
    private var receiptWindow: (owner: String, lineage: String, displayID: UInt32, window: (pid_t, CGWindowID, CGRect)?)?
    private var receiptInspectionID: String?
    private var lastModelCursorCGPoint: CGPoint?
    private var cursorCommandID: String?
    private var pendingThumbnailPeek: (displayID: UInt32, frame: CapturedScreenFrame?)?
    private var lastEscapeInterruptionUptime: TimeInterval = -.infinity
    private let lastInterruptionScopeLock = OSAllocatedUnfairLock<InterruptionScope?>(initialState: nil)
    private var inFlightCommandTasks: [String: Task<Void, Never>] = [:]
    private var cancelledByServerCommandIDs: Set<String> = []

    private final class ActiveStream {
        let begin: CommandDispatchPayload
        let revision: Int
        let layout: MultiDisplayLayout?
        let updates = AsyncStream<CommandDispatchPayload>.makeStream()
        let sent = OSAllocatedUnfairLock(initialState: "")
        var task: Task<Void, Never>?
        var interruption: (CommandResultStatus, String)?

        init(_ begin: CommandDispatchPayload, revision: Int, layout: MultiDisplayLayout?) {
            self.begin = begin
            self.revision = revision
            self.layout = layout
        }
    }

    private var activeStream: ActiveStream?
    private var completedStreamIDs: Set<String> = []

    public init(
        gatewayURL: URL? = nil,
        companion: (endpoint: URL, token: String)? = nil,
        initialDisplayGeometry: DisplayGeometry? = nil,
        launcherPanel: LauncherPanel? = nil,
        cursorPanel: AgentCursorPanel? = nil,
        annotationOverlay: DesktopAnnotationOverlay? = nil,
        frameFence: ClientFrameFence = ClientFrameFence(),
        transportFactory: (@Sendable () -> any SessionWebSocketTransport)? = nil,
        voiceEngine: any VoiceAudioControlling = VoiceAudioEngine(),
        actionExecutor: (any DesktopActionExecuting)? = nil,
        screenCapturer: any ScreenCapturing = ScreenStreamCapturer(),
        screenAudioMixer: ScreenAudioMixer? = nil,
        userDefaults: UserDefaults = .standard,
        inputMonitor: PhysicalInputMonitor = PhysicalInputMonitor(),
        safetyEvaluator: any SafetyEvaluating = LiveSafetyEvaluator(),
        axInspector: (@Sendable (String?) -> String)? = nil,
        axInspectorWithBaseline: (@Sendable (String?) -> (wireOutput: String, newTreeBaseline: String))? = nil,
        installHardwareEventTap: Bool = true,
        localConfirmTimeoutMs: Int = 10_000
    ) {
        let resolvedURL = companion?.endpoint ?? gatewayURL ?? Self.resolveConfiguredGatewayURL()
        let resolvedGeometry = initialDisplayGeometry ?? Self.resolveMainDisplayGeometry()

        let initialSystemAudioEnabled: Bool
        if let storedEnabled = userDefaults.object(forKey: Self.sendSystemAudioDefaultsKey) as? NSNumber {
            initialSystemAudioEnabled = storedEnabled.boolValue
        } else {
            initialSystemAudioEnabled = false
        }

        let initialSystemAudioVolume: Float
        if let storedVolume = userDefaults.object(forKey: Self.systemAudioVolumeDefaultsKey) as? NSNumber {
            initialSystemAudioVolume = ScreenAudioMixer.clampVolume(storedVolume.floatValue)
        } else {
            initialSystemAudioVolume = ScreenAudioMixer.defaultSystemAudioVolume
        }

        let resolvedMixer = screenAudioMixer ?? ScreenAudioMixer(
            isEnabled: initialSystemAudioEnabled,
            systemAudioVolume: initialSystemAudioVolume
        )
        resolvedMixer.isEnabled = initialSystemAudioEnabled
        resolvedMixer.systemAudioVolume = initialSystemAudioVolume

        let initialVisibleInRecordings = userDefaults.bool(forKey: Self.showInScreenRecordingsDefaultsKey)

        self.isCompanion = companion != nil
        self.gatewayURL = resolvedURL
        self.isSystemAudioEnabled = initialSystemAudioEnabled
        self.systemAudioVolume = initialSystemAudioVolume
        self.isVisibleInScreenRecordings = initialVisibleInRecordings
        self.desktopGeometry = resolvedGeometry
        self.currentDisplayGeometry = resolvedGeometry
        self.launcherPanel = launcherPanel ?? LauncherPanel(allowScreenRecording: initialVisibleInRecordings)
        self.permissionGuide = PermissionGuideController(userDefaults: userDefaults)
        self.composerFlight = ComposerFlightController(
            launcher: self.launcherPanel,
            allowScreenRecording: initialVisibleInRecordings
        )
        self.cursorPanel = cursorPanel ?? AgentCursorPanel(allowScreenRecording: initialVisibleInRecordings)
        self.annotationOverlay = annotationOverlay ?? DesktopAnnotationOverlay(allowScreenRecording: initialVisibleInRecordings)
        self.canvasWindows = DesktopCanvasWindows(desktop: self.annotationOverlay)
        self.frameFence = frameFence
        self.screenAudioMixer = resolvedMixer
        self.transportFactory = transportFactory ?? { URLSessionWebSocketTransport(companionToken: companion?.token) }
        self.voiceEngine = voiceEngine
        self.userDefaults = userDefaults
        self.inputMonitor = inputMonitor
        self.startInputTap = inputMonitor.start(onHumanInterruption:)
        self.actionExecutor = actionExecutor ?? DesktopActionExecutor(
            inputMonitor: inputMonitor,
            speedMultiplier: 2.6,
            clickPreflight: AXWindowInspector.preflightClick,
            backgroundAX: .system
        )
        self.screenCapturer = screenCapturer
        self.safetyEvaluator = safetyEvaluator
        if let axInspectorWithBaseline {
            self.axInspectorWithBaseline = { previousSnapshot, _, _, _ in
                let result = axInspectorWithBaseline(previousSnapshot)
                return (result.wireOutput, result.newTreeBaseline, nil, nil, nil)
            }
        } else if let axInspector {
            self.axInspectorWithBaseline = { previousSnapshot, _, _, _ in
                let output = axInspector(previousSnapshot)
                let baseline = output.hasPrefix("TREE:\n") ? output : (previousSnapshot ?? "")
                return (output, baseline, nil, nil, nil)
            }
        } else {
            self.axInspectorWithBaseline = { previousSnapshot, previousLineageID, targetDisplay, multiDisplayLayout in
                AXWindowInspector.inspectFrontmostApplicationWithBaseline(
                    previousSnapshot: previousSnapshot,
                    previousLineageID: previousLineageID,
                    activeDisplay: targetDisplay,
                    multiDisplayLayout: multiDisplayLayout
                )
            }
        }
        self.installHardwareEventTap = installHardwareEventTap
        if installHardwareEventTap {
            userPointer = { CGEvent(source: nil)?.location }
            referenceWindow = AXWindowInspector.referenceWindow
        }
        self.localConfirmTimeoutMs = max(500, localConfirmTimeoutMs)

        let voiceRef = self.voiceEngine
        self.screenCapturer.setAudioSampleBufferHandler { sampleBuffer in
            if voiceRef.isEchoSuppressionActive {
                resolvedMixer.flush()
                return
            }
            _ = resolvedMixer.ingestSystemAudioSampleBuffer(sampleBuffer)
        }

        wireLauncherCallbacks()
        if userDefaults.bool(forKey: Self.singleAppDefaultsKey) {
            changeScope(to: .awaitingSelection)
        }
    }

    // MARK: - Single-application privacy

    func setSingleAppMode(_ enabled: Bool) {
        if !enabled {
            changeScope(to: .desktop)
        } else if screenCapturer is any SingleAppCapturing, let target = currentSingleApp(), targetGeometry(target) != nil {
            changeScope(to: .singleApp(target))
        } else {
            changeScope(to: .awaitingSelection)
        }
    }

    private func bindCaptureScope() {
        captureRevision += 1
        let revision = captureRevision
        (screenCapturer as? any SingleAppCapturing)?.setCaptureScope(captureScope) { [weak self] in
            Task { @MainActor in
                guard let self, self.captureRevision == revision, self.captureScope.target != nil else { return }
                self.changeScope(to: .awaitingSelection)
            }
        }
    }

    private func changeScope(to scope: CaptureScope) {
        startingText.removeAll()
        if let pendingText {
            if pendingText.writing { self.pendingText = nil }
            else { Task { reportDeliveryFailure(pendingText.prompt, unsent: true) } }
        }
        restartAfterScopeChange = scope != .awaitingSelection && (hasActiveSession || restartAfterScopeChange)
        scopeRevision += 1
        clearUserReference()
        let revision = scopeRevision
        captureScope = scope
        isSessionActive = false
        let previous = scopeChange
        previous?.cancel()
        pendingGatewaySession?.cancel()
        eventLoopTask?.cancel()
        outboundDrainTask?.cancel()
        outboundQueue.removeAll()
        cancelAllInFlightCommandTasks()
        activeStream = nil
        bindCaptureScope()
        userDefaults.set(scope != .desktop, forKey: Self.singleAppDefaultsKey)
        launcherPanel.updateSingleAppMode(scope != .desktop)
        screenAudioMixer.isEnabled = scope == .desktop && isSystemAudioEnabled
        currentMultiDisplayLayout = nil
        currentDisplayGeneration = 0
        currentDisplayGeometry = desktopGeometry
        pendingThumbnailPeek = nil
        lastAXTreeBaseline = nil
        lastAXLineageID = nil
        recentApplications.removeAll()
        latestTranscript = ""
        launcherPanel.clearTranscript()
        lastRecordedFrameId = 0
        observeTargetExit()
        if scope == .awaitingSelection { promptForSelection() }

        // Revoke delivery synchronously, then finish tearing down the old socket before opening a new one.
        scopeChange = Task {
            await previous?.value
            guard revision == scopeRevision else { return }
            await closeSession()
            await frameFence.reset()
            guard revision == scopeRevision else { return }
            if scope == .awaitingSelection {
                promptForSelection()
            } else if restartAfterScopeChange {
                try? await connectSession()
            } else {
                lastSessionErrorMessage = nil
                statusMessage = scope == .desktop ? "Disconnected" : "已限定当前应用"
                launcherPanel.updateStatusText(statusMessage)
            }
            if revision == scopeRevision {
                restartAfterScopeChange = false
                scopeChange = nil
            }
        }
    }

    private func observeTargetExit() {
        let center = NSWorkspace.shared.notificationCenter
        if let targetExitObserver {
            center.removeObserver(targetExitObserver)
            self.targetExitObserver = nil
        }
        guard let target = captureScope.target else { return }
        targetExitObserver = center.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            guard app?.processIdentifier == target.pid else { return }
            MainActor.assumeIsolated {
                guard let self, self.captureScope.target == target else { return }
                self.changeScope(to: .awaitingSelection)
            }
        }
    }

    private func promptForSelection() {
        statusMessage = Self.reselectMessage
        lastSessionErrorMessage = statusMessage
        launcherPanel.updateStatusText(statusMessage, notice: .warning)
    }

    private func validScope(for geometry: DisplayGeometry? = nil) -> Bool {
        guard let target = captureScope.target else { return captureScope == .desktop }
        guard let crop = targetGeometry(target) else {
            changeScope(to: .awaitingSelection)
            return false
        }
        return geometry == nil || crop == geometry
    }

    // MARK: - Session Lifecycle

    func configureGatewayURL(_ url: URL) {
        if !isCompanion { gatewayURL = url }
    }

    public func startSession() async throws {
        if let scopeChange {
            let revision = scopeRevision
            await scopeChange.value
            guard revision == scopeRevision else { throw CancellationError() }
            if isSessionActive { return }
        }
        try await connectSession()
    }

    private func connectSession() async throws {
        guard validScope() else {
            promptForSelection()
            throw ScreenStreamCaptureError.singleAppUnavailable
        }
        let revision = scopeRevision
        let endpoint = gatewayURL
        // Both local and companion transports become active before session.start is sent.
        if let pendingGatewaySession, !pendingGatewaySession.isCancelled {
            return try await pendingGatewaySession.value
        }
        await closeSession()
        guard revision == scopeRevision else { throw CancellationError() }
        statusMessage = "Connecting…"
        launcherPanel.updateStatusText(statusMessage, notice: .connecting)
        let pending = Task {
            if let localGateway, localGateway.manages(endpoint) {
                try await localGateway.ensureReady(for: endpoint)
            }
            try await openSession(revision: revision)
        }
        pendingGatewaySession = pending
        defer { if pendingGatewaySession == pending { pendingGatewaySession = nil } }
        do {
            try await withTaskCancellationHandler {
                try await pending.value
            } onCancel: {
                pending.cancel()
            }
        } catch {
            if pendingGatewaySession == pending, revision == scopeRevision {
                statusMessage = pending.isCancelled ? "Disconnected" : "Connection failed: \(error.localizedDescription)"
                launcherPanel.updateStatusText(statusMessage, notice: pending.isCancelled ? .none : .warning)
            }
            throw error
        }
    }

    private func openSession(revision: Int) async throws {
        await frameFence.reset()
        try Task.checkCancellation()
        guard revision == scopeRevision else { throw CancellationError() }
        if let target = captureScope.target {
            guard let crop = targetGeometry(target) else {
                changeScope(to: .awaitingSelection)
                throw ScreenStreamCaptureError.singleAppUnavailable
            }
            currentDisplayGeometry = crop
            bindCaptureScope()
        }
        currentDisplayGeneration = 0
        currentMultiDisplayLayout = nil
        recentApplications.removeAll()
        lastModelCursorCGPoint = nil
        pendingThumbnailPeek = nil
        isConnected = false
        lastSessionErrorMessage = nil
        annotationOverlay.clearAllAnnotationsAcrossDisplays()
        annotationOverlay.attachToDisplay(currentDisplayGeometry)
        lastRecordedFrameId = 0
        invalidatedFrameId = 0
        completedStreamIDs.removeAll()
        lastAXTreeBaseline = nil
        lastAXLineageID = nil
        lastEscapeInterruptionUptime = -.infinity
        lastInterruptionScopeLock.withLock { $0 = nil }
        cancelledByServerCommandIDs.removeAll()
        inputMonitor.setConfirmationGate(isActive: false, pillScreenFrame: nil)

        let (stream, continuation) = AsyncStream<CoordinatorEvent>.makeStream()
        self.eventContinuation = continuation
        screenCapturer.setSharingHandler { screen, systemAudio in
            continuation.yield(.sharing(screen: screen, systemAudio: systemAudio))
        }
        self.isSessionActive = true

        self.eventLoopTask = Task { @MainActor [weak self] in
            for await event in stream {
                guard let self, self.isSessionActive, self.scopeRevision == revision else { break }
                await self.processEvent(event)
            }
        }

        // Wire <15ms physical human input interruption before connecting / executing actions.
        let executor = self.actionExecutor
        let voice = self.voiceEngine
        let scopeLock = self.lastInterruptionScopeLock
        let startupStop = self.startupStop
        let interruptionCallback: @Sendable (InterruptionScope) -> Void = { scope in
            if scope == .escape { startupStop.withLock { $0 += 1 } }
            scopeLock.withLock { $0 = scope }
            // 1. Immediate hardware release (< 2ms) before hopping actors.
            executor.emergencyReleaseAllHeldInputs()
            if scope == .escape {
                voice.flushPlaybackImmediately()
            }
            let observedMs = Self.currentNtpMilliseconds()
            continuation.yield(.humanInterruption(scope, observedAtNtpMs: observedMs))
        }

        if installHardwareEventTap {
            if !startInputTap(interruptionCallback) {
                inputMonitor.setInterruptionHandler(interruptionCallback)
                permissionGuide.onAccessibilityGranted = { [weak self] in
                    guard let self, self.isSessionActive else { return }
                    if self.startInputTap(interruptionCallback) {
                        self.permissionGuide.onAccessibilityGranted = nil
                    }
                    // Starting a tap clears its previous focus snapshot and confirmation gate.
                    self.syncConfirmationGateWithCursorPanel()
                }
            }
        } else {
            inputMonitor.setInterruptionHandler(interruptionCallback)
        }

        observeFocusRouting()
        let transport = transportFactory()
        self.activeTransport = transport
        do {
            try await transport.connect(
                url: gatewayURL,
                onReceive: { envelope in
                    continuation.yield(.serverEnvelope(envelope))
                },
                onDisconnect: { error in
                    continuation.yield(.transportDisconnected(error?.localizedDescription))
                }
            )

            guard revision == scopeRevision, isSessionActive else { throw CancellationError() }
            let sessionId = "sess_\(UUID().uuidString.lowercased())"
            try await transport.send(
                .sessionStart(
                    sessionId: sessionId,
                    display: currentDisplayGeometry,
                    customInstructions: customInstructions,
                    voiceName: voiceName,
                    singleWindow: captureScope.target != nil
                )
            )
            guard revision == scopeRevision else { throw CancellationError() }
            if self.lastSessionErrorMessage == nil && !self.isConnected {
                self.statusMessage = "Connecting…"
                self.launcherPanel.updateStatusText(
                    LauncherPresentation.label("网关已连接，等待实时模型", "Gateway connected · Waiting for Live"), notice: .connectingLive
                )
            }
        } catch {
            if revision == scopeRevision { await closeSession(cancelPending: false) }
            throw error
        }

        guard isSessionActive, lastSessionErrorMessage == nil else {
            return
        }

        let initialSyncState = currentExcludedSyncState()
        self.lastExcludedSyncState = initialSyncState

        await syncSystemAudioCapture().value
        guard !Task.isCancelled, revision == scopeRevision, isSessionActive else { throw CancellationError() }
        do {
            try await screenCapturer.start(
                excludedWindowIDs: initialSyncState.windowIDs,
                maxWidthPx: 1152,
                fps: 3.0,
                jpegQuality: 0.68,
                onFrame: { frame in
                    continuation.yield(.capturedFrame(frame))
                }
            )
            guard revision == scopeRevision else { throw CancellationError() }
            self.isScreenRecordingPermissionRequired = false
            if !isSessionActive || (!isConnected && lastSessionErrorMessage != nil) {
                await screenCapturer.stop()
            }
        } catch {
            guard revision == scopeRevision else { throw CancellationError() }
            if captureScope.target != nil {
                changeScope(to: .awaitingSelection)
                throw ScreenStreamCaptureError.singleAppUnavailable
            }
            self.isScreenRecordingPermissionRequired = true
            // Keep WebSocket session alive (voice & text prompts remain operational even before TCC Screen Recording is granted).
            if isSessionActive && lastSessionErrorMessage == nil {
                self.statusMessage = "Screen Recording permission required"
                self.launcherPanel.updateStatusText(statusMessage, notice: .warning)
                if installHardwareEventTap {
                    permissionGuide.request()
                    startLivePermissionRecoveryLoop(continuation: continuation)
                }
            }
        }
    }

    private func startLivePermissionRecoveryLoop(continuation: AsyncStream<CoordinatorEvent>.Continuation) {
        permissionRecoveryTask?.cancel()
        permissionRecoveryTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(1_500), clock: .continuous)
                guard let self, self.isSessionActive, self.captureScope == .desktop, !Task.isCancelled else { return }

                if let retry = self.permissionGuide.onAccessibilityGranted, AXIsProcessTrusted() {
                    retry()
                }

                guard CGPreflightScreenCaptureAccess() else { continue }
                let syncState = self.currentExcludedSyncState()
                self.lastExcludedSyncState = syncState
                do {
                    await self.syncSystemAudioCapture().value
                    guard !Task.isCancelled, self.captureScope == .desktop else { return }
                    try await self.screenCapturer.start(
                        excludedWindowIDs: syncState.windowIDs,
                        maxWidthPx: 1152,
                        fps: 3.0,
                        jpegQuality: 0.68,
                        onFrame: { frame in
                            continuation.yield(.capturedFrame(frame))
                        }
                    )
                    self.isScreenRecordingPermissionRequired = false
                    if self.isSessionActive && self.lastSessionErrorMessage == nil {
                        self.statusMessage = self.isMicrophoneActive ? "Listening…" : "Ready · ⌥Space to toggle"
                        self.launcherPanel.updateStatusText(self.statusMessage)
                    }
                    return
                } catch {
                    continue
                }
            }
        }
    }

    public func stopSession() async {
        startingText.removeAll()
        pendingText = nil
        startupStop.withLock { $0 += 1 }
        restartAfterScopeChange = false
        // An in-flight reconnect owns a socket already. Close it without waiting for audio setup.
        if pendingGatewaySession == nil { await scopeChange?.value }
        await closeSession()
    }

    private func closeSession(cancelPending: Bool = true) async {
        if cancelPending, let pendingGatewaySession {
            pendingGatewaySession.cancel()
            self.pendingGatewaySession = nil
            statusMessage = "Disconnected"
            launcherPanel.updateStatusText(statusMessage)
        }
        let hadActiveResources = isSessionActive || activeTransport != nil || isMicrophoneActive
        isSessionActive = false
        guard hadActiveResources else {
            await closingSession?.value
            return
        }

        await teardownActiveSessionResources(
            finalStatusMessage: "Disconnected",
            cancelEventLoop: true
        )
        lastSessionErrorMessage = nil
    }

    private func teardownActiveSessionResources(
        finalStatusMessage: String,
        cancelEventLoop: Bool
    ) async {
        let disconnectedText = cancelEventLoop ? nil : pendingText
        isSessionActive = false
        launcherPanel.updateSharing(screen: false, systemAudio: false)
        canvasWindows.closeAll()
        clearUserReference()
        cancelAllInFlightCommandTasks()
        actionExecutor.emergencyReleaseAllHeldInputs()
        annotationOverlay.cancelPendingAnnotations()
        cursorPanel.resolveActiveConfirmation(approved: false)
        inputMonitor.setConfirmationGate(isActive: false, pillScreenFrame: nil)

        stopMicrophoneCapture(sendAudioEnd: false)
        stopSystemOnlyAudioDrainLoop()
        lastSystemAudioDrainInstant = nil
        screenAudioMixer.flush()
        voiceEngine.flushPlaybackImmediately()
        permissionGuide.onAccessibilityGranted = nil
        inputMonitor.stop()
        for (center, token) in focusObservers {
            center.removeObserver(token)
        }
        focusObservers.removeAll()

        permissionRecoveryTask?.cancel()
        permissionRecoveryTask = nil

        eventContinuation?.finish()
        eventContinuation = nil
        freshFrameTask?.cancel()
        freshFrameTask = nil
        freshFrameRequested = false
        if cancelEventLoop {
            eventLoopTask?.cancel()
            eventLoopTask = nil
        }

        outboundDrainTask?.cancel()
        outboundDrainTask = nil
        outboundQueue.removeAll()
        cancelledByServerCommandIDs.removeAll()

        let transport = activeTransport
        activeTransport = nil
        let closing = Task {
            await screenCapturer.stop()
            await transport?.disconnect()
        }
        closingSession = closing
        await closing.value
        closingSession = nil

        isConnected = false
        isScreenRecordingPermissionRequired = false
        interactionStatus = .idle
        documentWrite = nil
        activeTaskDescription = nil
        taskView = nil
        pendingTasks = []
        launcherPanel.updatePendingTasks([])
        launcherPanel.onMemoryControl = nil
        launcherPanel.endModelSession()
        sessionFeatures = []
        retiredRunId = nil
        awaitingTaskReceipt = false
        lastExcludedSyncState = ExcludedWindowSyncState()
        launcherPanel.clearTaskReceipt()
        launcherPanel.updateActivityStatus(status: .idle, activeTask: nil)
        statusMessage = finalStatusMessage
        if let disconnectedText, disconnectedText.prompt.revision == startupRevision {
            reportDeliveryFailure(disconnectedText.prompt, unsent: !disconnectedText.writing,
                                  stage: LauncherPresentation.label("连接中断", "Disconnected"))
        } else if cancelEventLoop || !launcherPanel.notice.isDeliveryFailure {
            launcherPanel.updateStatusText(finalStatusMessage, notice: cancelEventLoop ? .none : .warning)
        }
    }

    public func shutdown() async {
        await stopSession()
        if let targetExitObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(targetExitObserver)
            self.targetExitObserver = nil
        }
        voiceEngine.shutdown()
        permissionGuide.shutdown()
        composerFlight.finish()
        launcherPanel.close()
        cursorPanel.close()
        annotationOverlay.close()
    }

    // MARK: - User Controls (Launcher, Prompt, Microphone, Emergency Stop)

    private func clearUserReference(endSpeech: Bool = true) {
        editorReference = nil
        userReference = nil
        if endSpeech { transcribingUser = false }
    }

    private func sampleUserReference(fromSpeech: Bool = false) -> UserReference? {
        guard let window = referenceWindow() else { return nil }
        if let target = captureScope.target, target.pid != window.pid || target.windowID != window.id { return nil }
        let point = userPointer().flatMap { point in
            window.bounds.contains(point) && !launcherAndConfirmationRects.contains(where: { $0.contains(point) }) &&
                isTopmost(window.pid, point, window.id) ? point : nil
        }
        return UserReference(window: window, point: point, fromSpeech: fromSpeech)
    }

    private func currentReference(_ sample: UserReference, in display: DisplayGeometry, selection: Bool) -> Bool {
        guard userReference?.id == sample.id, let window = referenceWindow(), window == sample.window else { return false }
        if selection { return true }
        guard let point = sample.point,
              CGRect(x: display.originX, y: display.originY, width: display.widthPoints, height: display.heightPoints).contains(point)
        else { return false }
        return isTopmost(window.pid, point, window.id)
    }

    public func toggleLauncher() {
        composerFlight.toggle()
        refreshExcludedWindowsIfNeeded()
    }

    public func showLauncher() {
        composerFlight.setVisible(true)
        refreshExcludedWindowsIfNeeded()
    }

    private func reportInputFailure(_ notice: LauncherPresentation.Notice, message: String) {
        guard launcherPanel.notice != .warning else { return }
        statusMessage = message
        launcherPanel.updateStatusText(message, notice: notice)
    }

    private func reportDeliveryFailure(_ prompt: TypedPrompt, unsent: Bool, stage: String? = nil) {
        guard prompt.id == pendingText?.prompt.id, prompt.revision == startupRevision else { return }
        pendingText = nil
        if unsent { launcherPanel.restoreUnsentPrompt(prompt.text) }
        guard let stage else { return }
        let action = unsent ? LauncherPresentation.label("编辑后重试", "Edit before retrying")
            : LauncherPresentation.label("请先检查结果，避免重复操作", "Check what happened before trying again")
        launcherPanel.updateStatusText(stage + " · " + action, notice: unsent ? .unsent : .sendFailure)
    }

    private func clearInputFailure(_ source: LauncherPresentation.Notice? = nil) {
        let notice = launcherPanel.notice
        guard notice == .microphoneFailure || notice.isDeliveryFailure,
              source == nil || source == notice else { return }
        statusMessage = isConnected ? "Connected · Ready" : "Connecting…"
        launcherPanel.updateStatusText(statusMessage, notice: isConnected ? .none : .connecting)
    }

    public func sendTaskControl(_ control: TaskControl) {
        guard isConnected else { return }
        if let taskId = control.taskId, control.runId == nil {
            guard sessionFeatures.contains("task-list"), pendingTasks.contains(where: { $0.taskId == taskId }) else { return }
            if control.action == .resume { actionExecutor.emergencyReleaseAllHeldInputs() }
            sendOutboundAsync(.taskControl(control))
        } else if sessionFeatures.contains("task-control"), control.runId != nil {
            if control.action == .pause, control.runId == taskView?.runId {
                actionExecutor.emergencyReleaseAllHeldInputs()
            }
            sendOutboundAsync(.taskControl(control))
        } else if control.action == .resume {
            sendOutboundAsync(.inputText(text: "继续"))
        }
    }

    public func submitTextPrompt(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard text.utf16.count <= LauncherPresentation.inputLimit else {
            launcherPanel.showInputLimit()
            return
        }
        permissionGuide.dismissPractice()
        clearReceiptTarget()
        userReference = editorReference
        editorReference = nil
        transcribingUser = false

        let submission = startupRevision
        let prompt = TypedPrompt(text: trimmed, revision: submission, previousRun: isSessionActive ? taskView?.runId : nil)
        pendingText = (prompt, false)
        if startingText.first?.revision == submission {
            startingText.append(prompt)
            return
        }
        if isSessionActive && pendingGatewaySession == nil {
            clearInputFailure()
            clearTransientLiveUpstreamErrorIfNeeded()
            enqueuePrompt(prompt)
            return
        }

        guard captureScope != .awaitingSelection else {
            reportDeliveryFailure(prompt, unsent: true)
            return promptForSelection()
        }
        let revision = scopeRevision
        // Await startup once so multiple submissions retain the order in which they were entered.
        startingText = [prompt]
        Task { @MainActor [weak self] in
            guard let self, submission == self.startupRevision, revision == self.scopeRevision else { return }
            defer { if self.startingText.first?.id == prompt.id { self.startingText.removeAll() } }
            do {
                if !self.isSessionActive || self.pendingGatewaySession != nil {
                    try await self.startSession()
                }
                guard submission == self.startupRevision, revision == self.scopeRevision else { return }
                if self.isSessionActive, self.lastSessionErrorMessage == nil {
                    for queued in self.startingText { self.enqueuePrompt(queued) }
                } else if let last = self.startingText.last {
                    self.reportDeliveryFailure(last, unsent: true)
                }
            } catch {
                guard submission == self.startupRevision, revision == self.scopeRevision,
                      let last = self.startingText.last else { return }
                if error is CancellationError { return self.reportDeliveryFailure(last, unsent: true) }
                self.statusMessage = self.lastSessionErrorMessage ?? "Connection failed: \(error.localizedDescription)"
                self.reportDeliveryFailure(last, unsent: true, stage: LauncherPresentation.label("连接失败", "Connection failed"))
            }
        }
    }

    private func enqueuePrompt(_ prompt: TypedPrompt) {
        launcherPanel.recordUserPrompt(prompt.text)
        eventContinuation?.yield(.textPrompt(prompt))
    }

    public func toggleMicrophone() {
        let submission = startupRevision
        if pendingMicrophoneStart?.revision == submission {
            pendingMicrophoneStart = nil
            launcherPanel.updateMicrophoneState(isActive: false)
            return
        }
        if isMicrophoneActive {
            stopMicrophoneCapture(sendAudioEnd: true)
            return
        }

        if isSessionActive && pendingGatewaySession == nil {
            do {
                try startMicrophoneCapture()
            } catch {
                reportInputFailure(.microphoneFailure, message: "Microphone unavailable: \(error.localizedDescription)")
            }
            return
        }

        guard captureScope != .awaitingSelection else { return promptForSelection() }
        let revision = scopeRevision
        microphoneCaptureGeneration &+= 1
        let request = microphoneCaptureGeneration
        pendingMicrophoneStart = (request, submission)
        launcherPanel.updateMicrophoneState(isActive: false, isConnecting: true)
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.pendingMicrophoneStart?.request == request {
                    self.pendingMicrophoneStart = nil
                    if !self.isMicrophoneActive { self.launcherPanel.updateMicrophoneState(isActive: false) }
                }
            }
            guard self.scopeRevision == revision, submission == self.startupRevision else { return }
            do {
                if !self.isSessionActive || self.pendingGatewaySession != nil {
                    try await self.startSession()
                }
                guard self.pendingMicrophoneStart?.request == request, submission == self.startupRevision, revision == self.scopeRevision,
                      self.isSessionActive, self.lastSessionErrorMessage == nil else { return }
                try self.startMicrophoneCapture()
            } catch {
                guard self.pendingMicrophoneStart?.request == request, submission == self.startupRevision, revision == self.scopeRevision,
                      !(error is CancellationError) else { return }
                self.reportInputFailure(.microphoneFailure, message: "Microphone unavailable: \(error.localizedDescription)")
            }
        }
    }

    public func startMicrophoneCapture() throws {
        guard validScope() else { throw ScreenStreamCaptureError.singleAppUnavailable }
        guard !isMicrophoneActive else { return }
        microphoneCaptureGeneration &+= 1
        let expectedGeneration = microphoneCaptureGeneration
        isMicrophoneActive = true
        updateSystemOnlyAudioDrainLoopState()
        screenAudioMixer.flush()

        do {
            try voiceEngine.startCapture { [weak self] pcm16Data, level in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.isMicrophoneActive,
                          self.microphoneCaptureGeneration == expectedGeneration
                    else {
                        return
                    }
                    if self.voiceEngine.isEchoSuppressionActive {
                        self.screenAudioMixer.flush()
                        if !self.voiceEngine.isHardwareEchoCancellationActive {
                            self.launcherPanel.updateMicrophoneLevel(0.0)
                            return
                        }
                        self.launcherPanel.updateMicrophoneLevel(level)
                        if self.isSessionActive, !pcm16Data.isEmpty {
                            self.sendOutboundAsync(
                                .mediaAudio(
                                    pcm16Base64: pcm16Data.base64EncodedString(),
                                    sampleRate: 16_000
                                )
                            )
                        }
                        return
                    }

                    let mixedPCM = pcm16Data.isEmpty
                        ? Data()
                        : self.screenAudioMixer.mixMicrophonePCM16(pcm16Data)
                    self.launcherPanel.updateMicrophoneLevel(level)
                    if self.isSessionActive, !mixedPCM.isEmpty {
                        self.sendOutboundAsync(
                            .mediaAudio(
                                pcm16Base64: mixedPCM.base64EncodedString(),
                                sampleRate: 16_000
                            )
                        )
                    }
                }
            }
        } catch {
            if microphoneCaptureGeneration == expectedGeneration {
                microphoneCaptureGeneration &+= 1
                isMicrophoneActive = false
                updateSystemOnlyAudioDrainLoopState()
            }
            throw error
        }

        clearInputFailure(.microphoneFailure)
        launcherPanel.updateMicrophoneState(isActive: true)
    }

    public func stopMicrophoneCapture(sendAudioEnd: Bool = true) {
        pendingMicrophoneStart = nil
        let wasActive = isMicrophoneActive
        microphoneCaptureGeneration &+= 1
        voiceEngine.stopCapture()
        isMicrophoneActive = false
        launcherPanel.updateMicrophoneState(isActive: false)
        if wasActive && sendAudioEnd && isSessionActive {
            sendOutboundAsync(.mediaAudioEnd)
        }
        updateSystemOnlyAudioDrainLoopState()
    }

    public func setSystemAudioEnabled(_ enabled: Bool) {
        isSystemAudioEnabled = enabled
    }

    public func toggleSystemAudio() {
        isSystemAudioEnabled.toggle()
    }

    public func toggleScreenRecordingVisibility() {
        isVisibleInScreenRecordings.toggle()
    }

    private func handleScreenRecordingVisibilityChanged() {
        launcherPanel.updateScreenRecordingVisibilityState(isVisibleInScreenRecordings)
        if isVisibleInScreenRecordings {
            userDefaults.set(true, forKey: Self.showInScreenRecordingsDefaultsKey)
            if launcherPanel.sharingType == .none {
                onRelaunchForWindowSharingRequired?()
            }
        } else {
            userDefaults.removeObject(forKey: Self.showInScreenRecordingsDefaultsKey)
            launcherPanel.sharingType = .none
            composerFlight.overlay.sharingType = .none
            cursorPanel.sharingType = .none
            annotationOverlay.sharingType = .none
            canvasWindows.setSharingType(.none)
        }
    }

    public func setSystemAudioVolume(_ volume: Float) {
        systemAudioVolume = ScreenAudioMixer.clampVolume(volume, fallback: systemAudioVolume)
    }

    private func handleSystemAudioEnabledChanged() {
        userDefaults.set(isSystemAudioEnabled, forKey: Self.sendSystemAudioDefaultsKey)
        screenAudioMixer.isEnabled = isSystemAudioEnabled && captureScope == .desktop
        if !screenAudioMixer.isEnabled {
            screenAudioMixer.flush()
            systemAudioEnvelopeFFT.reset()
            if !isMicrophoneActive {
                launcherPanel.orbView.speechLevel = 0.0
            }
        }
        syncSystemAudioCapture()
        updateSystemOnlyAudioDrainLoopState()
    }

    @discardableResult
    private func syncSystemAudioCapture() -> Task<Void, Never> {
        let enabled = captureScope == .desktop && isSystemAudioEnabled
        let revision = scopeRevision
        let previous = systemAudioChange
        let change = Task {
            await previous?.value
            guard revision == scopeRevision, enabled == screenAudioMixer.isEnabled else { return }
            await screenCapturer.setSystemAudioEnabled(enabled)
        }
        systemAudioChange = change
        return change
    }

    private func handleSystemAudioVolumeChanged() {
        userDefaults.set(systemAudioVolume, forKey: Self.systemAudioVolumeDefaultsKey)
        screenAudioMixer.systemAudioVolume = systemAudioVolume
    }

    private func stopSystemOnlyAudioDrainLoop() {
        systemAudioDrainTask?.cancel()
        systemAudioDrainTask = nil
        systemAudioEnvelopeFFT.reset()
    }

    private func updateSystemOnlyAudioDrainLoopState() {
        let shouldRunDrainLoop = isSessionActive
            && isConnected
            && !isMicrophoneActive
            && isSystemAudioEnabled && captureScope == .desktop

        if !shouldRunDrainLoop {
            stopSystemOnlyAudioDrainLoop()
            return
        }

        guard systemAudioDrainTask == nil else {
            return
        }

        systemAudioEnvelopeFFT.reset()
        systemAudioDrainTask = Task { @MainActor [weak self] in
            let clock = ContinuousClock()
            var nextDeadline = clock.now
            if let self, let lastDrain = self.lastSystemAudioDrainInstant {
                let minNext = lastDrain + .milliseconds(100)
                if minNext > nextDeadline {
                    nextDeadline = minNext
                }
            }
            if nextDeadline > clock.now {
                try? await clock.sleep(until: nextDeadline)
            }

            while !Task.isCancelled {
                guard let self,
                      self.isSessionActive,
                      self.isConnected,
                      !self.isMicrophoneActive,
                      self.isSystemAudioEnabled
                else {
                    break
                }
                self.lastSystemAudioDrainInstant = clock.now
                self.drainSystemOnlyAudioTick()

                nextDeadline += .milliseconds(100)
                let now = clock.now
                if nextDeadline < now {
                    nextDeadline = now + .milliseconds(100)
                }
                try? await clock.sleep(until: nextDeadline)
            }
        }
    }

    private func drainSystemOnlyAudioTick(
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) {
        guard isSessionActive, isConnected, !isMicrophoneActive, isSystemAudioEnabled else {
            return
        }
        if voiceEngine.isEchoSuppressionActive {
            screenAudioMixer.flush()
            systemAudioEnvelopeFFT.reset()
            launcherPanel.orbView.speechLevel = 0.0
            return
        }

        var drainedAudibleAny = false
        var audibleChunksThisTick = 0
        var silentChunksThisTick = 0
        let maxSilentChunksPerTick = max(4, ScreenAudioMixer.maxQueuedSamples / ScreenAudioMixer.chunkSamples)

        while audibleChunksThisTick < 2 && silentChunksThisTick < maxSilentChunksPerTick {
            switch screenAudioMixer.drainSystemOnlyChunk(nowUptime: nowUptime) {
            case .insufficientSamples:
                if !drainedAudibleAny {
                    let decayed = systemAudioEnvelopeFFT.processPCM16([Int16]())
                    launcherPanel.orbView.speechLevel = decayed
                }
                return

            case .silentConsumed:
                silentChunksThisTick += 1

            case let .audible(pcmChunk):
                audibleChunksThisTick += 1
                drainedAudibleAny = true
                let level = systemAudioEnvelopeFFT.processPCM16(pcmChunk)
                launcherPanel.orbView.speechLevel = level
                sendOutboundAsync(
                    .mediaAudio(
                        pcm16Base64: pcmChunk.base64EncodedString(),
                        sampleRate: 16_000
                    )
                )
            }
        }

        if !drainedAudibleAny {
            let decayed = systemAudioEnvelopeFFT.processPCM16([Int16]())
            launcherPanel.orbView.speechLevel = decayed
        }
    }

    private func cancelPendingAnnotations() {
        annotationOverlay.cancelPendingAnnotations()
        for canvas in canvasWindows.canvases.values { canvas.cancelPendingAnnotations() }
    }

    private func retireStoppedRun() {
        if let taskView { retiredRunId = taskView.runId }
        taskView = nil
        activeTaskDescription = nil
        interactionStatus = .idle
    }

    public func emergencyStop() {
        startingText.removeAll()
        pendingText = nil
        startupStop.withLock { $0 += 1 }
        if pendingMicrophoneStart != nil {
            pendingMicrophoneStart = nil
            launcherPanel.updateMicrophoneState(isActive: false)
        }
        awaitingTaskReceipt = false
        retireStoppedRun()
        launcherPanel.clearTaskReceipt()
        lastInterruptionScopeLock.withLock { $0 = .escape }
        actionExecutor.emergencyReleaseAllHeldInputs()
        voiceEngine.flushPlaybackImmediately()
        cancelAllInFlightCommandTasks()
        cursorPanel.resolveActiveConfirmation(approved: false)
        syncConfirmationGateWithCursorPanel()
        annotationOverlay.apply(.clearAnnotations(targetId: nil), in: currentDisplayGeometry)
        canvasWindows.closeAll()

        if isSessionActive {
            eventContinuation?.yield(
                .humanInterruption(.escape, observedAtNtpMs: Self.currentNtpMilliseconds())
            )
        }
        if captureScope == .awaitingSelection { promptForSelection() } else { launcherPanel.showStopped() }
    }

    // MARK: - Self-Excluding Window ID Management

    public func currentExcludedWindowIDs() -> Set<CGWindowID> {
        currentExcludedSyncState().windowIDs
    }

    private func currentExcludedSyncState() -> ExcludedWindowSyncState {
        var ids = Set<CGWindowID>()
        var visibleIDs = Set<CGWindowID>()

        for panel in [launcherPanel, cursorPanel, annotationOverlay, permissionGuide.accessory,
                      permissionGuide.arrow, permissionGuide.practice, composerFlight.overlay] as [NSPanel] {
            if panel.windowNumber > 0 {
                let wid = CGWindowID(panel.windowNumber)
                ids.insert(wid)
                if panel.isVisible {
                    visibleIDs.insert(wid)
                }
            }
        }
        ids.formUnion(canvasWindows.excludedWindowIDs)
        visibleIDs.formUnion(canvasWindows.canvases.values.filter(\.isVisible).compactMap(\.excludedWindowID))
        return ExcludedWindowSyncState(windowIDs: ids, visibleWindowIDs: visibleIDs)
    }

    public func refreshExcludedWindowsIfNeeded() {
        let currentState = currentExcludedSyncState()
        guard currentState != lastExcludedSyncState else {
            return
        }
        lastExcludedSyncState = currentState
        guard isSessionActive else {
            return
        }
        let capturer = self.screenCapturer
        let windowIDs = currentState.windowIDs
        Task {
            await capturer.updateExcludedWindows(windowIDs)
        }
    }

    private func recordForeground(_ bundleId: String?) {
        guard captureScope == .desktop, let bundleId, bundleId != Bundle.main.bundleIdentifier, bundleId != recentApplications.first else { return }
        recentApplications = [bundleId] + recentApplications.prefix(1)
    }

    private func observeFocusRouting() {
        let center = NotificationCenter.default
        for name in [NSWindow.didMoveNotification, NSWindow.didResizeNotification,
                     NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification] {
            let token = center.addObserver(forName: name, object: launcherPanel, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if name == NSWindow.didMoveNotification, self.receiptWindow == nil {
                        self.annotationOverlay.dismissTaskReceipt()
                    }
                    self.refreshFocusRouting()
                }
            }
            focusObservers.append((center, token))
        }
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification] {
            let token = workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                MainActor.assumeIsolated {
                    let snapshot = AXWindowInspector.refreshFrontmostAppSnapshotOnMain(activatedApplication: app)
                    self?.applicationActivated(pid: snapshot?.pid)
                    self?.recordForeground(snapshot?.bundleIdentifier)
                    self?.refreshFocusRouting(frontmostPID: snapshot?.pid)
                }
            }
            focusObservers.append((workspace, token))
        }
        refreshFocusRouting()
    }

    func applicationActivated(pid: pid_t?) {
        clearReceiptTarget(keepLauncherReceipt: true)
        clearUserReference(endSpeech: false)
        if let pid, pid != getpid() { launcherPanel.relinquishPromptFocus() }
        guard isSessionActive, let expected = captureScope.target?.pid ?? activeRoutinePID, expected != pid else { return }
        actionExecutor.emergencyReleaseAllHeldInputs()
        cancelAllInFlightCommandTasks()
        cursorPanel.resolveActiveConfirmation(approved: false)
        let revision = scopeRevision
        Task { [weak self] in
            guard let self, self.isSessionActive, self.scopeRevision == revision else { return }
            await self.refreshAfterWindowChange()
        }
    }

    private var launcherAndConfirmationRects: [CGRect] {
        var rects: [CGRect] = []
        if launcherPanel.isVisible && !launcherPanel.ignoresMouseEvents {
            let frame = launcherPanel.frame
            let height = NSScreen.screens.first?.frame.maxY ?? CGDisplayBounds(CGMainDisplayID()).height
            rects.append(CGRect(x: frame.minX, y: height - frame.maxY, width: frame.width, height: frame.height))
        }
        if let pill = cursorPanel.activeConfirmPillScreenFrame {
            rects.append(pill)
        }
        return rects
    }

    private func refreshFocusRouting(frontmostPID: pid_t? = nil) {
        guard isSessionActive else { return }
        var rects = launcherAndConfirmationRects
        var handles: [UUID: CGRect] = [:]
        for panel in [annotationOverlay] + canvasWindows.canvases.values where panel.isVisible {
            let content = panel.contentRect(forFrameRect: panel.frame)
            let height = NSScreen.screens.first?.frame.maxY ?? CGDisplayBounds(CGMainDisplayID()).height
            func global(_ rect: CGRect) -> CGRect { rect.offsetBy(dx: content.minX, dy: height - content.maxY) }
            rects += panel.dismissHitRectsInOverlay.map(global)
            for (id, rect) in panel.dragHandlesInOverlay { handles[id] = global(rect) }
        }
        var focus = FocusRoutingSnapshot(
            launcherIsKey: launcherPanel.isVisible && launcherPanel.isKeyWindow,
            frontmostPID: frontmostPID ?? NSWorkspace.shared.frontmostApplication?.processIdentifier,
            exemptClickScreenRects: rects
        )
        focus.dragHandles = handles
        inputMonitor.updateFocusRoutingSnapshot(focus)
    }

    private func syncConfirmationGateWithCursorPanel() {
        launcherPanel.updateConfirmation(cursorPanel.activeConfirmationID != nil)
        refreshFocusRouting()
        if cursorPanel.activeConfirmationID != nil,
           let pillFrame = cursorPanel.activeConfirmPillScreenFrame {
            inputMonitor.setConfirmationGate(isActive: true, pillScreenFrame: pillFrame)
        } else {
            inputMonitor.setConfirmationGate(isActive: false, pillScreenFrame: nil)
        }
    }

    // MARK: - Ordered Coordinator Event Processing

    private func processEvent(_ event: CoordinatorEvent) async {
        switch event {
        case let .capturedFrame(frame):
            await handleCapturedFrame(frame)

        case let .sharing(screen, systemAudio):
            launcherPanel.updateSharing(screen: screen, systemAudio: systemAudio)

        case let .humanInterruption(scope, observedAtNtpMs):
            await handleHumanInterruption(scope: scope, observedAtNtpMs: observedAtNtpMs)

        case let .textPrompt(prompt):
            // A prompt entered after Stop must follow its input.nack on the wire.
            guard prompt.revision == startupRevision else { return }
            sendOutboundAsync(.inputText(text: prompt.text, inputId: prompt.id), prompt: prompt)

        case let .serverEnvelope(envelope):
            await handleServerEnvelope(envelope)

        case let .audioPlayed(id):
            sendOutboundAsync(.mediaPlayed(playbackId: id))

        case let .transportDisconnected(reason):
            let message = lastSessionErrorMessage
                ?? (reason.map { "Disconnected: \($0)" } ?? "Disconnected")
            await teardownActiveSessionResources(
                finalStatusMessage: message,
                cancelEventLoop: false
            )
            eventLoopTask = nil
        }
    }

    private func handleCapturedFrame(_ frame: CapturedScreenFrame) async {
        guard isSessionActive, canIngestCapturedFrame(frame) else { return }
        if pendingThumbnailPeek != nil {
            bufferPeekFrame(frame)
            return
        }
        await ingestCapturedFrameNow(frame)
    }

    private func canIngestCapturedFrame(_ frame: CapturedScreenFrame) -> Bool {
        frame.captureScope == captureScope
            && (captureScope == .desktop || (frame.multiDisplayLayout == nil && frame.displays == nil
                && frame.activeDisplayId == nil && frame.isPeekingDisplay == nil && frame.mouseDisplayId == nil
                && validScope(for: frame.geometry)))
            && frame.frameId > max(lastRecordedFrameId, invalidatedFrameId)
            && frame.displayGeneration >= max(1, currentDisplayGeneration)
            && frame.widthPx >= 1 && frame.heightPx >= 1
            && !frame.jpegData.isEmpty
    }

    private func ingestCapturedFrameNow(_ frame: CapturedScreenFrame, peekCommandId: String? = nil) async {
        if isScreenRecordingPermissionRequired {
            isScreenRecordingPermissionRequired = false
            if lastSessionErrorMessage == nil {
                let recoveredStatus = isMicrophoneActive ? "Listening…" : "Connected · Ready"
                statusMessage = recoveredStatus
                launcherPanel.updateStatusText(recoveredStatus)
            }
        }
        // Only the uninterrupted range of frames with the same keyboard target is usable.
        if lastRecordedFrameId == 0 || keyboardFocus.target != frame.focus {
            keyboardFocus = (frame.frameId, frame.focus)
        }
        lastRecordedFrameId = frame.frameId
        if currentDisplayGeneration != frame.displayGeneration || currentDisplayGeometry != frame.geometry {
            clearReceiptTarget()
            if currentDisplayGeneration > 0 { clearUserReference(endSpeech: false) }
            interruptStream(.skippedStale, "Display changed during preview.")
        }
        currentMultiDisplayLayout = frame.multiDisplayLayout
        if currentDisplayGeometry != frame.geometry {
            currentDisplayGeometry = frame.geometry
            annotationOverlay.attachToDisplay(frame.geometry)
        }
        if currentDisplayGeneration != frame.displayGeneration {
            if currentDisplayGeneration > 0 {
                actionExecutor.emergencyReleaseAllHeldInputs()
                cancelAllInFlightCommandTasks(except: peekCommandId)
            }
            lastAXTreeBaseline = nil
            lastAXLineageID = nil
        }
        currentDisplayGeneration = frame.displayGeneration
        syncModelCursorForCurrentDisplay()

        await frameFence.recordCapturedFrame(
            frameId: frame.frameId,
            displayGeneration: frame.displayGeneration
        )

        guard !Task.isCancelled, frame.captureScope == captureScope else { return }

        // Queue both messages together so the new frame cannot invalidate its own command.
        if let peekCommandId {
            sendOutboundAsync(.commandResult(CommandResultPayload(
                commandId: peekCommandId,
                status: .ok,
                detail: "Peeking display \(frame.geometry.id).",
                axSnapshot: nil,
                newDisplayGeneration: frame.displayGeneration
            )))
        }
        let foreground = captureScope == .desktop ? frontmostBundleId() : captureScope.target?.bundleIdentifier
        if captureScope == .desktop, let previous = recentApplications.first, foreground != previous {
            clearReceiptTarget(keepLauncherReceipt: true)
        } else if let change = frame.changedRect, receiptWindow != nil {
            let rect = frame.multiDisplayLayout?.projectCompositeRectToActiveDisplayLocal(change) ?? change
            let changed = CoordinateMapper.toScreenRect(rect, in: frame.geometry)
            if receiptTarget?.anchor.intersects(changed) == true ||
                annotationOverlay.taskReceiptAnchor?.intersects(OverlayCoordinateSpace.cgRectToOverlayLocal(changed, in: frame.geometry)) == true {
                clearReceiptTarget()
            }
        }
        recordForeground(foreground)
        let browsers = captureScope == .desktop ? recentApplications : [foreground].compactMap { $0 }
        sendOutboundAsync(
            ClientEnvelope.mediaFrame(
                MediaFramePayload(
                    frameId: frame.frameId,
                    captureNtpMs: max(0, frame.captureNtpMs),
                    displayGeneration: frame.displayGeneration,
                    widthPx: frame.widthPx,
                    heightPx: frame.heightPx,
                    jpegBase64: frame.jpegData.base64EncodedString(),
                    displays: frame.displays,
                    activeDisplayId: frame.activeDisplayId,
                    mouseDisplayId: frame.mouseDisplayId,
                    isPeekingDisplay: frame.isPeekingDisplay,
                    changedRect: frame.changedRect,
                    busyAnimation: frame.busyAnimation,
                    frontmostBundleId: foreground,
                    activeBrowser: browsers.first { SafetyGuard.browserBundleIDs.contains($0.lowercased()) },
                    supportsApplicationOpened: true
                )
            ), geometry: frame.geometry
        )
    }

    private func handleHumanInterruption(
        scope: InterruptionScope,
        observedAtNtpMs: Int64
    ) async {
        lastInterruptionScopeLock.withLock { $0 = scope }
        if scope == .click {
            launcherPanel.relinquishPromptFocus()
            editorReference = sampleUserReference()
        }
        invalidatedFrameId = screenCapturer.invalidatePendingFrames()
        let (status, detail) = resolveInterruptionCommandStatus()
        interruptStream(status, detail)
        cancelAllInFlightCommandTasks(keepVisibleReceipt: scope == .pointer)

        if scope == .escape {
            permissionGuide.dismissPractice()
            cancelPendingAnnotations()
            if interactionStatus == .inProgress || activeTaskDescription != nil || taskView?.phase == .paused {
                retireStoppedRun()
                launcherPanel.showStopped()
            }
            awaitingTaskReceipt = false
            clearUserReference()
            let nowUptime = ProcessInfo.processInfo.systemUptime
            if nowUptime - lastEscapeInterruptionUptime <= 0.5 {
                annotationOverlay.apply(.clearAnnotations(targetId: nil), in: currentDisplayGeometry)
                canvasWindows.closeAll()
            }
            lastEscapeInterruptionUptime = nowUptime

            voiceEngine.flushPlaybackImmediately()
            cursorPanel.resolveActiveConfirmation(approved: false)
            syncConfirmationGateWithCursorPanel()
        }

        let fenceState = await frameFence.recordUserInterruption(scope: scope)
        guard !Task.isCancelled else { return }
        sendOutboundAsync(
            .inputNack(
                revision: fenceState.revision,
                scope: scope,
                observedAtNtpMs: max(0, observedAtNtpMs),
                latestValidFrameId: fenceState.minimumValidFrameId
            )
        )

        requestFreshFrame()
    }

    // Keep at most one screenshot running and one follow-up during continuous input.
    private func requestFreshFrame() {
        freshFrameRequested = true
        guard freshFrameTask == nil else { return }
        freshFrameTask = Task {
            while freshFrameRequested {
                freshFrameRequested = false
                let fresh = await screenCapturer.captureNow()
                guard !Task.isCancelled else { return }
                if let fresh { eventContinuation?.yield(.capturedFrame(fresh)) }
            }
            freshFrameTask = nil
        }
    }

    private func refreshAfterWindowChange() async {
        invalidatedFrameId = screenCapturer.invalidatePendingFrames()
        await frameFence.requireFreshFrame()
        guard !Task.isCancelled else { return }
        requestFreshFrame()
    }

    private func handleServerEnvelope(_ envelope: ServerEnvelope) async {
        switch envelope {
        case let .sessionReady(_, modelLive, modelCua, features):
            launcherPanel.updateSessionModels(live: modelLive, cua: modelCua)
            sessionFeatures = features ?? []
            if sessionFeatures.contains("memory-control") {
                launcherPanel.onMemoryControl = { [weak self] control in
                    self?.sendOutboundAsync(.memoryControl(control))
                }
            } else {
                launcherPanel.onMemoryControl = nil
            }
            let wasConnected = isConnected
            lastSessionErrorMessage = nil
            isConnected = true
            if !wasConnected && !isMicrophoneActive {
                screenAudioMixer.flush()
            }
            if isScreenRecordingPermissionRequired {
                statusMessage = "Screen Recording permission required"
                launcherPanel.updateStatusText(statusMessage, notice: .warning)
            } else {
                statusMessage = "Connected (\(modelLive)) · Ready"
                if !launcherPanel.notice.isDeliveryFailure { launcherPanel.updateStatusText(statusMessage) }
            }
            updateSystemOnlyAudioDrainLoopState()

        case let .memoryResult(deleted, notes):
            launcherPanel.receiveMemory(deleted: deleted, notes: notes)

        case let .voiceAudio(pcm24Base64, playbackId):
            if let pcmData = Data(base64Encoded: pcm24Base64), !pcmData.isEmpty {
                clearTransientLiveUpstreamErrorIfNeeded()
                if let playbackId, let continuation = eventContinuation {
                    // A late completion belongs to this session's stream, never its successor.
                    voiceEngine.enqueuePlaybackPCM24(pcmData) {
                        continuation.yield(.audioPlayed(playbackId))
                    }
                } else {
                    voiceEngine.enqueuePlaybackPCM24(pcmData)
                }
                screenAudioMixer.flush()
            }

        case let .voiceTranscript(role, text, isFinal):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if role == .user {
                if !transcribingUser, !trimmed.isEmpty {
                    editorReference = nil
                    userReference = sampleUserReference(fromSpeech: true)
                    transcribingUser = true
                }
                if isFinal { transcribingUser = false }
            }
            if !trimmed.isEmpty {
                clearTransientLiveUpstreamErrorIfNeeded()
                if role == .user && isFinal { clearInputFailure() }
            }
            let completed = launcherPanel.recordTranscript(role: role, text: trimmed, isFinal: isFinal)
            if completed, pendingText?.writing == true, role == .user || taskView?.isActive != true {
                pendingText = nil
            }
            if role == .assistant && isFinal { latestTranscript = launcherPanel.latestAssistantReply }

        case .voiceInterrupted:
            transcribingUser = false
            launcherPanel.discardPartialSpeech()
            if userReference?.fromSpeech == true { userReference = nil }
            voiceEngine.flushPlaybackImmediately()

        case let .sessionStatus(liveStatus, description, receipt, task, pendingTasks, inputId):
            let newRun = task != nil && task?.runId != taskView?.runId
            if let task {
                if let retiredRunId, task.runId <= retiredRunId { return }
                if let current = taskView, task.runId < current.runId ||
                    (task.runId == current.runId && task.revision <= current.revision) { return }
                taskView = task
            } else if let previous = taskView, !previous.isActive, description != nil || receipt != nil {
                retiredRunId = previous.runId
                taskView = nil
            }
            if let pendingTasks {
                if let inputId, pendingText?.prompt.id == inputId { pendingText = nil }
                if sessionFeatures.contains("task-list") {
                    self.pendingTasks = pendingTasks
                    launcherPanel.updatePendingTasks(pendingTasks)
                }
                if task == nil && description == nil && receipt == nil { return }
            }
            // Live idle or a partial receipt does not retire a running desktop task.
            let running = taskView?.isActive == true
            let status: InteractionStatus = running ? .inProgress : liveStatus
            if status == .inProgress { permissionGuide.dismissPractice() }
            let activeTask = description ?? (running && !newRun ? activeTaskDescription : nil)
            let changedTask = activeTask != nil && activeTask != activeTaskDescription
            if newRun || task?.phase == .stopped || (task == nil && changedTask) { cancelPendingAnnotations() }
            if newRun || changedTask {
                awaitingTaskReceipt = true
                clearReceiptTarget()
                cursorPanel.cancelReturn()
            }
            interactionStatus = status
            if !running, let receipt, receipt.kind != .paused { documentWrite = nil }
            activeTaskDescription = activeTask
            launcherPanel.updateActivityStatus(status: status, activeTask: activeTask, receipt: receipt, taskView: taskView)
            if !running && activeTask == nil {
                if let pendingText, pendingText.writing {
                    let matched = task.map { view in
                        if let inputId = view.inputId { return inputId == pendingText.prompt.id }
                        // An unacknowledged stop retires the previous run during a switch.
                        return view.runId != pendingText.prompt.previousRun && (view.phase != .stopped || view.reason == .user)
                    } ?? (receipt != nil)
                    if matched { self.pendingText = nil }
                }
                if awaitingTaskReceipt, let receipt, receipt.text != "已停止" { presentReceipt(receipt) }
                awaitingTaskReceipt = false
            }

        case let .commandDispatch(payload):
            await handleCommandDispatch(payload)

        case let .applicationOpened(name, scheme):
            guard captureScope == .desktop, let index = authorizedOpens.firstIndex(where: {
                $0.name == (name ?? "Default Browser") && $0.deadline > .now
            }) else { return }
            let id = authorizedOpens.remove(at: index).commandId
            launcherPanel.completeTaskAction(id)
            inFlightCommandTasks[id] = Task { @MainActor in
                defer { inFlightCommandTasks.removeValue(forKey: id) }
                // /usr/bin/open can return before the launched app exposes an AX window.
                for attempt in 0...5 {
                    if attempt > 0 { try? await Task.sleep(for: .milliseconds(80)) }
                    guard !Task.isCancelled, !inputMonitor.isInQuietPeriod() else { return }
                    if raiseOpenedApplication(name, scheme) { break }
                }
                await refreshAfterWindowChange()
            }

        case let .sessionError(code, message, inputId):
            if code == "MEMORY_CONTROL_FAILED" {
                launcherPanel.receiveMemory(deleted: nil)
                return
            }
            if code == "LIVE_TEXT_SEND_FAILED" {
                guard let pendingText, pendingText.writing, pendingText.prompt.revision == startupRevision,
                      inputId == nil || pendingText.prompt.id == inputId else { return }
                statusMessage = "Model request failed"
                reportDeliveryFailure(pendingText.prompt, unsent: false,
                                      stage: LauncherPresentation.label("模型请求失败", "Model request failed"))
                return
            }
            let isNonFatalLiveWarning = isConnected && code == "LIVE_UPSTREAM_ERROR"
            if !isNonFatalLiveWarning {
                actionExecutor.emergencyReleaseAllHeldInputs()
                cancelAllInFlightCommandTasks()
            }
            let formatted: String
            if isCompanion && code == "LIVE_CONNECT_FAILED" {
                formatted = LauncherPresentation.label("实时模型连接失败，请在 AGH 测试连接", "Live connection failed. Test it in AGH.")
            } else if code == "MISSING_API_KEY" && localGateway?.ownsBundledSession(at: gatewayURL) == true {
                formatted = "Set API key in ~/Library/Application Support/SkyPilot/gateway.env"
            } else {
                formatted = "Error [\(code)]: \(message)"
            }
            lastSessionErrorMessage = formatted
            statusMessage = formatted
            launcherPanel.updateStatusText(formatted, notice: .warning)
            if !isConnected {
                stopMicrophoneCapture(sendAudioEnd: false)
                stopSystemOnlyAudioDrainLoop()
                screenAudioMixer.flush()
                await screenCapturer.stop()
            }
        }
    }

    private func clearTransientLiveUpstreamErrorIfNeeded() {
        guard lastSessionErrorMessage?.contains("[LIVE_UPSTREAM_ERROR]") == true else { return }
        lastSessionErrorMessage = nil
        if isScreenRecordingPermissionRequired {
            statusMessage = "Screen Recording permission required"
            launcherPanel.updateStatusText(statusMessage, notice: .warning)
            return
        }
        if activeTaskDescription != nil {
            statusMessage = LauncherPresentation.label("正在处理…", "Working…")
        } else {
            statusMessage = isMicrophoneActive ? "Listening…" : "Connected · Ready"
        }
        launcherPanel.updateStatusText(statusMessage)
    }

    private func handleCommandDispatch(_ payload: CommandDispatchPayload) async {
        let revision = scopeRevision
        if completedStreamIDs.contains(payload.commandId),
           payload.op != .cancelled || activeStream?.begin.commandId != payload.commandId { return }
        if payload.documentCheck != nil, payload.action.kind == .type, payload.op != .cancelled {
            guard payload.op == .ready, activeStream == nil,
                  case let .type(text, nil, false, false) = payload.action, !text.contains("\t") else {
                sendOutboundAsync(.commandResult(commandId: payload.commandId, status: .blockedSafety))
                return
            }
        }
        if let current = activeStream {
            if current.begin.commandId == payload.commandId {
                if payload.op == .cancelled {
                    interruptStream(.cancelledByUser, "Cancelled by gateway.", fromServer: true)
                    return
                }
                guard payload.op != .begin,
                      payload.action.kind == current.begin.action.kind,
                      payload.displayGeneration == current.begin.displayGeneration,
                      payload.basisFrameId == current.begin.basisFrameId,
                      payload.basisCaptureNtpMs == current.begin.basisCaptureNtpMs,
                      await frameFence.interruptionRevision == current.revision
                else {
                    interruptStream(.error, "Invalid preview update.")
                    return
                }
                if payload.op == .ready { completedStreamIDs.insert(payload.commandId) }
                if current.task != nil {
                    current.updates.continuation.yield(payload)
                    if payload.op == .ready { current.updates.continuation.finish() }
                } else {
                    applyInkPreview(payload, stream: current)
                }
                return
            }
            if payload.action.kind == .release {
                interruptStream(.cancelledByUser, "Interrupted by release.")
            } else if payload.op != .cancelled && payload.action.kind != .confirm {
                rejectStream(payload, .error, "Command before preview completed.")
                return
            }
        }
        if payload.op == .delta && (payload.action.kind == .type || payload.action.kind == .ink) {
            rejectStream(payload, .error, "No matching preview.")
            return
        }

        // 1. Server cancellation handling.
        if payload.op == .cancelled {
            if payload.commandId == cursorCommandID {
                cursorCommandID = nil
                cursorPanel.dismissCursor()
            }
            if payload.commandId == receiptAction?.id { clearReceiptTarget() }
            authorizedOpens.removeAll { $0.commandId == payload.commandId }
            if case let .confirm(confirmId, _, _, _) = payload.action {
                cursorPanel.cancelConfirmation(confirmId: confirmId)
                syncConfirmationGateWithCursorPanel()
            }
            switch payload.action {
            case .ink, .shape, .platter, .label:
                let action = Self.withFallbackAnnotationID(payload.action, defaultID: payload.commandId)
                canvasWindows.cancelDrawing(action)
            default: break
            }
            if case .hold = payload.action, inFlightCommandTasks[payload.commandId] == nil {
                actionExecutor.emergencyReleaseAllHeldInputs()
            }
            if let runningTask = inFlightCommandTasks.removeValue(forKey: payload.commandId) {
                cancelledByServerCommandIDs.insert(payload.commandId)
                runningTask.cancel()
                actionExecutor.emergencyReleaseAllHeldInputs()
                cursorPanel.resolveConfirmation(
                    confirmId: "local_\(payload.commandId)",
                    approved: false
                )
                syncConfirmationGateWithCursorPanel()
            }
            return
        }

        // 2. Client causal frame fence check.
        let fenceDecision = await frameFence.evaluate(
            dispatch: payload,
            currentDisplayGeneration: currentDisplayGeneration
        )
        guard !Task.isCancelled else { return }
        if payload.action.fenceCategory == .mutating && payload.action.kind != .move {
            annotationOverlay.dismissTaskReceipt()
            receiptInspectionID = nil
            receiptAction = nil
            if payload.action.kind != .type { receiptTarget = nil }
        }
        if payload.op == .begin && (payload.action.kind == .type || payload.action.kind == .ink) {
            guard fenceDecision == .allow, lastRecordedFrameId > 0, payload.basisFrameId <= lastRecordedFrameId else {
                rejectStream(payload, .skippedStale, "No current image for preview.")
                return
            }
            if let error = actionExecutor.preflightError(for: payload.action) {
                rejectStream(payload, .error, error.description)
                return
            }
            let stream = ActiveStream(
                payload, revision: await frameFence.interruptionRevision, layout: currentMultiDisplayLayout
            )
            guard !Task.isCancelled else { return }
            if payload.action.kind == .ink {
                applyInkPreview(payload, stream: stream)
            } else {
                beginLiveTyping(stream)
            }
            return
        }
        if fenceDecision == .rejectStale {
            sendOutboundAsync(
                .commandResult(
                    commandId: payload.commandId,
                    status: .skippedStale,
                    detail: "Skipped stale frame command",
                    axSnapshot: nil
                )
            )
            return
        }

        if let error = actionExecutor.preflightError(for: payload.action) {
            sendOutboundAsync(.commandResult(
                commandId: payload.commandId, status: .error, detail: error.description, axSnapshot: nil
            ))
            return
        }

        // 3. Action-specific execution.
        switch payload.action {
        case let .confirm(confirmId, point, title, timeoutMs):
            guard payload.op == .ready else { return }

            if inputMonitor.isInQuietPeriod() {
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .skippedStale,
                        detail: "User input quiet period active",
                        axSnapshot: nil
                    )
                )
                return
            }

            let localPoint = currentMultiDisplayLayout?.projectCompositePointToActiveDisplayLocal(point) ?? point
            guard permitsInput(payload.action, in: currentDisplayGeometry) else {
                sendOutboundAsync(.commandResult(commandId: payload.commandId, status: .blockedSafety))
                return
            }
            let probeClick = DesktopAction.click(point: localPoint, button: .left, clickCount: 1)
            if case let .block(reason) = safetyEvaluator.evaluate(
                action: probeClick,
                in: currentDisplayGeometry
            ) {
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .blockedSafety,
                        detail: reason,
                        axSnapshot: nil
                    )
                )
                return
            }

            ensureCursorPanelVisible()
            let anchorCG = CoordinateMapper.toScreenPoint(localPoint, in: currentDisplayGeometry)
            let safeDisplayTimeoutMs = max(1, timeoutMs)
            let fallbackTimeoutMs = safeDisplayTimeoutMs + Self.serverConfirmFallbackBufferMs
            cursorPanel.presentConfirmation(
                confirmId: confirmId,
                cgPoint: anchorCG,
                title: title,
                displayTimeoutMs: safeDisplayTimeoutMs,
                timeoutMs: fallbackTimeoutMs
            ) { [weak self] outcome in
                guard let self else { return }
                self.syncConfirmationGateWithCursorPanel()
                switch outcome {
                case .approved:
                    self.sendOutboundAsync(
                        .confirmDecision(confirmId: confirmId, approved: true)
                    )
                case .rejected:
                    self.sendOutboundAsync(
                        .confirmDecision(confirmId: confirmId, approved: false)
                    )
                case .timedOut:
                    // Let Gateway's authoritative timer emit `op: "cancelled"` without falsely touching human activity watchdog.
                    break
                }
            }
            syncConfirmationGateWithCursorPanel()

        case let .inspect(localOnly, point, includeUserReference):
            guard payload.op == .ready else { return }
            let commandId = payload.commandId
            let baseline = self.lastAXTreeBaseline
            let lineageID = self.lastAXLineageID
            let targetDisplay = self.currentDisplayGeometry
            let multiLayout = self.currentMultiDisplayLayout
            let inspector = self.axInspectorWithBaseline
            let target = captureScope.target
            let inspectTarget = scopedInspector
            let frameId = lastRecordedFrameId
            let generation = currentDisplayGeneration
            guard validScope(for: targetDisplay) else {
                sendOutboundAsync(.commandResult(commandId: commandId, status: .skippedStale))
                return
            }
            let foreground = target == nil ? frontmostBundleId() : target?.bundleIdentifier
            if localOnly, let check = payload.documentCheck {
                guard generation == payload.displayGeneration, frameId == payload.basisFrameId,
                      frameId > invalidatedFrameId, multiLayout?.isPeekingDisplay != true,
                      let pid = foregroundPID(), target == nil || target?.pid == pid, let foreground,
                      !SafetyGuard.blockedBundleIDs.contains(where: { $0.caseInsensitiveCompare(foreground) == .orderedSame }) else {
                    sendOutboundAsync(.commandResult(commandId: commandId, status: .skippedStale))
                    return
                }
                let write = documentWrite.flatMap {
                    $0.commandID == check.writeCommandId && frameId > $0.frameID ? $0.write : nil
                }
                let document = documentInspector(pid, target?.windowID, write, targetDisplay)?.observation
                if case .document = receiptTarget?.evidence { receiptTarget = nil }
                if let goal = activeTaskDescription, !ReceiptTarget.isSensitive(goal),
                   let write, let id = check.writeCommandId, document?.writeMatch == "full",
                   document?.ref == write.ref, document?.bodyFocused == true,
                   let window = referenceWindow(), window.pid == pid, target == nil || target?.windowID == window.id {
                    receiptWindow = (foreground, write.ref, targetDisplay.id, window)
                    receiptTarget = ReceiptTarget(anchor: window.bounds, evidence: .document(id))
                }
                sendOutboundAsync(.commandResult(CommandResultPayload(
                    commandId: commandId, status: .ok, document: document
                )), geometry: targetDisplay)
                return
            }
            let reference = includeUserReference ? userReference : nil
            let kind = payload.intent ?? "pointer"
            if includeUserReference {
                guard !localOnly, point == nil, let reference, let foreground,
                      generation == payload.displayGeneration, frameId == payload.basisFrameId, frameId > invalidatedFrameId,
                      !SafetyGuard.blockedBundleIDs.contains(where: { $0.caseInsensitiveCompare(foreground) == .orderedSame }),
                      currentReference(reference, in: targetDisplay, selection: kind == "selection") else {
                    sendOutboundAsync(.commandResult(commandId: commandId, status: .skippedStale))
                    return
                }
            }
            launcherPanel.updateTaskAction(.inspect, commandId: commandId)
            let goal = activeTaskDescription
            let action = receiptAction
            if !includeUserReference { receiptInspectionID = commandId }
            let match = OSAllocatedUnfairLock(initialState: (count: 0, target: ReceiptTarget?.none))

            let inspectTask = Task { @MainActor [weak self] in
                guard !Task.isCancelled else { return }
                let result = await Task.detached(priority: .userInitiated) {
                    func inspect() -> AXWindowInspector.Inspection {
                        if let target { return inspectTarget(baseline, lineageID, targetDisplay, target) }
                        return inspector(baseline, lineageID, targetDisplay, multiLayout)
                    }
                    if let reference {
                        return AXWindowInspector.$userReference.withValue((
                            reference.window.pid, reference.window.bounds, kind == "selection" ? nil : reference.point, kind,
                            SafetyGuard.privateBrowsingTitleMarkers
                        ), operation: inspect)
                    }
                    guard let goal, !ReceiptTarget.isSensitive(goal) else { return inspect() }
                    return AXWindowInspector.withReceiptObserver({ node, frame, id in
                        guard let candidate = ReceiptTarget.match(node, at: frame, elementID: id, goal: goal,
                                                                 commandID: commandId, action: action, localOnly: localOnly) else { return }
                        match.withLock {
                            $0.count += 1
                            $0.target = $0.count == 1 ? candidate : nil
                        }
                    }, operation: inspect)
                }.value
                guard !Task.isCancelled, let self else { return }
                var reticle: Data?
                if let point, !localOnly, generation == payload.displayGeneration, frameId > self.invalidatedFrameId,
                   case let .largeView(local) = multiLayout?.classifyNormalizedPoint(point) ?? .largeView(localNormalized: point) {
                    reticle = await self.screenCapturer.captureReticle(at: local, in: targetDisplay, generation: generation)
                    guard !Task.isCancelled else { return }
                }
                self.inFlightCommandTasks.removeValue(forKey: commandId)
                if let target, !self.validScope(for: targetDisplay) || self.currentDisplayGeneration != generation
                    || (result.bundleId != nil && result.bundleId != target.bundleIdentifier) {
                    self.sendOutboundAsync(.commandResult(commandId: commandId, status: .skippedStale))
                    return
                }
                if !localOnly, !includeUserReference, result.newTreeBaseline.hasPrefix("TREE:\n") {
                    self.lastAXTreeBaseline = result.newTreeBaseline
                    self.lastAXLineageID = result.lineageID
                }
                var snapshot: AXControlSnapshot?
                if let controls = result.controls, let lineage = result.lineageID,
                   frameId > self.invalidatedFrameId, frameId == self.lastRecordedFrameId,
                   target != nil || foreground == self.frontmostBundleId(),
                   multiLayout?.isPeekingDisplay == true || foreground == nil || result.bundleId == foreground {
                    snapshot = AXControlSnapshot(
                        frameId: frameId, displayGeneration: generation, activeDisplayId: targetDisplay.id,
                        lineageId: String(lineage.hashValue, radix: 16), bundleId: result.bundleId, controls: controls
                    )
                }
                if let reference {
                    guard let snapshot, snapshot.bundleId == foreground,
                          !SafetyGuard.privateBrowsingTitleMarkers.contains(where: { result.lineageID?.localizedCaseInsensitiveContains($0) == true }),
                          self.currentReference(reference, in: targetDisplay, selection: kind == "selection") else {
                        self.sendOutboundAsync(.commandResult(commandId: commandId, status: .skippedStale))
                        return
                    }
                    let userPoint = kind == "selection" ? nil : reference.point.map {
                        self.compositeNormalizedModelCursorPoint(for: $0, in: targetDisplay)
                    }
                    self.sendOutboundAsync(.commandResult(CommandResultPayload(
                        commandId: commandId, status: .ok, axSnapshot: result.wireOutput,
                        axControls: snapshot, userPoint: userPoint
                    )), geometry: targetDisplay)
                    return
                }
                let current = self.receiptInspectionID == commandId
                let changedWindow = self.receiptWindow.map { $0.lineage != snapshot?.lineageId } ?? false
                if current { self.receiptInspectionID = nil }
                if current && changedWindow { self.annotationOverlay.dismissTaskReceipt() }
                if current, let goal, self.activeTaskDescription == goal, self.receiptAction?.id == action?.id {
                    self.receiptTarget = nil
                    if let snapshot, let owner = snapshot.bundleId, owner == foreground,
                       !SafetyGuard.blockedBundleIDs.contains(where: { $0.caseInsensitiveCompare(owner) == .orderedSame }),
                       !SafetyGuard.privateBrowsingTitleMarkers.contains(where: { result.lineageID?.localizedCaseInsensitiveContains($0) == true }) {
                        self.receiptTarget = match.withLock { $0.target }
                        self.receiptWindow = (owner, snapshot.lineageId, targetDisplay.id,
                                              self.receiptTarget == nil ? nil : self.referenceWindow())
                        // A new page can identify its own heading, never a field or switch from the previous window.
                        if changedWindow, let action {
                            self.receiptAction = nil
                            if self.receiptTarget?.commandID == action.id {
                                self.receiptTarget = nil
                            }
                        }
                    }
                }
                self.sendOutboundAsync(.commandResult(CommandResultPayload(
                    commandId: commandId, status: .ok,
                    axSnapshot: localOnly ? snapshot.map { _ in result.newTreeBaseline } : result.wireOutput,
                    axControls: snapshot, reticleJpegBase64: reticle?.base64EncodedString()
                )), geometry: targetDisplay)
            }
            inFlightCommandTasks[commandId] = inspectTask

        case .ink, .shape, .platter, .label, .clearAnnotations, .canvas, .canvasList:
            if payload.op != .ready {
                switch payload.action {
                case .canvas, .canvasList: return
                case let .ink(ink) where ink.selectionEdit != nil: return
                default: break
                }
            }
            let withID = Self.withFallbackAnnotationID(payload.action, defaultID: payload.commandId)
            let resolvedAction = Self.unprojectAnnotationAction(withID, layout: currentMultiDisplayLayout)
            do {
                let detail = try canvasWindows.apply(resolvedAction, in: currentDisplayGeometry, op: payload.op)
                if resolvedAction.canvasId == nil && resolvedAction != .canvasList {
                    ensureAnnotationOverlayVisible(for: resolvedAction)
                }
                if payload.op == .ready {
                    sendOutboundAsync(.commandResult(
                        commandId: payload.commandId, status: .ok, detail: detail, axSnapshot: nil
                    ))
                }
            } catch {
                sendOutboundAsync(.commandResult(
                    commandId: payload.commandId, status: .error, detail: error.localizedDescription, axSnapshot: nil
                ))
            }

        case .release:
            guard payload.op == .ready else { return }
            await runMutatingControlAction(
                commandId: payload.commandId, action: payload.action, in: currentDisplayGeometry, basisFrameId: payload.basisFrameId
            )

        case .move, .click, .doubleClick, .rightClick, .drag, .scroll, .type, .hotkey, .authorizeOpen, .hold, .angle, .wait:
            guard payload.op == .ready else { return }

            let mutating = payload.action.fenceCategory == .mutating
            if mutating && inputMonitor.isInQuietPeriod() {
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .skippedStale,
                        detail: "User input quiet period active",
                        axSnapshot: nil
                    )
                )
                return
            }

            let resolvedTargetAction: DesktopAction
            switch Self.resolveControlActionInMultiDisplayLayout(
                payload.action,
                layout: currentMultiDisplayLayout
            ) {
            case .thumbnailPreparation:
                let dragging = actionExecutor.hasHeldMouseButtons
                sendOutboundAsync(.commandResult(
                    commandId: payload.commandId, status: dragging ? .error : .ok,
                    detail: dragging ? Self.stripBackgroundGuidanceMessage : nil, axSnapshot: nil
                ))
                return

            case let .thumbnailPeek(targetDisplayID):
                let commandId = payload.commandId
                let peekTask = Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.performThumbnailPeek(
                        commandId: commandId,
                        targetDisplayID: targetDisplayID
                    )
                    self.inFlightCommandTasks.removeValue(forKey: commandId)
                }
                inFlightCommandTasks[commandId] = peekTask
                return

            case .stripBackgroundRejected:
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .error,
                        detail: Self.stripBackgroundGuidanceMessage,
                        axSnapshot: nil
                    )
                )
                return

            case let .executeOnActiveDisplay(unprojected):
                resolvedTargetAction = unprojected
            }

            let navigation = payload.targetMode == .documentNavigation
            let routine = payload.requiredBundleId.map { (bundle: $0, pid: foregroundPID(), navigation: navigation) }
            guard !navigation || routine != nil, permitsInput(resolvedTargetAction, in: currentDisplayGeometry, routine: routine) else {
                sendOutboundAsync(.commandResult(commandId: payload.commandId, status: .blockedSafety))
                return
            }
            if mutating && installHardwareEventTap && !AXIsProcessTrusted() {
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .error,
                        detail: "macOS Accessibility permission is required in System Settings -> Privacy & Security -> Accessibility for /Applications/SkyPilot.app",
                        axSnapshot: nil
                    )
                )
                launcherPanel.updateStatusText("Accessibility permission required (/Applications/SkyPilot.app)", notice: .warning)
                return
            }

            let displaySnapshot = currentDisplayGeometry
            var safetyDecision = safetyEvaluator.evaluate(
                action: resolvedTargetAction,
                in: displaySnapshot
            )
            if payload.userConfirmed == true, case .requireConfirm = safetyDecision {
                safetyDecision = .allow
            }

            switch safetyDecision {
            case let .block(reason):
                sendOutboundAsync(
                    .commandResult(
                        commandId: payload.commandId,
                        status: .blockedSafety,
                        detail: reason,
                        axSnapshot: nil
                    )
                )

            case let .requireConfirm(reason):
                if actionExecutor.hasHeldInputs {
                    sendOutboundAsync(.commandResult(
                        commandId: payload.commandId, status: .error,
                        detail: DesktopActionExecutorError.releaseRequired(.confirm).description, axSnapshot: nil
                    ))
                    return
                }
                let commandId = payload.commandId
                let action = resolvedTargetAction
                let bundleId = typingBundleId(for: action)
                let confirmTask = Task { @MainActor [weak self] in
                    guard let self, self.scopeRevision == revision else { return }
                    let approved = await self.awaitLocalSafetyConfirmation(
                        commandId: commandId,
                        action: action,
                        reason: reason,
                        in: displaySnapshot
                    )
                    guard self.scopeRevision == revision else { return }
                    if self.cancelledByServerCommandIDs.remove(commandId) != nil {
                        self.inFlightCommandTasks.removeValue(forKey: commandId)
                        return
                    }
                    guard !Task.isCancelled else {
                        self.inFlightCommandTasks.removeValue(forKey: commandId)
                        let (status, detail) = self.resolveInterruptionCommandStatus()
                        self.sendOutboundAsync(
                            .commandResult(
                                commandId: commandId,
                                status: status,
                                detail: detail,
                                axSnapshot: nil
                            )
                        )
                        return
                    }
                    if !approved {
                        self.inFlightCommandTasks.removeValue(forKey: commandId)
                        self.sendOutboundAsync(
                            .commandResult(
                                commandId: commandId,
                                status: .cancelledByUser,
                                detail: "Declined local confirmation: \(reason)",
                                axSnapshot: nil
                            )
                        )
                        return
                    }
                    if let detail = self.blockReasonAfterConfirmation(
                        action, approvedReason: reason, bundleId: bundleId, in: displaySnapshot
                    ) {
                        self.inFlightCommandTasks.removeValue(forKey: commandId)
                        self.sendOutboundAsync(.commandResult(
                            commandId: commandId, status: .blockedSafety, detail: detail, axSnapshot: nil
                        ))
                        return
                    }
                    await self.runMutatingControlAction(
                        commandId: commandId,
                        action: action,
                        in: displaySnapshot, basisFrameId: payload.basisFrameId,
                        documentCheck: payload.documentCheck, routine: routine
                    )
                }
                inFlightCommandTasks[commandId] = confirmTask

            case .allow:
                let commandId = payload.commandId
                let action = resolvedTargetAction
                let execTask = Task { @MainActor [weak self] in
                    guard let self, self.scopeRevision == revision else { return }
                    await self.runMutatingControlAction(
                        commandId: commandId,
                        action: action,
                        in: displaySnapshot, basisFrameId: payload.basisFrameId,
                        documentCheck: payload.documentCheck, routine: routine
                    )
                }
                inFlightCommandTasks[commandId] = execTask
            }
        }
    }

    // MARK: - Live typing and ink previews

    private func rejectStream(_ payload: CommandDispatchPayload, _ status: CommandResultStatus, _ detail: String) {
        completedStreamIDs.insert(payload.commandId)
        sendOutboundAsync(.commandResult(
            commandId: payload.commandId, status: status, detail: detail, axSnapshot: nil
        ))
    }

    private func interruptStream(_ status: CommandResultStatus, _ detail: String, fromServer: Bool = false) {
        guard let stream = activeStream, stream.interruption == nil else { return }
        let id = stream.begin.commandId
        completedStreamIDs.insert(id)
        if let task = stream.task {
            stream.interruption = (status, detail)
            task.cancel()
            stream.updates.continuation.finish()
            actionExecutor.emergencyReleaseAllHeldInputs()
            cursorPanel.resolveConfirmation(confirmId: "local_\(id)", approved: false)
        } else {
            activeStream = nil
            canvasWindows.cancelDrawing(Self.withFallbackAnnotationID(stream.begin.action, defaultID: id))
            if !fromServer { rejectStream(stream.begin, status, detail) }
        }
    }

    private func applyInkPreview(_ payload: CommandDispatchPayload, stream: ActiveStream) {
        let id = payload.commandId
        guard case let .ink(start) = stream.begin.action, case let .ink(ink) = payload.action,
              ink.canvasId == start.canvasId, ink.id == start.id, ink.tool == start.tool,
              ink.op == nil, ink.selectionEdit == nil,
              ![InkTool.eraser, .text1, .bg].contains(ink.tool)
        else {
            if activeStream != nil { interruptStream(.error, "Invalid ink delta.") }
            else { rejectStream(payload, .error, "Invalid ink preview.") }
            return
        }
        let withID = Self.withFallbackAnnotationID(payload.action, defaultID: id)
        let action = Self.unprojectAnnotationAction(withID, layout: stream.layout)
        do {
            let detail = try canvasWindows.apply(action, in: currentDisplayGeometry, op: payload.op)
            if action.canvasId == nil { ensureAnnotationOverlayVisible(for: action) }
            if payload.op == .ready {
                activeStream = nil
                sendOutboundAsync(.commandResult(commandId: id, status: .ok, detail: detail, axSnapshot: nil))
            } else {
                activeStream = stream
            }
        } catch {
            if activeStream != nil { interruptStream(.error, error.localizedDescription) }
            else { rejectStream(payload, .error, error.localizedDescription) }
        }
    }

    private func beginLiveTyping(_ stream: ActiveStream) {
        let begin = stream.begin
        guard case let .executeOnActiveDisplay(action) = Self.resolveControlActionInMultiDisplayLayout(
            begin.action, layout: stream.layout
        ), case let .type("", point, false, false) = action,
           point != nil || !launcherPanel.isKeyWindow,
           inFlightCommandTasks.isEmpty, !actionExecutor.hasHeldInputs,
           !installHardwareEventTap || AXIsProcessTrusted()
        else {
            rejectStream(begin, .error, "Invalid or overlapping typing command.")
            return
        }
        if inputMonitor.isInQuietPeriod() {
            rejectStream(begin, .skippedStale, "User input quiet period active")
            return
        }
        let display = currentDisplayGeometry
        guard permitsInput(action, in: display) else {
            rejectStream(begin, .blockedSafety, "Input outside selected application.")
            return
        }
        let decision = safetyEvaluator.evaluate(action: action, in: display)
        do {
            let target: LiveTypingTarget?
            if case .block = decision { target = nil }
            else { target = try actionExecutor.prepareLiveTyping(at: point, in: display) }
            _ = try checkKeyboardFocus(action, basis: begin.basisFrameId)
            if decision == .allow { target?.setBackgroundRouting(true, on: inputMonitor) }
            activeStream = stream
            stream.task = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.runLiveTyping(stream, point: point, in: display, target: target, decision: decision)
            }
        } catch DesktopActionExecutorError.targetOccluded {
            rejectStream(begin, .skippedStale, "target_occluded")
        } catch {
            rejectStream(begin, .error, String(describing: error))
        }
    }

    // A single consumer serializes key bursts without blocking frame, NACK or cancellation events.
    private func runLiveTyping(
        _ stream: ActiveStream, point: NormalizedPoint?, in display: DisplayGeometry,
        target: LiveTypingTarget?, decision: SafetyDecision
    ) async {
        let id = stream.begin.commandId
        var result: (CommandResultStatus, String?) = (.error, "Invalid typing delta.")
        var actionCompletedAtNtpMs: Int64?
        var gate = decision
        var literal = ""
        let sent = stream.sent
        let inputFocus = keyboardFocus.target
        launcherPanel.updateTaskAction(.type, commandId: id)
        defer {
            if activeStream === stream {
                target?.setBackgroundRouting(false, on: inputMonitor)
                activeStream = nil
                completedStreamIDs.insert(id)
                if let interruption = stream.interruption { result = interruption }
                if isSessionActive {
                    finishCursor(for: id, action: .type, status: result.0)
                    if result.0 == .ok { recordReceiptAction(id, .type(text: literal, point: point), focus: inputFocus) }
                    sendOutboundAsync(.commandResult(CommandResultPayload(
                        commandId: id, status: result.0, detail: result.1,
                        partialTypedText: result.0 == .ok ? nil : sent.withLock { $0 },
                        actionCompletedAtNtpMs: result.0 == .ok || result.1 == "target_occluded" ? actionCompletedAtNtpMs : nil
                    )))
                }
            }
        }
        for await update in stream.updates.stream {
            guard !Task.isCancelled,
                  case let .type(text, rawPoint, false, false) = update.action,
                  case let .type(_, original, _, _) = stream.begin.action,
                  rawPoint == original || (update.op == .delta && rawPoint == nil)
            else { return }
            let ready = update.op == .ready
            if ready {
                guard text.utf8.starts(with: literal.utf8) else { return }
                literal = text
            } else {
                guard !text.isEmpty, !text.unicodeScalars.contains(where: { $0.value < 32 }) else { return }
                literal += text
            }
            let action = DesktopAction.type(text: literal, point: point)
            guard permitsInput(action, in: display) else {
                result = (.blockedSafety, "Input outside selected application.")
                return
            }
            let current = safetyEvaluator.evaluate(action: action, in: display)
            if case .block = current { gate = current }
            if gate == .allow { gate = current }
            if ready && gate == .allow && text.unicodeScalars.contains(where: { $0.value < 32 }) {
                gate = .requireConfirm(reason: "Type text with control characters")
            }
            if gate != .allow {
                target?.setBackgroundRouting(false, on: inputMonitor)
                if !ready { continue }
            }
            if case let .block(reason) = gate {
                result = (.blockedSafety, reason)
                return
            }
            if case let .requireConfirm(reason) = gate, update.userConfirmed != true {
                let bundleId = typingBundleId(for: action)
                guard await awaitLocalSafetyConfirmation(
                    commandId: id, action: action, reason: "\(reason): \(literal)", in: display
                ), !Task.isCancelled else {
                    result = (.cancelledByUser, reason)
                    return
                }
                guard permitsInput(action, in: display) else {
                    result = (.blockedSafety, "Input outside selected application.")
                    return
                }
                if let detail = blockReasonAfterConfirmation(
                    action, approvedReason: reason, bundleId: bundleId, in: display
                ) {
                    result = (.blockedSafety, detail)
                    return
                }
            }
            let sentBytes = sent.withLock { $0.utf8.count }
            let suffix = String(decoding: literal.utf8.dropFirst(sentBytes), as: UTF8.self)
            do {
                if !suffix.isEmpty {
                    if sentBytes == 0 || target == nil {
                        _ = try checkKeyboardFocus(action, basis: stream.begin.basisFrameId)
                    }
                    if gate != .allow { target?.setBackgroundRouting(true, on: inputMonitor) }
                    try await DesktopActionExecutor.$requiredTarget.withValue(scopedInputTarget) {
                        try await actionExecutor.executeLiveTyping(
                            suffix, point: sentBytes == 0 ? point : nil, target: target, in: display,
                            didType: { character in sent.withLock { $0.append(character) } }
                        ) { [weak self] position, angle, pressed in
                            guard let self else { return }
                            self.cursorCommandID = id
                            self.lastModelCursorCGPoint = position
                            self.ensureCursorPanelVisible()
                            self.cursorPanel.updateCursor(cgPoint: position, angleDegrees: angle, isPressed: pressed)
                            self.syncModelCursorForCurrentDisplay(display)
                        }
                    }
                    actionCompletedAtNtpMs = Self.currentNtpMilliseconds()
                    invalidatedFrameId = screenCapturer.invalidatePendingFrames()
                }
                if ready {
                    result = (.ok, nil)
                    requestFreshFrame()
                    return
                }
            } catch is CancellationError {
                result = resolveInterruptionCommandStatus()
                return
            } catch DesktopActionExecutorError.cancelledByInterruption {
                result = resolveInterruptionCommandStatus()
                return
            } catch DesktopActionExecutorError.targetOccluded {
                result = (.skippedStale, "target_occluded")
                actionCompletedAtNtpMs = Self.currentNtpMilliseconds()
                await refreshAfterWindowChange()
                return
            } catch let issue as AXWindowInspector.ClickIssue {
                result = (.error, clickFeedback(issue, in: display))
                return
            } catch {
                result = (.error, String(describing: error))
                return
            }
        }
    }

    // MARK: - Control Action Execution & Local Confirmation Helpers

    private func clearReceiptTarget(keepLauncherReceipt: Bool = false) {
        receiptInspectionID = nil
        receiptAction = nil
        receiptTarget = nil
        if !keepLauncherReceipt || receiptWindow != nil { annotationOverlay.dismissTaskReceipt() }
        receiptWindow = nil
    }

    private func recordReceiptAction(_ id: String, _ action: DesktopAction, focus: FrameFocus?, verifiedFieldID: Int? = nil) {
        guard let goal = activeTaskDescription else { return }
        let previous = receiptTarget
        receiptTarget = nil
        func windowID() -> CGWindowID? { focus?.windowID ?? referenceWindow()?.id }
        switch action {
        case let .type(text, point, enter, _) where ReceiptTarget.isRename(goal) && ReceiptTarget.requestedValue(text, in: goal, rename: true):
            var item = point == nil ? focus?.fieldID : verifiedFieldID
            if enter {
                guard case let .renameItem(element, title) = previous?.evidence, text != title else { return }
                item = element
            }
            receiptAction = (id, point.map { CoordinateMapper.toScreenPoint($0, in: currentDisplayGeometry) }, text, item, windowID())
        case let .type(text, point, false, _) where ReceiptTarget.requestedValue(text, in: goal):
            let location = point.map { CoordinateMapper.toScreenPoint($0, in: currentDisplayGeometry) }
            receiptAction = (id, location, text, point == nil ? focus?.fieldID : verifiedFieldID, windowID())
            if let previous, case let .searchField(fieldID) = previous.evidence, fieldID == verifiedFieldID,
               let location, previous.anchor.contains(location) {
                receiptTarget = ReceiptTarget(anchor: previous.anchor, evidence: .confirmed(
                    id: id, summary: "已填写，尚未提交", label: "已填入\n未提交"
                ))
            }
        case let .click(point, .left, _):
            receiptAction = (id, CoordinateMapper.toScreenPoint(point, in: currentDisplayGeometry), nil, nil, windowID())
        default: break
        }
    }

    private func receiptAnchor(for commandID: String, in geometry: DisplayGeometry) -> CGRect? {
        guard let target = receiptTarget, target.commandID == commandID,
              let binding = receiptWindow, binding.displayID == geometry.id else { return nil }
        guard let window = binding.window, let current = referenceWindow(), current == window else { return nil }
        if let action = receiptAction, action.id == commandID, action.windowID != current.id { return nil }
        if let scoped = captureScope.target {
            guard scoped.bundleIdentifier == binding.owner, scoped.pid == foregroundPID(),
                  scoped.pid == current.pid, scoped.windowID == current.id else { return nil }
        } else if frontmostBundleId() != binding.owner { return nil }
        return OverlayCoordinateSpace.cgRectToOverlayLocal(target.anchor, in: geometry)
    }

    private func presentReceipt(_ receipt: TaskReceipt) {
        defer {
            receiptAction = nil
            receiptTarget = nil
            if annotationOverlay.taskReceiptAnchor == nil { receiptWindow = nil }
        }
        let display = currentDisplayGeometry
        let obstacles = launcherAndConfirmationRects
        if receipt.kind == .success || receipt.kind == .info, let id = receipt.commandId,
           let label = receiptTarget?.label(for: receipt.text), let anchor = receiptAnchor(for: id, in: display) {
            annotationOverlay.showTaskReceipt(
                TaskReceipt(kind: receipt.kind, text: label, commandId: id), anchor: anchor,
                avoiding: obstacles.map { OverlayCoordinateSpace.cgRectToOverlayLocal($0, in: display) }
            )
        }
        if annotationOverlay.taskReceiptAnchor == nil, launcherPanel.isVisible, !launcherPanel.ignoresMouseEvents,
           let area = launcherPanel.screenAreas().first(where: { $0.frame.contains(launcherPanel.orbCenter) }) {
            receiptWindow = nil
            let height = NSScreen.screens.first?.frame.maxY ?? CGDisplayBounds(CGMainDisplayID()).height
            annotationOverlay.showLauncherReceipt(receipt, near: launcherPanel.frame, visibleFrame: area.visibleFrame,
                avoiding: obstacles.map { OverlayCoordinateSpace.cgRectToAppKitGlobal($0, primaryScreenHeight: height) })
        }
        if annotationOverlay.taskReceiptAnchor != nil && !annotationOverlay.isVisible {
            annotationOverlay.orderFrontRegardless()
            refreshExcludedWindowsIfNeeded()
            refreshFocusRouting()
        }
    }

    private func typingBundleId(for action: DesktopAction) -> String? {
        guard case .type(_, nil, _, _) = action else { return nil }
        return frontmostBundleId()
    }

    private func blockReasonAfterConfirmation(
        _ action: DesktopAction, approvedReason: String, bundleId: String?, in display: DisplayGeometry
    ) -> String? {
        switch safetyEvaluator.evaluate(action: action, in: display) {
        case let .block(reason):
            return reason
        case let .requireConfirm(reason) where action.kind == .type && reason != approvedReason:
            return "Typing risk changed during confirmation: \(reason)"
        default:
            return typingBundleId(for: action) == bundleId ? nil : "Typing application changed during confirmation"
        }
    }

    private func awaitLocalSafetyConfirmation(
        commandId: String,
        action: DesktopAction,
        reason: String,
        in display: DisplayGeometry
    ) async -> Bool {
        if isCompanion { return true }
        ensureCursorPanelVisible()
        let fallbackCenter = CGPoint(
            x: display.originX + display.widthPoints * 0.5,
            y: display.originY + display.heightPoints * 0.5
        )
        let anchorPoint = SafetyGuard.targetScreenPoints(for: action, in: display).first
            ?? (cursorPanel.currentCursorCGPoint == .zero ? fallbackCenter : cursorPanel.currentCursorCGPoint)
        let localConfirmId = "local_\(commandId)"
        let timeoutMs = self.localConfirmTimeoutMs

        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                cursorPanel.presentConfirmation(
                    confirmId: localConfirmId,
                    cgPoint: anchorPoint,
                    title: reason,
                    timeoutMs: timeoutMs
                ) { [weak self] approved in
                    self?.syncConfirmationGateWithCursorPanel()
                    continuation.resume(returning: approved)
                }
                syncConfirmationGateWithCursorPanel()
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.cursorPanel.resolveConfirmation(confirmId: localConfirmId, approved: false)
                self.syncConfirmationGateWithCursorPanel()
            }
        }
    }

    private func resolveInterruptionCommandStatus() -> (CommandResultStatus, String) {
        let lastScope = lastInterruptionScopeLock.withLock { $0 }
        switch lastScope {
        case .pointer, .keyboard, .click:
            return (.skippedStale, "Interrupted by user \(lastScope!.rawValue) input; awaiting fresh frame")
        case .escape, nil:
            return (.cancelledByUser, "Interrupted by user input")
        }
    }

    private func clickFeedback(_ issue: AXWindowInspector.ClickIssue, in display: DisplayGeometry) -> String {
        switch issue {
        case .disabled: return "target_disabled"
        case let .nearby(target):
            let point = compositeNormalizedModelCursorPoint(for: target, in: display)
            return "target_nearby \(point.x) \(point.y)"
        }
    }

    private var scopedInputTarget: (pid: pid_t, windowID: CGWindowID?)? {
        captureScope.target.map { ($0.pid, $0.windowID) }
    }

    private func permitsInput(_ action: DesktopAction, in display: DisplayGeometry, routine: RoutineTarget? = nil) -> Bool {
        guard captureScope != .desktop || routine != nil else { return true }
        guard action.kind != .authorizeOpen, validScope(for: display),
              let pid = foregroundPID(), captureScope == .desktop || captureScope.target?.pid == pid,
              routine == nil || (routine?.pid == pid && routine?.bundle == frontmostBundleId()) else { return false }
        if routine?.navigation == true {
            guard captureScope == .desktop, !launcherPanel.isKeyWindow, case let .hotkey(keys, nil) = action else { return false }
            let chord = keys.joined(separator: "+").lowercased()
                .replacing(/command|meta|⌘/, with: "cmd").replacingOccurrences(of: "control", with: "ctrl")
            return chord.wholeMatch(of: /(?:cmd|ctrl)\+(?:shift\+)?(?:tab|\u{60})|cmd\+o|switchapp|nextwindow/) != nil
        }
        switch action {
        case let .hotkey(keys, _),
             let .hold(_, _, keys) where !keys.isEmpty:
            guard !launcherPanel.isKeyWindow, Self.permitsEditingKeys(keys) else { return false }
        default: break
        }
        let points = SafetyGuard.targetScreenPoints(for: action, in: display)
        return points.allSatisfy { isTopmost(pid, $0, captureScope.target?.windowID) }
    }

    private static func permitsEditingKeys(_ keys: [String]) -> Bool {
        guard let (modifiers, primary) = try? DesktopActionExecutor.resolveHotkeyKeys(keys) else { return false }
        let flags = modifiers.compactMap(\.modifierFlag)
        let allowed: [String]
        if flags.contains(.maskCommand) {
            guard !flags.contains(.maskControl) else { return false }
            allowed = ["a", "b", "c", "e", "f", "g", "i", "k", "l", "p", "r", "s", "t", "u", "v", "x", "y", "z",
                       "[", "]", "-", "=", "0", "Left", "Right", "Up", "Down", "Backspace", "Enter"]
        } else if flags.contains(.maskControl) {
            allowed = ["a", "b", "c", "d", "e", "f", "h", "k", "n", "p", "u", "v", "w", "x", "y", "z", "Tab"]
        } else {
            let functionKeys = (1...12).compactMap { KeyCodeMapper.resolve("F\($0)")?.keyCode }
            return primary.allSatisfy {
                !functionKeys.contains($0.keyCode) && !(flags.contains(.maskAlternate) && $0.keyCode == KeyCodeMapper.spaceKeyCode)
            }
        }
        let codes = allowed.compactMap { KeyCodeMapper.resolve($0)?.keyCode }
        return primary.allSatisfy { $0.unicodeFallback == nil && codes.contains($0.keyCode) }
    }

    private func checkKeyboardFocus(_ action: DesktopAction, basis: Int) throws -> DesktopActionExecutor.KeyboardFocus? {
        switch action {
        case .type(_, nil, _, _), .hotkey: break
        default: return nil
        }
        guard basis >= keyboardFocus.since else { throw DesktopActionExecutorError.targetOccluded }
        let observed = keyboardFocus.target
        if let observed {
            guard observed.pid == foregroundPID(),
                  observed.fieldID == nil || observed.fieldID == focusedFieldID(observed.pid)
            else { throw DesktopActionExecutorError.targetOccluded }
        }
        if let selected = captureScope.target {
            guard observed?.windowID == nil || observed?.windowID == selected.windowID,
                  referenceWindow()?.id == selected.windowID else { throw DesktopActionExecutorError.targetOccluded }
            if observed?.fieldID == nil {
                return (selected.pid, nil, { self.referenceWindow()?.id == selected.windowID })
            }
        } else if let window = observed?.windowID, referenceWindow()?.id != window {
            throw DesktopActionExecutorError.targetOccluded
        }
        return observed.map { ($0.pid, $0.fieldID, nil) }
    }

    private func runMutatingControlAction(
        commandId: String,
        action: DesktopAction,
        in display: DisplayGeometry,
        basisFrameId: Int,
        documentCheck: DocumentCheck? = nil,
        routine: RoutineTarget? = nil
    ) async {
        guard action.kind == .release || permitsInput(action, in: display, routine: routine) else {
            inFlightCommandTasks.removeValue(forKey: commandId)
            sendOutboundAsync(.commandResult(commandId: commandId, status: .blockedSafety))
            return
        }
        let revision = scopeRevision
        let promptId = pendingText?.prompt.id
        let inputFocus = keyboardFocus.target
        if case .type(_, nil, _, _) = action, launcherPanel.isKeyWindow {
            inFlightCommandTasks.removeValue(forKey: commandId)
            sendOutboundAsync(.commandResult(
                commandId: commandId, status: .error,
                detail: "Specify the target field while the launcher has focus.", axSnapshot: nil
            ))
            return
        }
        launcherPanel.updateTaskAction(action.kind, commandId: commandId)
        // Navigation must start in the checked app, but the system shortcut intentionally leaves it.
        let pinned = routine?.navigation == true ? nil : routine
        if let pinned { activeRoutinePID = pinned.pid }
        defer { if pinned != nil { activeRoutinePID = nil } }
        var actionCompletedAtNtpMs: Int64?
        let status: CommandResultStatus
        let detail: String?
        let readback = action.kind == .type && receiptTarget != nil ? OSAllocatedUnfairLock<Int?>(initialState: nil) : nil

        do {
            // The gateway opens the application only after receiving an approved result.
            if action.kind != .authorizeOpen {
                if action.kind != .release && action.kind != .wait {
                    ensureCursorPanelVisible()
                }
                let target = scopedInputTarget ?? pinned?.pid.map { (pid: $0, windowID: nil) }
                var document: (pid: pid_t, fieldID: Int)?
                if let documentCheck, case let .type(text, _, _, _) = action {
                    guard let pid = foregroundPID(), let ref = documentCheck.expectedRef,
                          let current = documentInspector(pid, target?.windowID, nil, display),
                          current.observation.ref == ref, current.observation.bodyFocused else {
                        throw DesktopActionExecutorError.targetOccluded
                    }
                    document = (pid, current.fieldID)
                    documentWrite = current.offset.map { (commandId, lastRecordedFrameId, (ref, $0, text)) }
                }
                let focus = try checkKeyboardFocus(action, basis: basisFrameId)
                    ?? (routine?.navigation == true ? routine?.pid.map { ($0, nil, nil) } : nil)
                try await DesktopActionExecutor.$keyboardFocus.withValue(focus) {
                 try await DesktopActionExecutor.$requiredDocument.withValue(document) {
                  try await DesktopActionExecutor.$verifiedFieldID.withValue(readback) {
                   try await DesktopActionExecutor.$requiredTarget.withValue(target) {
                    try await actionExecutor.execute(action, in: display) { [weak self] point, angle, isPressed in
                        guard let self else { return }
                        self.cursorCommandID = commandId
                        self.lastModelCursorCGPoint = point
                        self.cursorPanel.updateCursor(
                            cgPoint: point,
                            angleDegrees: angle,
                            isPressed: isPressed
                        )
                        let normalizedCursor = self.compositeNormalizedModelCursorPoint(for: point, in: display)
                        self.screenCapturer.updateModelCursorNormalizedPosition(normalizedCursor)
                    }
                   }
                  }
                 }
                }
                actionCompletedAtNtpMs = Self.currentNtpMilliseconds()
                if action.kind != .move && action.kind != .wait {
                    invalidatedFrameId = screenCapturer.invalidatePendingFrames()
                }
            }
            if Task.isCancelled {
                (status, detail) = resolveInterruptionCommandStatus()
            } else {
                status = .ok
                detail = nil
            }
        } catch DesktopActionExecutorError.cancelledByInterruption {
            (status, detail) = resolveInterruptionCommandStatus()
        } catch DesktopActionExecutorError.targetOccluded {
            (status, detail) = (.skippedStale, "target_occluded")
            actionCompletedAtNtpMs = Self.currentNtpMilliseconds()
            await refreshAfterWindowChange()
        } catch is CancellationError {
            (status, detail) = resolveInterruptionCommandStatus()
        } catch let issue as AXWindowInspector.ClickIssue {
            status = .error
            detail = clickFeedback(issue, in: display)
        } catch {
            actionExecutor.emergencyReleaseAllHeldInputs()
            status = .error
            detail = String(describing: error)
        }

        guard revision == scopeRevision else { return }
        inFlightCommandTasks.removeValue(forKey: commandId)
        if cancelledByServerCommandIDs.remove(commandId) != nil {
            return
        }
        guard isSessionActive else { return }
        finishCursor(for: commandId, action: action.kind, status: status)
        if status == .ok && (action.kind == .type || action.kind == .click) {
            recordReceiptAction(commandId, action, focus: inputFocus, verifiedFieldID: readback?.withLock { $0 })
        }
        if status == .ok, case let .authorizeOpen(name) = action {
            // A failed open has no completion notice. Allow the gateway's 5s timeout plus transit.
            authorizedOpens.removeAll { $0.deadline <= .now }
            authorizedOpens.append((commandId, name, .now + .seconds(6)))
        }
        sendOutboundAsync(.commandResult(CommandResultPayload(
            commandId: commandId, status: status, detail: detail,
            actionCompletedAtNtpMs: status == .ok || detail == "target_occluded" ? actionCompletedAtNtpMs : nil
        )))

        if status == .ok && action.kind != .authorizeOpen {
            if action.kind == .scroll || action.kind == .hotkey {
                if activeTaskDescription == nil, taskView?.isActive != true,
                   let pendingText, pendingText.writing, pendingText.prompt.id == promptId {
                    self.pendingText = nil
                }
                launcherPanel.pulseShortcut()
            }
            let continuation = self.eventContinuation
            let settleMs: Int
            switch action {
            case .move:
                settleMs = 90
            default:
                // Give macOS menus, sheets, browser tabs, and text fields ~220ms to finish painting
                // so the CUA model sees the settled UI state and its newly composited AI cursor.
                settleMs = 220
            }
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(settleMs), clock: .continuous)
                guard let self, self.isSessionActive, self.scopeRevision == revision else { return }
                if let fresh = await self.screenCapturer.captureNow() {
                    continuation?.yield(.capturedFrame(fresh))
                }
            }
        }
    }

    private func cancelAllInFlightCommandTasks(except preservedID: String? = nil, keepVisibleReceipt: Bool = false) {
        cursorCommandID = nil
        cursorPanel.dismissCursor()
        if !keepVisibleReceipt { clearReceiptTarget() }
        authorizedOpens.removeAll()
        interruptStream(.cancelledByUser, "Interrupted preview.")
        for (commandId, task) in inFlightCommandTasks where commandId != preservedID {
            inFlightCommandTasks.removeValue(forKey: commandId)
            task.cancel()
            cursorPanel.resolveConfirmation(
                confirmId: "local_\(commandId)",
                approved: false
            )
        }
        syncConfirmationGateWithCursorPanel()
    }

    // MARK: - Multi-Display Thumbnail Peek & Composite Coordinate Projection

    private enum MultiDisplayActionResolution {
        case executeOnActiveDisplay(DesktopAction)
        case thumbnailPeek(displayID: UInt32)
        case thumbnailPreparation
        case stripBackgroundRejected
    }

    private static func resolveControlActionInMultiDisplayLayout(
        _ action: DesktopAction,
        layout: MultiDisplayLayout?
    ) -> MultiDisplayActionResolution {
        guard let layout, layout.isMultiDisplay else {
            return .executeOnActiveDisplay(action)
        }

        switch action {
        case let .click(point, button, clickCount):
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(
                    .click(point: localNormalized, button: button, clickCount: clickCount)
                )
            case let .thumbnail(displayID, _):
                if button == .left && (clickCount ?? 1) == 1 {
                    return .thumbnailPeek(displayID: displayID)
                }
                return .stripBackgroundRejected
            case .stripBackground:
                return .stripBackgroundRejected
            }

        case let .doubleClick(point):
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(.doubleClick(point: localNormalized))
            case let .thumbnail(displayID, _):
                return .thumbnailPeek(displayID: displayID)
            case .stripBackground:
                return .stripBackgroundRejected
            }

        case let .rightClick(point):
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(.rightClick(point: localNormalized))
            case .thumbnail, .stripBackground:
                return .stripBackgroundRejected
            }

        case let .move(point, preset):
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(.move(point: localNormalized, preset: preset))
            case .thumbnail:
                return .thumbnailPreparation
            case .stripBackground:
                return .stripBackgroundRejected
            }

        case let .scroll(point, deltaX, deltaY):
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(
                    .scroll(point: localNormalized, deltaX: deltaX, deltaY: deltaY)
                )
            case .thumbnail, .stripBackground:
                return .stripBackgroundRejected
            }

        case let .drag(from, to, waypoints):
            guard case let .largeView(localFrom) = layout.classifyNormalizedPoint(from),
                  case let .largeView(localTo) = layout.classifyNormalizedPoint(to)
            else {
                return .stripBackgroundRejected
            }
            let localWaypoints = waypoints?.compactMap { point -> NormalizedPoint? in
                guard case let .largeView(local) = layout.classifyNormalizedPoint(point) else { return nil }
                return local
            }
            guard localWaypoints?.count == waypoints?.count else { return .stripBackgroundRejected }
            return .executeOnActiveDisplay(
                .drag(from: localFrom, to: localTo, waypoints: localWaypoints)
            )

        case let .hold(point, button, keys):
            guard case let .largeView(localPoint) = layout.classifyNormalizedPoint(point) else {
                return .stripBackgroundRejected
            }
            return .executeOnActiveDisplay(.hold(point: localPoint, button: button, keys: keys))

        case let .type(text, point, pressEnter, clearFirst):
            guard let point else {
                return .executeOnActiveDisplay(action)
            }
            switch layout.classifyNormalizedPoint(point) {
            case let .largeView(localNormalized):
                return .executeOnActiveDisplay(
                    .type(
                        text: text,
                        point: localNormalized,
                        pressEnter: pressEnter,
                        clearFirst: clearFirst
                    )
                )
            case .thumbnail, .stripBackground:
                return .stripBackgroundRejected
            }

        case .hotkey, .authorizeOpen, .release, .angle, .wait, .inspect, .confirm, .ink, .shape, .platter, .label, .clearAnnotations, .canvas, .canvasList:
            return .executeOnActiveDisplay(action)
        }
    }

    private static func unprojectAnnotationAction(
        _ action: DesktopAction,
        layout: MultiDisplayLayout?
    ) -> DesktopAction {
        guard let layout, layout.isMultiDisplay else {
            return action
        }

        switch action {
        case let .canvas(operation, id, title, rect):
            return .canvas(action: operation, canvasId: id, title: title, rect: rect.map(layout.projectCompositeRectToActiveDisplayLocal))
        case _ where action.canvasId != nil:
            return action

        case var .ink(ink):
            ink.points = ink.points.map(layout.projectCompositePointToActiveDisplayLocal)
            ink.pasteAt = ink.pasteAt.map(layout.projectCompositePointToActiveDisplayLocal)
            return .ink(ink)

        case var .shape(shape):
            shape.rect = shape.rect.map(layout.projectCompositeRectToActiveDisplayLocal)
            shape.points = shape.points?.map(layout.projectCompositePointToActiveDisplayLocal)
            shape.center = shape.center.map(layout.projectCompositePointToActiveDisplayLocal)
            return .shape(shape)

        case let .platter(id, rect, title, body, tintHex, cornerRadius, _):
            return .platter(
                id: id,
                rect: layout.projectCompositeRectToActiveDisplayLocal(rect),
                title: title,
                body: body,
                tintHex: tintHex,
                cornerRadius: cornerRadius
            )

        case let .label(id, point, text, style, colorHex, emphasized, backgroundHex, _):
            return .label(
                id: id,
                point: layout.projectCompositePointToActiveDisplayLocal(point),
                text: text,
                style: style,
                colorHex: colorHex,
                emphasized: emphasized,
                backgroundHex: backgroundHex
            )

        default:
            return action
        }
    }

    public func compositeNormalizedModelCursorPoint(
        for screenPoint: CGPoint,
        in display: DisplayGeometry? = nil
    ) -> NormalizedPoint {
        let targetDisplay = display ?? currentDisplayGeometry
        if let layout = currentMultiDisplayLayout {
            if layout.activeDisplay.id == targetDisplay.id {
                return layout.activeDisplayCGPointToCompositeNormalized(screenPoint)
            }
            if layout.isMultiDisplay {
                let rebound = MultiDisplayLayout(
                    displays: layout.orderedDisplays,
                    activeDisplayID: targetDisplay.id,
                    mouseDisplayID: layout.mouseDisplayID,
                    isPeekingDisplay: layout.isPeekingDisplay
                )
                return rebound.activeDisplayCGPointToCompositeNormalized(screenPoint)
            }
        }
        return CoordinateMapper.toNormalizedPoint(screenPoint, in: targetDisplay)
    }

    private func syncModelCursorForCurrentDisplay(_ display: DisplayGeometry? = nil) {
        guard let cursorPt = lastModelCursorCGPoint else {
            return
        }
        let target = display ?? currentDisplayGeometry
        let activeRect = CGRect(
            x: target.originX,
            y: target.originY,
            width: target.widthPoints,
            height: target.heightPoints
        )
        if activeRect.contains(cursorPt) {
            let projected = compositeNormalizedModelCursorPoint(for: cursorPt, in: target)
            screenCapturer.updateModelCursorNormalizedPosition(projected)
        } else {
            // Cursor rests on another display while peeking -> do not paint phantom cursor on peeked display
            screenCapturer.updateModelCursorNormalizedPosition(nil)
        }
    }

    private func bufferPeekFrame(_ frame: CapturedScreenFrame) {
        guard let peek = pendingThumbnailPeek, peek.frame == nil,
              frame.displayGeneration > currentDisplayGeneration,
              frame.geometry.id == peek.displayID,
              (frame.activeDisplayId ?? frame.geometry.id) == peek.displayID,
              frame.isPeekingDisplay != false
        else { return }
        pendingThumbnailPeek?.frame = frame
    }

    private func performThumbnailPeek(commandId: String, targetDisplayID: UInt32) async {
        guard captureScope == .desktop, pendingThumbnailPeek == nil else {
            sendOutboundAsync(.commandResult(
                commandId: commandId, status: .error, detail: "Display switch in progress.", axSnapshot: nil
            ))
            return
        }
        pendingThumbnailPeek = (targetDisplayID, nil)
        defer { pendingThumbnailPeek = nil }
        let target = currentMultiDisplayLayout?.orderedDisplays.first { $0.id == targetDisplayID }
        syncModelCursorForCurrentDisplay(target)
        let freshFrame = await screenCapturer.switchActiveDisplay(
            displayID: targetDisplayID,
            isPeeking: true
        )

        if cancelledByServerCommandIDs.remove(commandId) != nil || Task.isCancelled || !isSessionActive {
            syncModelCursorForCurrentDisplay()
            return
        }

        if let freshFrame, canIngestCapturedFrame(freshFrame) {
            bufferPeekFrame(freshFrame)
        }
        guard let frame = pendingThumbnailPeek?.frame else {
            syncModelCursorForCurrentDisplay()
            sendOutboundAsync(.commandResult(
                commandId: commandId,
                status: .error,
                detail: "Could not capture display \(targetDisplayID).",
                axSnapshot: nil
            ))
            return
        }
        await ingestCapturedFrameNow(frame, peekCommandId: commandId)
    }

    // MARK: - Outbound FIFO Serialization & Panel Visibility

    private func sendOutboundAsync(_ envelope: ClientEnvelope, geometry: DisplayGeometry? = nil, prompt: TypedPrompt? = nil) {
        guard isSessionActive, activeTransport != nil else { return }
        outboundQueue.append((envelope, geometry, prompt))
        ensureOutboundDrainRunning()
    }

    private func ensureOutboundDrainRunning() {
        guard outboundDrainTask == nil else { return }
        let revision = scopeRevision
        outboundDrainTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if revision == self.scopeRevision { self.outboundDrainTask = nil } }
            while !Task.isCancelled, revision == self.scopeRevision, !self.outboundQueue.isEmpty {
                let (queued, geometry, prompt) = self.outboundQueue.removeFirst()
                if let prompt, prompt.revision != self.startupRevision { continue }
                var next = queued
                if let geometry, !self.validScope(for: geometry) { continue }
                guard let transport = self.activeTransport else {
                    self.outboundQueue.removeAll()
                    break
                }
                if var frame = next.mediaFrameValue {
                    frame.sentAtNtpMs = Self.currentNtpMilliseconds()
                    next = .mediaFramePayload(frame)
                }
                if let prompt, prompt.id == self.pendingText?.prompt.id { self.pendingText?.writing = true }
                do {
                    try await transport.send(next)
                } catch {
                    if case .memoryControl = next, revision == self.scopeRevision, !Task.isCancelled {
                        self.launcherPanel.receiveMemory(deleted: nil)
                        continue
                    }
                    guard let prompt, revision == self.scopeRevision, !Task.isCancelled,
                          prompt.id == self.pendingText?.prompt.id, prompt.revision == self.startupRevision else { continue }
                    self.statusMessage = "Send failed: \(error.localizedDescription)"
                    self.reportDeliveryFailure(prompt, unsent: error is WebSocketTransportError || error is EncodingError,
                                               stage: LauncherPresentation.label("发送失败", "Send failed"))
                }
            }
        }
    }

    private func finishCursor(for commandID: String, action: DesktopActionKind, status: CommandResultStatus) {
        if status == .ok && action != .authorizeOpen { launcherPanel.completeTaskAction(commandID) }
        guard cursorCommandID == commandID else { return }
        cursorCommandID = nil
        guard status == .ok else {
            cursorPanel.dismissCursor()
            return
        }
        // Explicit pointing, orientation and held input stay in place.
        guard action != .move, action != .angle, action != .hold else { return }
        let visible = launcherPanel.isVisible && !launcherPanel.ignoresMouseEvents && !launcherPanel.orbView.isHidden
        cursorPanel.returnCursor(to: visible ? launcherPanel.orbCenter : nil,
                                 in: launcherPanel.screen?.frame ?? .zero, reduceMotion: launcherPanel.reduceMotion())
    }

    private func ensureCursorPanelVisible() {
        if !cursorPanel.isVisible {
            cursorPanel.orderFrontRegardless()
            refreshExcludedWindowsIfNeeded()
        }
    }

    private func ensureAnnotationOverlayVisible(for action: DesktopAction) {
        if case .clearAnnotations = action {
            return
        }
        if !annotationOverlay.isVisible {
            annotationOverlay.attachToDisplay(currentDisplayGeometry)
            annotationOverlay.orderFrontRegardless()
            refreshExcludedWindowsIfNeeded()
        }
    }

    private func wireLauncherCallbacks() {
        launcherPanel.onPromptFocus = { [weak self] in
            guard let self, let sample = self.sampleUserReference() else { return }
            // A click on the editor should retain the last desktop landing from this window.
            if sample.point != nil || self.editorReference?.window.id != sample.window.id {
                self.editorReference = sample
            }
        }
        permissionGuide.onWindowsChanged = { [weak self] in self?.refreshExcludedWindowsIfNeeded() }
        launcherPanel.onSetSingleAppMode = { [weak self] enabled in self?.setSingleAppMode(enabled) }
        launcherPanel.onToggleScreenRecordingVisibility = { [weak self] in self?.toggleScreenRecordingVisibility() }
        launcherPanel.onSubmitPrompt = { [weak self] text in
            self?.submitTextPrompt(text)
        }
        launcherPanel.onToggleMicrophone = { [weak self] in
            self?.toggleMicrophone()
        }
        launcherPanel.onTaskControl = { [weak self] in self?.sendTaskControl($0) }
        launcherPanel.onEndSharing = { [weak self] in
            Task { await self?.stopSession() }
        }
        launcherPanel.onEmergencyStop = { [weak self] in
            self?.emergencyStop()
        }
        launcherPanel.onDismissTaskReceipt = { [weak self] in self?.clearReceiptTarget() }
        annotationOverlay.onClearAll = { [weak self] in self?.clearReceiptTarget() }
        composerFlight.onMotionInterrupted = { [weak self] name in
            self?.cursorPanel.cancelReturn()
            if name == NSApplication.didChangeScreenParametersNotification { self?.clearReceiptTarget() }
        }
        launcherPanel.onWindowVisibilityChanged = { [weak self] in
            if let self, !self.launcherPanel.isVisible {
                self.cursorPanel.cancelReturn()
                if self.receiptWindow == nil { self.annotationOverlay.dismissTaskReceipt() }
            }
            self?.refreshExcludedWindowsIfNeeded()
            self?.refreshFocusRouting()
        }
        canvasWindows.onWindowsChanged = { [weak self] in
            self?.refreshExcludedWindowsIfNeeded()
            self?.refreshFocusRouting()
        }
        annotationOverlay.onDismissHitRectsChanged = { [weak self] in
            self?.refreshFocusRouting()
        }
    }

    // MARK: - Annotation ID Helpers

    internal static func withFallbackAnnotationID(
        _ action: DesktopAction,
        defaultID: String
    ) -> DesktopAction {
        switch action {
        case var .ink(ink):
            if ink.id?.isEmpty != false { ink.id = defaultID }
            return .ink(ink)

        case var .shape(shape):
            if shape.id?.isEmpty != false { shape.id = defaultID }
            return .shape(shape)

        case let .platter(id, rect, title, body, tintHex, cornerRadius, canvasId):
            return .platter(
                id: id?.isEmpty == false ? id : defaultID, rect: rect, title: title, body: body,
                tintHex: tintHex, cornerRadius: cornerRadius, canvasId: canvasId
            )

        case let .label(id, point, text, style, colorHex, emphasized, backgroundHex, canvasId):
            return .label(
                id: id?.isEmpty == false ? id : defaultID, point: point, text: text, style: style,
                colorHex: colorHex, emphasized: emphasized, backgroundHex: backgroundHex, canvasId: canvasId
            )

        default:
            return action
        }
    }

    // MARK: - Configuration & Display Helpers

    public static func resolveConfiguredGatewayURL(localURL: URL? = nil) -> URL {
        if let raw = ProcessInfo.processInfo.environment["SKYPILOT_GATEWAY_URL"],
           let parsed = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
           parsed.scheme != nil {
            return parsed
        }
        return localURL ?? defaultGatewayURL
    }

    public static func resolveMainDisplayGeometry() -> DisplayGeometry {
        let mainID = CGMainDisplayID()
        let bounds = CGDisplayBounds(mainID)
        let widthPoints = (bounds.width.isFinite && bounds.width > 0) ? Double(bounds.width) : 1440.0
        let heightPoints = (bounds.height.isFinite && bounds.height > 0) ? Double(bounds.height) : 900.0
        let originX = bounds.origin.x.isFinite ? Double(bounds.origin.x) : 0.0
        let originY = bounds.origin.y.isFinite ? Double(bounds.origin.y) : 0.0

        var scaleFactor = Double(NSScreen.main?.backingScaleFactor ?? 2.0)
        if !scaleFactor.isFinite || scaleFactor <= 0 {
            scaleFactor = 2.0
        }

        return DisplayGeometry(
            id: mainID,
            originX: originX,
            originY: originY,
            widthPoints: widthPoints,
            heightPoints: heightPoints,
            scaleFactor: scaleFactor
        )
    }

    nonisolated private static func currentNtpMilliseconds() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }
}
