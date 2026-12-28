import Foundation
import SkyPilotProtocol

struct LauncherPresentation {
    static let titleDelay: Duration = .milliseconds(180)
    static let inputLimit = 8_192

    enum Microphone { case off, connecting, listening }
    enum Notice {
        case none, connecting, connectingLive, warning, microphoneFailure, unsent, sendFailure

        var isConnecting: Bool { self == .connecting || self == .connectingLive }
        var isDeliveryFailure: Bool { self == .unsent || self == .sendFailure }
        var isWarning: Bool { self == .warning || self == .microphoneFailure || isDeliveryFailure }
    }

    struct State {
        var form: LauncherGlassForm = .collapsed
        var microphone: Microphone = .off
        var startedAt: Duration?
        var task: String?
        var taskView: TaskView?
        var waitStartedAt: Duration?
        var screenSharing = false
        var systemAudioSharing = false
        var receivingSpeech = false
        var stage: (commandId: String, title: String)?
        var receipt: TaskReceipt?
        var notice: Notice = .none
        var statusText = "Ready · ⌥Space to toggle"
        var draftTooLong = false
        var confirming = false
        var singleApp = false
    }

    let title: String
    let detail: String?
    let sharing: String?
    let showsTitle: Bool
    let showsStop: Bool
    let showsMicrophone: Bool
    let isWarning: Bool
    let result: TaskReceipt?
    let symbol: String?

    var orbWidth: CGFloat {
        if showsTitle { return 216 }
        if showsStop && showsMicrophone { return 118 }
        return showsStop || showsMicrophone ? 82 : 46
    }

    static func resolve(state: State, now: Duration) -> Self {
        let inEditor = state.form != .orb
        let task = state.taskView
        let active = task?.isActive == true
        let working = state.startedAt != nil || active
        let slow = state.waitStartedAt.map { now - $0 >= .seconds(3) } == true
        let notice = state.draftTooLong || state.notice.isWarning
        let paused = task?.phase == .paused && task?.reason != .uncertain
        let receipt = state.receipt ?? (paused ? TaskReceipt(kind: .paused, text: label("已暂停", "Paused")) : nil)
        let result = (state.confirming || notice || active || state.task != nil) ? nil : receipt
        var detail: String?
        let sharing = [state.screenSharing ? label("正在共享屏幕", "Sharing screen") : nil,
                       state.systemAudioSharing ? label("正在共享系统声音", "Sharing system audio") : nil]
            .compactMap { $0 }.joined(separator: " · ")
        let title: String
        let visible: Bool
        let symbol: String?
        if state.confirming {
            title = label("请确认操作", "Confirm action")
            visible = true
            symbol = "hand.raised.fill"
        } else if notice {
            if state.draftTooLong {
                title = label("内容过长，请缩短后再发", "Shorten your request to send it")
            } else if state.notice.isDeliveryFailure {
                title = state.notice == .unsent ? label("未发送", "Not sent") : label("核对结果", "Check the result")
                detail = state.statusText
            } else {
                title = state.statusText
            }
            visible = true
            symbol = "exclamationmark.triangle.fill"
        } else if let task, active {
            let text = progress(task, slow: slow)
            title = text.title
            detail = state.receipt?.text ?? text.detail
            visible = task.phase == .waiting || state.startedAt.map { now - $0 >= titleDelay } == true
            symbol = nil
        } else if let result {
            if let task, task.phase == .paused, result.kind == .paused {
                title = label("已暂停", "Paused") + count(task)
                detail = task.reason == .user ? label("可继续当前任务", "Ready to resume") : result.text
            } else {
                title = result.text
            }
            visible = true
            switch result.kind {
            case .success: symbol = "checkmark.circle.fill"
            case .info: symbol = "info.circle"
            case .paused: symbol = "pause.circle"
            case .error: symbol = "exclamationmark.triangle.fill"
            }
        } else if let startedAt = state.startedAt {
            title = state.stage.map { $0.title + "…" } ?? label("正在处理…", "Working…")
            visible = now - startedAt >= titleDelay
            symbol = nil
        } else if state.notice.isConnecting {
            let waiting = state.notice == .connectingLive
                ? label("仍在等待实时模型", "Still waiting for Live") : label("仍在连接", "Still connecting")
            title = slow ? waiting : state.statusText
            visible = inEditor || slow
            symbol = nil
        } else if state.receivingSpeech && state.microphone == .listening {
            title = label("听取中", "Listening")
            visible = true
            symbol = nil
        } else if state.systemAudioSharing && inEditor {
            title = label("正在共享系统声音", "Sharing system audio")
            visible = true
            symbol = nil
        } else {
            title = state.singleApp ? label("限定单个窗口", "Single window") : state.statusText
            visible = inEditor && state.singleApp
            symbol = nil
        }
        return Self(
            title: (state.singleApp ? "🔒 " : "") + title,
            detail: detail,
            sharing: sharing.isEmpty ? nil : sharing,
            showsTitle: visible,
            showsStop: inEditor || working || state.confirming,
            showsMicrophone: inEditor || state.microphone != .off,
            isWarning: !state.confirming && (notice || result?.kind == .error),
            result: result,
            symbol: symbol
        )
    }

    private static func count(_ task: TaskView) -> String {
        guard let n = task.verified else { return "" }
        if let total = task.total { return " \(n)/\(total)" }
        return label(" 已处理 \(n) 项", " \(n) processed")
    }

    private static func progress(_ task: TaskView, slow: Bool) -> (title: String, detail: String) {
        let countText = count(task)
        switch task.phase {
        case .accepted:
            return (label("已收到", "Received"), label("正在确定操作对象", "Finding the target"))
        case .waiting:
            return (label("等待结果", "Waiting") + countText, task.reason == .loading
                ? label("等待页面加载", "Waiting for the page to load") : label("等待目标变化", "Waiting for a change on screen"))
        case .thinking where slow:
            return (label("仍在等待模型", "Still waiting for the model") + countText, label("等待模型响应", "Waiting for a model response"))
        case .thinking where task.verified == nil:
            return (label("正在分析", "Thinking"), label("等待模型响应", "Waiting for a model response"))
        default: break
        }
        let (name, action) = activityLabels(task.activity)
        let checking = label("正在核对结果", "Checking the result")
        if let n = task.verified {
            let title = task.total == nil ? label("已处理 \(n) 项", "\(n) processed") : name + countText
            let next = task.phase == .checking || task.total == n ? checking : label("正在处理第 \(n + 1) 项", "Working on item \(n + 1)")
            return (title, next)
        }
        return task.phase == .checking ? (checking, name) : (action, checking)
    }

    static func activityLabels(_ activity: TaskView.Activity) -> (name: String, action: String) {
        let name: String
        let action: String
        switch activity {
        case .open: (name, action) = (label("打开", "Open"), label("正在打开", "Opening"))
        case .search: (name, action) = (label("搜索", "Search"), label("正在搜索", "Searching"))
        case .edit: (name, action) = (label("填写", "Edit"), label("正在填写", "Filling in"))
        case .organize: (name, action) = (label("整理", "Organize"), label("正在整理", "Organizing"))
        case .read: (name, action) = (label("读取", "Read"), label("正在读取", "Reading"))
        case .submit: (name, action) = (label("提交", "Submit"), label("正在提交", "Submitting"))
        case .other: (name, action) = (label("处理", "Process"), label("正在处理", "Working"))
        }
        return (name, action)
    }

    private static let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") == true

    static func label(_ chineseText: String, _ english: String) -> String {
        chinese ? chineseText : english
    }
}
