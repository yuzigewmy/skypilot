import Foundation
import SkyPilotProtocol

struct LauncherPresentation {
    static let titleDelay: Duration = .milliseconds(180)
    static let inputLimit = 8_192

    enum Microphone { case off, connecting, listening }
    enum Notice {
        case none, connecting, warning, microphoneFailure, sendFailure

        var isWarning: Bool { self == .warning || self == .microphoneFailure || self == .sendFailure }
    }

    struct State {
        var form: LauncherGlassForm = .collapsed
        var microphone: Microphone = .off
        var startedAt: Duration?
        var task: String?
        var stage: (commandId: String, title: String)?
        var receipt: TaskReceipt?
        var notice: Notice = .none
        var statusText = "Ready · ⌥Space to toggle"
        var draftTooLong = false
        var confirming = false
        var singleApp = false
    }

    let title: String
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
        let working = state.startedAt != nil
        let notice = state.draftTooLong || state.notice.isWarning
        let result = (state.confirming || notice || state.task != nil) ? nil : state.receipt
        let title: String
        let visible: Bool
        let symbol: String?
        if state.confirming {
            title = label("请确认操作", "Confirm action")
            visible = true
            symbol = "hand.raised.fill"
        } else if notice {
            title = state.draftTooLong ? label("内容过长，请缩短后再发", "Shorten your request to send it") : state.statusText
            visible = true
            symbol = "exclamationmark.triangle.fill"
        } else if let result {
            title = result.text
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
        } else {
            title = state.statusText
            visible = inEditor && (state.singleApp || state.notice == .connecting)
            symbol = nil
        }
        return Self(
            title: (state.singleApp ? "🔒 " : "") + title,
            showsTitle: visible,
            showsStop: inEditor || working || state.confirming,
            showsMicrophone: inEditor || state.microphone != .off,
            isWarning: !state.confirming && (notice || result?.kind == .error),
            result: result,
            symbol: symbol
        )
    }

    private static let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") == true

    static func label(_ chineseText: String, _ english: String) -> String {
        chinese ? chineseText : english
    }
}
