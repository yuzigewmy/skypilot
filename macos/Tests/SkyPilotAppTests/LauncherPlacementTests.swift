import AppKit
import Testing
import SkyPilotProtocol
@testable import SkyPilotApp

@Suite("Manual launcher placement", .serialized)
@MainActor
struct LauncherPlacementTests {
    private static let main = LauncherPlacement.Area(
        displayID: 1, frame: CGRect(x: 0, y: 0, width: 1200, height: 900),
        visibleFrame: CGRect(x: 0, y: 50, width: 1200, height: 810)
    )

    private func makePanel() -> LauncherPanel {
        let panel = LauncherPanel()
        panel.screenAreas = { [Self.main] }
        panel.reduceMotion = { false }
        panel.setGlassForm(.orb)
        panel.setFrameOrigin(CGPoint(x: 300, y: 400))
        return panel
    }

    private func center(_ panel: LauncherPanel) -> CGPoint {
        let orb = panel.orbView
        return panel.convertPoint(toScreen: orb.convert(CGPoint(x: orb.bounds.midX, y: orb.bounds.midY), to: nil))
    }

    private func send(_ type: NSEvent.EventType, to view: NSView, at point: CGPoint, time: Double) throws {
        let panel = try #require(view.window)
        let event = try #require(NSEvent.mouseEvent(
            with: type, location: panel.convertPoint(fromScreen: point), modifierFlags: [],
            timestamp: time, windowNumber: panel.windowNumber, context: nil,
            eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1
        ))
        switch type {
        case .leftMouseDown: view.mouseDown(with: event)
        case .leftMouseDragged: view.mouseDragged(with: event)
        case .leftMouseUp: view.mouseUp(with: event)
        default: Issue.record("Unexpected event")
        }
    }

    private func drag(_ panel: LauncherPanel, to target: CGPoint) throws {
        let view = panel.orbView
        try send(.leftMouseDown, to: view, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: view, at: target, time: 1.04)
        try send(.leftMouseUp, to: view, at: target, time: 1.15)
    }

    @Test func progressAndControlsStayReachableAfterOppositeDrops() throws {
        let panel = makePanel()
        defer { panel.close() }
        panel.reduceMotion = { true }
        panel.recordTranscript(role: .assistant, text: "说明", isFinal: true)
        panel.updateSharing(screen: true, systemAudio: true)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: "私人正文",
            taskView: .init(runId: 2, revision: 1, phase: .waiting, activity: .edit, verified: 3, total: 8, reason: .external))
        var pauses: [TaskControl] = []
        panel.onTaskControl = { pauses.append($0) }
        for x in [1158, 40] {
            panel.setGlassForm(.orb)
            try drag(panel, to: CGPoint(x: x, y: 99))
            let home = CGPoint(x: x > 600 ? 1171 : 29, y: 99)
            #expect(center(panel) == home)
            for form in [LauncherGlassForm.orb, .collapsed, .expanded] {
                panel.setGlassForm(form)
                #expect(center(panel) == home)
                #expect(Self.main.visibleFrame.contains(panel.frame))
                let parent = try #require(panel.orbView.superview)
                for button in [panel.sharingButton, panel.stopButton, panel.microphoneButton, panel.resultButton] where !button.isHidden {
                    let point = parent.convert(NSPoint(x: button.frame.midX, y: button.frame.midY), to: parent.superview)
                    #expect(parent.hitTest(point) === button)
                    #expect(button.accessibilityLabel()?.isEmpty == false)
                    #expect(!button.frame.contains(NSPoint(x: panel.orbView.frame.midX, y: panel.orbView.frame.midY)))
                    if !panel.detailLabel.isHidden { #expect(!panel.detailLabel.frame.intersects(button.frame)) }
                }
                if form == .orb {
                    #expect(panel.statusLabel.lineBreakMode == .byTruncatingMiddle)
                    #expect(panel.orbView.reduceMotion)
                    continue
                }
                #expect(!panel.detailLabel.isHidden && !panel.resultButton.isHidden)
                #expect(!panel.detailLabel.frame.intersects(panel.promptScrollView.frame))
                if form == .expanded { #expect(!panel.detailLabel.frame.intersects(panel.replyScrollView.frame)) }
                panel.makeFirstResponder(panel.promptTextView)
                #expect(panel.promptTextView.handleCommand(selector: #selector(NSResponder.insertTab(_:))))
                #expect(panel.firstResponder === panel.resultButton)
                panel.resultButton.performClick(nil)
                #expect(panel.promptText.isEmpty)
            }
        }
        #expect(pauses == Array(repeating: .init(action: .pause, runId: 2), count: 4))
    }

    @Test func rightEdgeExpandsInward() throws {
        let panel = makePanel()
        defer { panel.close() }
        let target = CGPoint(x: 1171, y: 372)
        try drag(panel, to: target)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: nil, receipt: .init(kind: .info, text: "已填写，尚未提交"))
        #expect(panel.frame.width - panel.orbView.frame.midX == 23)
        #expect(center(panel) == target)
        #expect(panel.stopButton.frame.maxX < panel.statusLabel.frame.minX)
        #expect(panel.microphoneButton.frame.maxX < panel.statusLabel.frame.minX)
        #expect(panel.resultButton.frame.maxX < panel.statusLabel.frame.minX)
        #expect(panel.statusLabel.frame.maxX < panel.orbView.frame.minX)
        let label = panel.statusLabel
        #expect(label.cell!.expansionFrame(withFrame: label.bounds, in: label).isEmpty)
    }

    @Test func programmaticResizeDoesNotChangeHome() throws {
        let panel = makePanel()
        defer { panel.close() }
        let target = CGPoint(x: 205, y: 522)
        try drag(panel, to: target)
        panel.setGlassForm(.collapsed)
        #expect(center(panel) == target)
        panel.recordTranscript(role: .assistant, text: String(repeating: "正文\n", count: 100), isFinal: false)
        panel.setPromptText("草稿")
        #expect(center(panel) == target)
        panel.setGlassForm(.orb)
        #expect(center(panel) == target)
        panel.prepareForSummon()
        panel.positionAtTopCenter()
        #expect(center(panel) == target)
    }

    @Test func dragDoesNotClick() throws {
        let panel = makePanel()
        defer { panel.close() }
        let view = panel.orbView
        var clicks = 0
        view.onOrbClicked = { clicks += 1 }
        let origin = center(panel)
        let start = CGPoint(x: origin.x + 5, y: origin.y - 3)
        let end = CGPoint(x: start.x + 7, y: start.y - 8)
        try send(.leftMouseDown, to: view, at: start, time: 1)
        try send(.leftMouseDragged, to: view, at: end, time: 1.04)
        #expect(center(panel) == CGPoint(x: origin.x + 7, y: origin.y - 8))
        try send(.leftMouseUp, to: view, at: end, time: 1.15)
        #expect(clicks == 0)
        try send(.leftMouseDown, to: view, at: end, time: 2)
        try send(.leftMouseUp, to: view, at: end, time: 2.01)
        #expect(clicks == 1)
    }

    @Test func backgroundDragUpdatesHome() throws {
        let panel = makePanel()
        defer { panel.close() }
        panel.setGlassForm(.collapsed)
        let background = try #require(panel.orbView.superview)
        let start = panel.convertPoint(toScreen: background.convert(CGPoint(x: 155, y: 7), to: nil))
        let end = CGPoint(x: start.x + 120, y: start.y - 44)
        let initial = center(panel)
        try #require(!panel.isMovableByWindowBackground)
        try send(.leftMouseDown, to: background, at: start, time: 1)
        try send(.leftMouseDragged, to: background, at: end, time: 1.07)
        try send(.leftMouseUp, to: background, at: end, time: 1.19)
        panel.setGlassForm(.orb)
        #expect(center(panel) == CGPoint(x: initial.x + 120, y: initial.y - 44))
    }

    @Test func pauseBeforeReleaseCancelsThrow() throws {
        let panel = makePanel()
        defer { panel.close() }
        let target = CGPoint(x: 455, y: 288)
        try drag(panel, to: target)
        #expect(center(panel) == target)
    }

    @Test func unplugDisplayKeepsControlsReachable() throws {
        let panel = makePanel()
        defer { panel.close() }
        let left = LauncherPlacement.Area(
            displayID: 2, frame: CGRect(x: -1100, y: -520, width: 950, height: 720),
            visibleFrame: CGRect(x: -1050, y: -520, width: 900, height: 680)
        )
        panel.screenAreas = { [Self.main, left] }
        let target = CGPoint(x: -179, y: -480)
        try drag(panel, to: target)
        panel.setGlassForm(.collapsed)
        panel.recordTranscript(role: .assistant, text: String(repeating: "回复\n", count: 60), isFinal: true)
        panel.setPromptText("输入文字")
        #expect(center(panel) == target)
        #expect(left.visibleFrame.contains(panel.frame))
        #expect(panel.replyScrollView.frame.maxY < panel.promptScrollView.frame.minY)
        #expect(panel.stopButton.frame.maxX < panel.promptScrollView.frame.minX)
        let narrow = LauncherPlacement.Area(
            displayID: 1, frame: Self.main.frame,
            visibleFrame: CGRect(x: 55, y: 70, width: 360, height: 260)
        )
        panel.screenAreas = { [narrow] }
        panel.restorePlacement()
        #expect(narrow.visibleFrame.contains(panel.frame))
        #expect(panel.replyTextView.frame.height > panel.replyScrollView.frame.height)
        for view in [panel.stopButton, panel.microphoneButton, panel.sendButton, panel.replyToggleButton,
                     panel.copyReplyButton, panel.dismissReplyButton, panel.orbView, panel.promptScrollView, panel.replyScrollView] as [NSView] {
            #expect(view.superview!.bounds.contains(view.frame))
        }
        #expect(panel.placement?.displayID == 2)
        panel.screenAreas = { [Self.main, left] }
        panel.restorePlacement()
        #expect(center(panel) == target)
        panel.setGlassForm(.orb)
        #expect(center(panel) == target)
    }

    @Test func workingTitleKeepsItsPrefix() throws {
        let panel = makePanel()
        defer { panel.close() }
        var now = Duration.zero
        panel.presentationTime = { now }
        try drag(panel, to: CGPoint(x: 1171, y: 372))
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .inProgress, activeTask: "输入上海，不要提交")
        now = .seconds(1)
        panel.updateActivityStatus(status: .inProgress, activeTask: "输入上海，不要提交")
        #expect(panel.statusLabel.lineBreakMode == .byTruncatingTail)
        #expect(panel.frame.size == LauncherPanel.activeOrbPillSize)
        panel.updateTaskAction(.type, commandId: "type")
        #expect(panel.statusLabel.stringValue == LauncherPresentation.label("输入", "Type") + "…")
        #expect(panel.statusLabel.toolTip == panel.statusLabel.stringValue)
    }

    @Test func snapLimitsAndProjection() {
        func landing(_ x: CGFloat, _ velocity: CGFloat = 0) -> CGPoint {
            LauncherPlacement.landing(center: CGPoint(x: x, y: 350), velocity: velocity, visibleFrame: Self.main.visibleFrame)
        }
        for (x, target) in [(53, 29), (54, 54), (583, 583), (584, 600), (616, 600), (617, 617), (1146, 1146), (1147, 1171)] {
            #expect(landing(CGFloat(x)) == CGPoint(x: target, y: 350))
        }
        #expect(landing(330, 5_000).x == 420)
        #expect(landing(330, -5_000).x == 240)
        #expect(landing(1140, 5_000).x == 1171)
    }

    @Test(arguments: [CGPoint(x: 200, y: 84), CGPoint(x: 960, y: 84), CGPoint(x: 960, y: 801)])
    func resultNeverCoversStop(_ target: CGPoint) throws {
        let panel = makePanel()
        defer { panel.close() }
        try drag(panel, to: target)
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已填写，尚未提交"))
        panel.setGlassForm(.collapsed)
        for draft in ["", String(repeating: "输入\n", count: 12)] {
            panel.setPromptText(draft)
            for form in [LauncherGlassForm.collapsed, .expanded] {
                if form == .expanded { panel.recordTranscript(role: .assistant, text: "回复", isFinal: false) }
                panel.setGlassForm(form)
                #expect(center(panel) == target)
                #expect(!panel.resultButton.isHidden)
                for button in [panel.stopButton, panel.microphoneButton, panel.replyToggleButton, panel.sendButton,
                               panel.dismissReplyButton, panel.copyReplyButton] where !button.isHidden {
                    #expect(!panel.resultButton.frame.intersects(button.frame))
                }
                #expect(!panel.promptScrollView.frame.intersects(panel.resultButton.frame))
            }
        }
    }

    @Test func snapCanBeCaughtWithoutJumpingOrChangingTheUserDrop() throws {
        let panel = makePanel()
        defer { panel.close() }
        let view = panel.orbView
        let release = CGPoint(x: 410, y: 420)
        try send(.leftMouseDown, to: view, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: view, at: release, time: 1.03)
        try send(.leftMouseUp, to: view, at: release, time: 1.04)
        #expect(panel.placement?.orbCenter == CGPoint(x: 500, y: 420))
        panel.advanceSnap(by: 0.03)
        let held = center(panel)
        #expect(held.x > release.x && held.x < 500)
        try send(.leftMouseDown, to: view, at: held, time: 1.07)
        panel.advanceSnap(by: 0.5)
        panel.updateMicrophoneState(isActive: true)
        #expect(center(panel) == held)
        let next = CGPoint(x: held.x + 14, y: held.y - 130)
        try send(.leftMouseDragged, to: view, at: next, time: 1.10)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .info, text: "已填入，尚未提交"))
        #expect(center(panel) == next)
        #expect(panel.placement?.orbCenter == CGPoint(x: 500, y: 420))
        try send(.leftMouseUp, to: view, at: next, time: 1.11)
        #expect(panel.placement?.orbCenter == next)
        panel.advanceSnap(by: 1)
        #expect(center(panel) == next)
    }

    @Test(arguments: [LauncherGlassForm.orb, .collapsed])
    func clickDuringSnapKeepsTheCaughtCenter(_ form: LauncherGlassForm) throws {
        let panel = makePanel()
        defer { panel.close() }
        panel.setGlassForm(form)
        let view = panel.orbView
        let next: LauncherGlassForm = form == .orb ? .collapsed : .orb
        view.onOrbClicked = { [weak panel] in panel?.setGlassForm(next) }
        let release = CGPoint(x: 410, y: 420)
        try send(.leftMouseDown, to: view, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: view, at: release, time: 1.03)
        try send(.leftMouseUp, to: view, at: release, time: 1.04)
        panel.advanceSnap(by: 0.03)
        let held = center(panel)
        #expect(held.x > release.x && held.x < 500)
        try send(.leftMouseDown, to: view, at: held, time: 1.07)
        panel.advanceSnap(by: 0.5)
        try send(.leftMouseUp, to: view, at: held, time: 1.12)
        #expect(panel.glassForm == next)
        #expect(center(panel) == held)
        panel.updateMicrophoneState(isActive: true)
        #expect(center(panel) == held)
        #expect(panel.placement?.orbCenter == held)
    }

    @Test func reducedMotionAndRealCrossings() throws {
        let panel = makePanel()
        defer { panel.close() }
        let screen = LauncherPlacement.Area(
            displayID: 2, frame: CGRect(x: 1230, y: 0, width: 1100, height: 800),
            visibleFrame: CGRect(x: 1230, y: 0, width: 1100, height: 750)
        )
        panel.screenAreas = { [Self.main, screen] }
        let view = panel.orbView
        let release = CGPoint(x: 1141, y: 420)
        try send(.leftMouseDown, to: view, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: view, at: release, time: 1.03)
        try send(.leftMouseUp, to: view, at: release, time: 1.04)
        for _ in 0..<32 {
            panel.advanceSnap(by: 1.0 / 120)
            #expect(Self.main.visibleFrame.contains(panel.frame))
        }
        #expect(center(panel) == CGPoint(x: 1171, y: 420))
        #expect(panel.placement?.anchor == .right)
        panel.reduceMotion = { true }
        let destination = CGPoint(x: 1410, y: 420)
        try send(.leftMouseDown, to: view, at: center(panel), time: 2)
        try send(.leftMouseDragged, to: view, at: destination, time: 2.03)
        try send(.leftMouseUp, to: view, at: destination, time: 2.04)
        panel.advanceSnap(by: 1)
        #expect(panel.placement?.displayID == 2)
        #expect(center(panel) == destination)
    }

    @Test func controlsAndSelectionCannotStartBackgroundDrag() throws {
        let panel = makePanel()
        defer { panel.close() }
        panel.recordTranscript(role: .assistant, text: String(repeating: "正文\n", count: 42), isFinal: true)
        panel.setGlassForm(.expanded)
        let background = try #require(panel.orbView.superview)
        for control in [panel.microphoneButton, panel.replyToggleButton, panel.sendButton, panel.stopButton,
                        panel.replyScrollView, panel.promptScrollView] as [NSView] where !control.isHidden {
            let start = panel.convertPoint(toScreen: control.convert(CGPoint(x: 12, y: 12), to: nil))
            let next = CGPoint(x: start.x + 85, y: start.y)
            try send(.leftMouseDown, to: background, at: start, time: 1)
            try send(.leftMouseDragged, to: background, at: next, time: 1.03)
            try send(.leftMouseUp, to: background, at: next, time: 1.18)
            #expect(panel.placement == nil)
        }
    }

    @Test func resizedButUnmovedComposerAdaptsAndRestoresItsWidth() {
        let panel = LauncherPanel()
        defer { panel.close() }
        let wide = CGRect(x: -1600, y: 40, width: 1600, height: 1060)
        let narrow = CGRect(x: 90, y: 400, width: 405, height: 350)
        panel.screenAreas = { [.init(displayID: 1, frame: wide, visibleFrame: wide)] }
        panel.setFrame(CGRect(x: -1450, y: 400, width: 1390, height: 48), display: false)
        panel.recordTranscript(role: .assistant, text: String(repeating: "一行\n", count: 50), isFinal: true)
        for screen in [wide, narrow, wide] {
            panel.screenAreas = { [.init(displayID: 2, frame: screen, visibleFrame: screen)] }
            panel.restorePlacement()
            panel.updateMicrophoneState(isActive: true)
            #expect(screen.contains(panel.frame))
            #expect(abs(panel.frame.midX - screen.midX) <= 1)
            #expect(panel.placement == nil)
        }
        #expect(panel.frame.width == 1390)
    }

    @Test func reducingMotionSettlesTheThrowBeforeNextRefresh() throws {
        let panel = makePanel()
        defer { panel.close() }
        let controller = ComposerFlightController(launcher: panel)
        let release = CGPoint(x: 410, y: 420)
        try send(.leftMouseDown, to: panel.orbView, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: panel.orbView, at: release, time: 1.03)
        try send(.leftMouseUp, to: panel.orbView, at: release, time: 1.04)
        panel.advanceSnap(by: 0.03)
        panel.reduceMotion = { true }
        controller.interruptMotion(NSWorkspace.accessibilityDisplayOptionsDidChangeNotification)
        let interrupted = center(panel)
        panel.updateMicrophoneState(isActive: true)
        #expect(center(panel) == interrupted)
    }

    @Test func movingAnEditorDoesNotResizeOrReselectItsDraft() throws {
        let panel = makePanel()
        defer { panel.close() }
        panel.setGlassForm(.collapsed)
        panel.setPromptText("草稿保留")
        panel.promptTextView.setSelectedRange(NSRange(location: 1, length: 2))
        panel.setFrame(CGRect(x: 150, y: 300, width: 600, height: 140), display: false)
        let size = panel.frame.size
        try drag(panel, to: CGPoint(x: 1080, y: 555))
        #expect(panel.frame.size == size)
        #expect(panel.promptTextView.selectedRange() == NSRange(location: 1, length: 2))
        #expect(panel.promptText == "草稿保留")
        #expect(center(panel) == CGPoint(x: 1080, y: 555))
    }

    @Test(arguments: [true, false])
    func interruptedFirstDragDiscardsTransientOrientation(_ onOrb: Bool) throws {
        let panel = makePanel()
        defer { panel.close() }
        let controller = ComposerFlightController(launcher: panel)
        let frame = CGRect(x: -1640, y: 1220, width: 1340, height: 828)
        panel.screenAreas = { [.init(displayID: 44, frame: frame, visibleFrame: frame)] }
        panel.setPromptText("上海")
        panel.recordTranscript(role: .assistant, text: String(repeating: "回复\n", count: 40), isFinal: false)
        panel.setGlassForm(.expanded)
        panel.positionAtTopCenter()
        let first = center(panel)
        let background = try #require(panel.orbView.superview)
        let view = onOrb ? panel.orbView : background
        let start = onOrb ? first : panel.convertPoint(toScreen: background.convert(CGPoint(x: 162, y: 6), to: nil))
        let held = CGPoint(x: frame.maxX - 195, y: frame.minY + 65)
        let end = CGPoint(x: start.x + held.x - first.x, y: start.y + held.y - first.y)
        for note in [NSApplication.didChangeScreenParametersNotification, NSWorkspace.activeSpaceDidChangeNotification,
                     NSWorkspace.accessibilityDisplayOptionsDidChangeNotification] {
            try send(.leftMouseDown, to: view, at: start, time: 1)
            try send(.leftMouseDragged, to: view, at: end, time: 1.05)
            #expect(center(panel) == held)
            controller.interruptMotion(note)
            try send(.leftMouseUp, to: view, at: end, time: 1.2)
            #expect(panel.placement == nil)
            panel.hideLauncher()
            panel.prepareForSummon()
            panel.positionAtTopCenter()
            #expect(center(panel) == first)
            #expect(panel.promptText == "上海" && !panel.isKeyWindow)
        }
    }

    @Test(arguments: [320, 340])
    func unmovedEditorFitsNarrowScreens(_ width: Int) {
        let panel = LauncherPanel()
        defer { panel.close() }
        let frame = CGRect(x: -1200, y: 2150, width: width, height: 399)
        panel.screenAreas = { [.init(displayID: 56, frame: frame, visibleFrame: frame)] }
        panel.setPromptText("草稿")
        panel.recordTranscript(role: .assistant, text: String(repeating: "已填写\n", count: 50), isFinal: false)
        panel.positionAtTopCenter()
        #expect(frame.contains(panel.frame))
        panel.updateMicrophoneState(isActive: true)
        panel.updateActivityStatus(status: .idle, activeTask: nil, receipt: .init(kind: .success, text: "已填写，尚未提交"))
        for form in [LauncherGlassForm.collapsed, .expanded, .orb] {
            panel.setGlassForm(form)
            #expect(frame.contains(panel.frame))
            #expect(abs(panel.frame.midX - frame.midX) <= 1)
            panel.hideLauncher()
            panel.positionAtTopCenter()
            #expect(frame.contains(panel.frame))
            #expect(panel.placement == nil)
        }
        panel.screenAreas = { [Self.main] }
        panel.prepareForSummon()
        panel.restorePlacement()
        panel.setFrame(CGRect(x: 100, y: 300, width: 200, height: 48), display: false)
        #expect(panel.frame.width == LauncherPanel.minimumPanelSize.width)
    }

    @Test func streamedReplyShortensItsViewportAroundTheScreenMidline() throws {
        let panel = LauncherPanel()
        defer { panel.close() }
        let frame = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let visible = CGRect(x: 0, y: 64, width: 1280, height: 626)
        panel.screenAreas = { [.init(displayID: 101, frame: frame, visibleFrame: visible)] }
        panel.reduceMotion = { true }
        panel.setPromptText(String(repeating: "已填写，不要提交。\n", count: 12))
        panel.positionAtTopCenter()
        let view = panel.orbView
        let start = CGPoint(x: 950, y: visible.midY - 1)
        try send(.leftMouseDown, to: view, at: center(panel), time: 1)
        try send(.leftMouseDragged, to: view, at: start, time: 1.04)
        #expect(center(panel) == start)
        panel.recordTranscript(role: .assistant, text: String(repeating: "本次示例回复。\n", count: 25), isFinal: true)
        #expect(center(panel) == start)
        #expect(panel.replyScrollView.frame.height < 184)
        #expect(panel.replyScrollView.frame.maxY < panel.promptScrollView.frame.minY)
        for y in [visible.midY, visible.midY + 1] {
            let next = CGPoint(x: start.x, y: y)
            try send(.leftMouseDragged, to: view, at: next, time: 1.07 + (y - visible.midY) * 0.01)
            #expect(center(panel) == next)
            #expect(visible.contains(panel.frame))
            #expect(panel.replyScrollView.frame.minY > panel.promptScrollView.frame.maxY)
            #expect(panel.replyTextView.frame.height > panel.replyScrollView.frame.height)
        }
        let end = CGPoint(x: start.x, y: visible.midY + 1)
        try send(.leftMouseUp, to: view, at: end, time: 1.19)
        panel.setGlassForm(.orb)
        #expect(center(panel) == end)
    }
}
