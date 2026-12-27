import AppKit
import Foundation
import Testing
@testable import SkyPilotApp
import SkyPilotProtocol

@Suite("Launcher presentation", .serialized)
@MainActor
struct LauncherPresentationTests {
    @Test("Stop is immediately available, independently of the microphone, before any title")
    func stopIsAvailableBeforeTitle() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.toggleOrbCollapse()
        panel.updateActivityStatus(status: .inProgress, activeTask: "正在打开地图")
        #expect(panel.frame.size == NSSize(width: 82, height: 46))
        #expect(panel.statusLabel.isHidden)
        #expect(!panel.stopButton.isHidden)
        #expect(panel.stopButton.isEnabled)
        #expect(panel.orbView.frame.midX == 23)
        panel.updateMicrophoneState(isActive: true)
        #expect(panel.frame.size == NSSize(width: 118, height: 46))
        #expect(!panel.stopButton.isHidden)
        #expect(!panel.microphoneButton.isHidden)
        #expect(!panel.microphoneButton.frame.intersects(panel.stopButton.frame))
        panel.updateActivityStatus(status: .idle, activeTask: nil)
        #expect(panel.frame.size == NSSize(width: 82, height: 46))
        #expect(!panel.microphoneButton.isHidden)
        #expect(panel.stopButton.isHidden)
        #expect(panel.statusLabel.isHidden)
        panel.updateMicrophoneState(isActive: false)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
    }

    @Test("A manually folded stream stays folded across the input echo, partial speech and follow-ups")
    func foldedStreamStaysFolded() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.recordUserPrompt("原问题")
        panel.recordTranscript(role: .assistant, text: "前一条完整答复", isFinal: true)
        panel.toggleReplyDrawer()
        panel.recordTranscript(role: .assistant, text: "第一段\n第二段", isFinal: false)
        #expect(panel.isReplyDrawerCollapsed)
        #expect(panel.glassForm == .collapsed)
        #expect(!panel.hasUnreadReplyInOrb)
        #expect(!panel.replyTextView.string.contains("第一段"))
        panel.recordTranscript(role: .assistant, text: "第一段\n第二段\n第三段", isFinal: true)
        panel.recordTranscript(role: .user, text: "原问题", isFinal: true)
        panel.recordTranscript(role: .user, text: "临时", isFinal: false)
        panel.recordTranscript(role: .assistant, text: "还有别的吗？", isFinal: true)
        #expect(panel.glassForm == .collapsed)
        panel.toggleOrbCollapse()
        panel.toggleOrbCollapse()
        #expect(panel.glassForm == .collapsed)
        #expect(panel.hasUnreadReplyInOrb)
        panel.toggleReplyDrawer()
        #expect(panel.glassForm == .expanded)
        #expect(!panel.hasUnreadReplyInOrb)
        #expect(panel.replyTextView.string.contains("第一段\n第二段\n第三段"))
        panel.toggleReplyDrawer()
        panel.recordUserPrompt("新问题")
        panel.recordTranscript(role: .assistant, text: "新回答", isFinal: true)
        #expect(panel.glassForm == .expanded)
        panel.toggleOrbCollapse()
        panel.recordUserPrompt("又一个问题")
        panel.recordTranscript(role: .assistant, text: "稍后查看", isFinal: true)
        #expect(panel.glassForm == .orb)
        #expect(panel.hasUnreadReplyInOrb)
    }

    @Test("Ordinary error words in conversation and task titles are not warnings")
    func ordinaryErrorWordIsNotWarning() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.toggleOrbCollapse()
        panel.recordTranscript(role: .assistant, text: "Explain the error, permission denied, failed 和错误", isFinal: true)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
        #expect(panel.statusLabel.isHidden)
        panel.updateActivityStatus(status: .inProgress, activeTask: "Explain error")
        panel.updateActivityStatus(status: .idle, activeTask: nil)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
    }

    @Test("Inputs over 8192 UTF-16 units retain the whole draft and selection")
    func longUTF16InputStaysEditable() {
        let panel = LauncherPanel()
        defer { panel.close() }
        var submissions: [String] = []
        panel.onSubmitPrompt = { submissions.append($0) }
        let valid = String(repeating: "中", count: 8_190) + "😀"
        for draft in [valid + "末", String(repeating: "中", count: 8_191) + "😀不要发送"] {
            let selection = NSRange(location: 2, length: 3)
            panel.setPromptText(draft)
            panel.promptTextView.setSelectedRange(selection)
            panel.submitCurrentPrompt()
            #expect(submissions.isEmpty)
            #expect(panel.promptText.utf16.count == draft.utf16.count)
            #expect(panel.promptText.hasSuffix(String(draft.suffix(5))))
            #expect(panel.promptTextView.selectedRange() == selection)
            #expect(!panel.statusLabel.isHidden)
        }
        panel.setPromptText(valid)
        panel.submitCurrentPrompt()
        #expect(submissions.count == 1)
        #expect(submissions.last?.utf16.count == 8_192)
        #expect(panel.promptText.isEmpty)
        #expect(panel.statusLabel.isHidden)
    }

    @Test("Speech and transcripts cannot replace the active task or hide its controls")
    func voiceHintCannotOverwriteTask() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.toggleOrbCollapse()
        panel.updateActivityStatus(status: .inProgress, activeTask: "正在填写")
        panel.updateTaskAction(.type, commandId: "type")
        panel.updateMicrophoneState(isActive: true)
        panel.updateStatusText("Listening…")
        panel.recordTranscript(role: .assistant, text: "说明", isFinal: false)
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("输入", "Type") + "…")
        #expect(!panel.stopButton.isHidden)
        #expect(!panel.microphoneButton.isHidden)
    }

    @Test("Title reveal belongs to a run, including legacy work and changing progress")
    func titleDelayUsesRunStart() {
        var state = LauncherPresentation.State()
        state.form = .orb
        state.startedAt = .zero
        for ms in [0, 179, 180] {
            let presentation = LauncherPresentation.resolve(state: state, now: .milliseconds(ms))
            #expect(presentation.showsStop)
            #expect(presentation.showsTitle == (ms >= 180))
            #expect(presentation.orbWidth == (ms < 180 ? 82 : 216))
        }

        let panel = LauncherPanel()
        defer { panel.close() }
        var time = Duration.zero
        panel.presentationTime = { time }
        panel.setGlassForm(.orb)
        for ms in [0, 30, 60, 100, 179, 180] {
            time = .milliseconds(ms)
            panel.updateActivityStatus(status: .inProgress, activeTask: "搜索 \(ms)")
            #expect(!panel.stopButton.isHidden)
            #expect(panel.statusLabel.isHidden == (ms < 180))
            #expect(panel.frame.width == (ms < 180 ? 82 : 216))
        }
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("正在处理…", "Working…"))
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已完成"))
        time = .milliseconds(200)
        panel.recordUserPrompt("另一项任务")
        panel.updateActivityStatus(status: .inProgress, activeTask: nil)
        #expect(panel.statusLabel.isHidden)
        #expect(panel.frame.width == 82)
        time = .milliseconds(380)
        panel.updateActivityStatus(status: .inProgress, activeTask: nil)
        #expect(!panel.statusLabel.isHidden)
        #expect(panel.frame.size == LauncherPanel.activeOrbPillSize)
    }

    @Test("Pressing stop cannot become dismiss or retry if the task ends before release")
    func pressedStopDoesNotBecomeDismiss() throws {
        let panel = LauncherPanel()
        defer { panel.close() }
        var stops = 0
        var dismissals = 0
        var submits = 0
        panel.onEmergencyStop = { stops += 1 }
        panel.onDismissTaskReceipt = { dismissals += 1 }
        panel.onSubmitPrompt = { _ in submits += 1 }
        panel.setGlassForm(.orb)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: "搜索")
        let stop = panel.stopButton
        let downMask = stop.sendAction(on: .leftMouseDown)
        #expect(downMask == Int(NSEvent.EventTypeMask.leftMouseDown.rawValue))
        #expect(stop.sendAction(stop.action, to: stop.target))
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已打开"))
        let up = try #require(NSEvent.mouseEvent(with: .leftMouseUp, location: .zero, modifierFlags: [],
            timestamp: 1, windowNumber: panel.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0))
        stop.mouseUp(with: up)
        #expect(stops == 1)
        #expect(dismissals == 0 && submits == 0)
        #expect(stop.isHidden)
        #expect(!panel.resultButton.isHidden)
        #expect(panel.statusLabel.stringValue == "已打开")
        #expect(panel.glassForm == .orb && panel.isMicrophoneActive)
        panel.resultButton.performClick(nil)
        #expect(dismissals == 1)
        #expect(stops == 1 && submits == 0)
        #expect(panel.isMicrophoneActive && panel.frame.width == 82)
    }

    @Test("Each explicit direct open can report its own identical result without an IN_PROGRESS event")
    func repeatedInstantResult() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        let receipt = TaskReceipt(kind: .success, text: "已打开地图")
        for _ in 0..<2 {
            panel.recordUserPrompt("打开地图")
            panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: receipt)
            #expect(!panel.resultButton.isHidden)
            #expect(panel.statusLabel.stringValue == receipt.text)
            panel.resultButton.performClick(nil)
            #expect(panel.frame.size == LauncherPanel.miniOrbSize)
            panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: receipt)
            #expect(panel.resultButton.isHidden)
        }
    }

    @Test("Resume and VoiceOver labels use the current control semantics without submitting a draft")
    func pausedTaskAndControlLabels() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setPromptText("新草稿")
        panel.recordTranscript(role: .assistant, text: "回复", isFinal: true)
        #expect(panel.replyToggleButton.accessibilityLabel() == LauncherPresentation.label("收起回复", "Collapse reply"))
        panel.setGlassForm(.orb)
        var prompts: [String] = []
        panel.onSubmitPrompt = { prompts.append($0) }
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .paused, text: "已暂停"))
        #expect(panel.orbView.isDisplayLinkPaused)
        #expect(panel.statusLabel.accessibilityLabel() == LauncherPresentation.label("查看任务结果", "View task result"))
        #expect(panel.resultButton.accessibilityLabel() == LauncherPresentation.label("继续当前任务", "Resume current task"))
        panel.resultButton.performClick(nil)
        #expect(prompts == ["继续"])
        #expect(panel.promptText == "新草稿")
        panel.updateActivityStatus(status: .inProgress, activeTask: "输入")
        panel.updateMicrophoneState(isActive: true)
        #expect(panel.microphoneButton.accessibilityLabel() == LauncherPresentation.label("关闭麦克风", "Turn off microphone"))
        #expect(panel.stopButton.accessibilityLabel() == LauncherPresentation.label("停止当前任务", "Stop current task"))
    }

    @Test("A user-sized reply drawer follows the tail only when reading at the bottom")
    func followsOnlyPinnedReplies() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.recordTranscript(role: .assistant, text: "开头", isFinal: true)
        panel.setFrame(NSRect(x: 120, y: 240, width: 620, height: 300), display: false)
        for index in 1...3 {
            panel.recordTranscript(role: .assistant, text: String(repeating: "新内容\n", count: 30 * index), isFinal: index == 3)
            #expect(panel.frame.size == NSSize(width: 620, height: 300))
            #expect(abs(panel.replyScrollView.contentView.bounds.maxY - panel.replyTextView.frame.height) <= 1)
        }
        panel.toggleReplyDrawer()
        panel.toggleReplyDrawer()
        #expect(panel.frame.size == NSSize(width: 620, height: 300))
    }

    @Test("The result label can open the original conversation through VoiceOver without taking input focus")
    func accessibleResultDetails() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.recordTranscript(role: .assistant, text: "原回复", isFinal: true)
        panel.setPromptText("待编辑")
        panel.setGlassForm(.orb)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .info, text: "已点击"))
        #expect(panel.statusLabel.accessibilityPerformPress())
        #expect(panel.glassForm == .expanded)
        #expect(panel.replyTextView.string.contains("原回复"))
        #expect(panel.promptText == "待编辑")
        #expect(panel.firstResponder !== panel.promptTextView)
    }

    @Test("A real warning and an existing safety confirmation use priority without losing stop or microphone")
    func confirmationPriority() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: "删除")
        panel.updateStatusText("连接异常", notice: .warning)
        panel.updateConfirmation(true)
        #expect(!panel.statusLabel.isHidden)
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("请确认操作", "Confirm action"))
        #expect(!panel.stopButton.isHidden && !panel.microphoneButton.isHidden)
        panel.updateConfirmation(false)
        #expect(panel.statusLabel.stringValue == "连接异常")
        #expect(!panel.stopButton.isHidden && !panel.microphoneButton.isHidden)
    }

    @Test("A stop acknowledgement cannot reopen a dismissed local stop result")
    func stopAcknowledgementIsNotANewResult() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.updateActivityStatus(status: .inProgress, activeTask: "搜索")
        panel.showStopped()
        panel.resultButton.performClick(nil)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .info, text: "已停止"))
        #expect(panel.statusLabel.isHidden)
        #expect(panel.frame.size == LauncherPanel.miniOrbSize)
    }

    @Test("An accepted send releases the reply selection as well as the prompt")
    func sendWithReplySelection() {
        let panel = LauncherPanel()
        defer { panel.close() }
        var sent: [String] = []
        panel.onSubmitPrompt = { sent.append($0) }
        panel.recordTranscript(role: .assistant, text: "先前回复", isFinal: true)
        panel.setPromptText("新请求")
        panel.makeFirstResponder(panel.replyTextView)
        panel.replyTextView.setSelectedRange(NSRange(location: 0, length: 2))
        panel.sendButton.performClick(nil)
        #expect(sent == ["新请求"])
        #expect(panel.firstResponder !== panel.replyTextView)
        #expect(panel.firstResponder !== panel.promptTextView)
    }

    @Test("Only a new request or named task supersedes a result", arguments: [true, false])
    func receiptTracksRequest(_ typed: Bool) {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.recordUserPrompt("原问题")
        for kind in [TaskReceipt.Kind.paused, .success, .info] {
            let receipt = TaskReceipt(kind: kind, text: "本轮结果")
            panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: receipt)
            panel.updateActivityStatus(status: .inProgress, activeTask: nil)
            #expect(!panel.stopButton.isHidden)
            #expect(panel.statusLabel.stringValue == receipt.text)
            panel.updateActivityStatus(status: .idle, activeTask: nil)
            panel.recordTranscript(role: .user, text: "原问题", isFinal: true)
            #expect(!panel.resultButton.isHidden)
            #expect(panel.statusLabel.stringValue == receipt.text)
            if typed {
                panel.recordUserPrompt("新问题")
            } else {
                panel.recordTranscript(role: .user, text: "新问题", isFinal: true)
            }
            #expect(panel.resultButton.isHidden)
            #expect(panel.statusLabel.isHidden)
            panel.recordUserPrompt("原问题")
        }
    }

    @Test("History groups successful steps with their receipt and never includes the goal or failed commands")
    func actionSummaryIsScopedToTask() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        let goal = "我的私人内容"
        panel.updateActivityStatus(status: .inProgress, activeTask: goal)
        panel.updateTaskAction(.scroll, commandId: "first")
        panel.completeTaskAction("first")
        panel.updateTaskAction(.click, commandId: "click1")
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("点击", "Click") + "…")
        panel.completeTaskAction("click1")
        panel.updateTaskAction(.click, commandId: "click2")
        panel.completeTaskAction("click2")
        panel.updateActivityStatus(status: .inProgress, activeTask: goal)
        panel.updateTaskAction(.type, commandId: "type")
        panel.completeTaskAction("type")
        panel.updateTaskAction(.click, commandId: "click3")
        panel.completeTaskAction("click3")
        panel.updateTaskAction(.scroll, commandId: "scroll")
        let result = TaskReceipt(kind: .info, text: "已填写，尚未提交")
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: result)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: result)
        panel.recordTranscript(role: .assistant, text: result.text, isFinal: true)
        let click = LauncherPresentation.label("点击", "Click")
        let steps = [click, LauncherPresentation.label("输入", "Type"), click]
        #expect(panel.transcriptEntries.map(\.text) == [steps.joined(separator: " → ") + "\n" + result.text])
        #expect(panel.glassForm == .orb)
        #expect(panel.statusLabel.stringValue == result.text)
        panel.updateActivityStatus(status: .inProgress, activeTask: "下一个任务")
        panel.updateTaskAction(.hotkey, commandId: "shortcut")
        panel.completeTaskAction("shortcut")
        panel.showStopped()
        panel.updateActivityStatus(status: .inProgress, activeTask: "新的指令")
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .error, text: "没有找到"))
        #expect(panel.transcriptEntries.count == 2)
        #expect(panel.latestAssistantReply == "没有找到")
    }

    @Test("A receipt arriving before its final user transcript belongs to that turn")
    func receiptBeforeVoiceFinal() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.recordUserPrompt("上一轮")
        panel.updateActivityStatus(status: .inProgress, activeTask: "任务 B")
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .paused, text: "需要接管"))
        panel.recordTranscript(role: .user, text: "任务 B", isFinal: true)
        #expect(panel.statusLabel.stringValue == "需要接管")
        #expect(!panel.resultButton.isHidden)
        panel.recordTranscript(role: .user, text: "任务 C", isFinal: false)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已打开"))
        panel.recordTranscript(role: .user, text: "任务 C 详情", isFinal: true)
        #expect(panel.statusLabel.stringValue == "已打开")
        #expect(!panel.resultButton.isHidden)
        panel.recordTranscript(role: .user, text: "下一轮", isFinal: true)
        #expect(panel.resultButton.isHidden)
    }

    @Test("Result text remains legible with stop, microphone and dismissal", arguments: ["已填写，尚未提交", "未能打开地图"])
    func threeControlResultWidth(_ text: String) {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: nil, receipt: .init(kind: .info, text: text))
        #expect(!panel.stopButton.isHidden && !panel.microphoneButton.isHidden && !panel.resultButton.isHidden)
        #expect(panel.frame.width > 216 && panel.frame.width <= 284)
        let label = panel.statusLabel
        #expect(label.cell!.expansionFrame(withFrame: label.bounds, in: label).isEmpty)
        #expect(panel.statusLabel.frame.maxX < panel.resultButton.frame.minX)
        let previousWidth = panel.frame.width
        panel.updateActivityStatus(status: .idle, activeTask: nil)
        #expect(panel.frame.width < previousWidth)
        #expect(label.cell!.expansionFrame(withFrame: label.bounds, in: label).isEmpty)
        panel.updateMicrophoneState(isActive: false)
        #expect(panel.frame.size == LauncherPanel.activeOrbPillSize)
    }

    @Test("Uncertain submission stays readable with one, two or three controls", arguments: [1, 2, 3])
    func uncertainReceiptWidth(_ controls: Int) {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.setGlassForm(.orb)
        panel.updateMicrophoneState(isActive: controls > 1)
        let status: InteractionStatus = controls == 3 ? .inProgress : .idle
        let text = "请先确认上一步是否已提交"
        panel.updateActivityStatus(status: status, activeTask: nil, receipt: .init(kind: .info, text: text))
        let visible = [panel.stopButton, panel.microphoneButton, panel.resultButton].filter { !$0.isHidden }
        #expect(visible.count == controls)
        let label = panel.statusLabel
        #expect(label.stringValue == text)
        #expect(label.cell!.expansionFrame(withFrame: label.bounds, in: label).isEmpty)
        #expect(label.frame.maxX < panel.resultButton.frame.minX)
        #expect(panel.frame.width <= 319)
        panel.updateActivityStatus(status: status, activeTask: nil, receipt: .init(kind: .info, text: "已点击"))
        #expect(panel.frame.size == LauncherPanel.activeOrbPillSize)
        panel.updateActivityStatus(status: status, activeTask: nil, receipt: .init(kind: .info, text: String(repeating: "文件名", count: 40)))
        #expect(panel.frame.width <= 319)
        #expect(!label.cell!.expansionFrame(withFrame: label.bounds, in: label).isEmpty)
    }
}
