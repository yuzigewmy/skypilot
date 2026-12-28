import AppKit
import CoreGraphics
import Foundation
import SkyPilotOverlay
import SkyPilotProtocol

/// Tri-state adaptive footprint inspired by Skydive's `GlassForm`:
/// - `.orb`: ultra-minimal floating Blossom Orb (`46×46pt` idle, up to `216×46pt` with activity controls).
/// - `.collapsed`: single-row borderless smoked-glass composer (`480×48pt` default, auto-growing multi-line editor).
/// - `.expanded`: composer header + seamless below-header scrollable Model Reply & Transcript drawer.
public enum LauncherGlassForm: String, Sendable, Equatable {
    case orb
    case collapsed
    case expanded
}

public struct LauncherTranscriptEntry: Sendable, Equatable {
    public let role: TranscriptRole
    public var text: String
    public var isFinal: Bool

    public init(role: TranscriptRole, text: String, isFinal: Bool) {
        self.role = role
        self.text = text
        self.isFinal = isFinal
    }
}

@MainActor
private final class PassthroughDecorationView: NSView {
    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

@MainActor
private final class PassthroughTextField: NSTextField {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

@MainActor
private final class LauncherStatusLabel: NSTextField {
    override var mouseDownCanMoveWindow: Bool { action == nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { action != nil }

    override func accessibilityPerformPress() -> Bool {
        guard let action else { return false }
        return sendAction(action, to: target)
    }
}

@MainActor
private final class TaskListView: NSView {
    override var isFlipped: Bool { true }
}

@MainActor
private final class FirstMouseButton: NSButton {
    override var mouseDownCanMoveWindow: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }
}

@MainActor
private final class LauncherResponsiveLayoutView: NSView {
    var onLayoutSubviews: (@MainActor (NSRect) -> Void)?

    override var isFlipped: Bool {
        true
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control), let menu {
            NSMenu.popUpContextMenu(menu, with: event, for: self)
            return
        }
        guard hitTest(superview!.convert(event.locationInWindow, from: nil)) === self else { return }
        (window as? LauncherPanel)?.trackDrag(event)
    }

    override func mouseDragged(with event: NSEvent) { (window as? LauncherPanel)?.trackDrag(event) }
    override func mouseUp(with event: NSEvent) { (window as? LauncherPanel)?.trackDrag(event) }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        onLayoutSubviews?(bounds)
    }

    override func layout() {
        super.layout()
        onLayoutSubviews?(bounds)
    }
}

/// Synchronized hidden `NSTextField` mirror preserving backward-compatible `promptTextField.stringValue`,
/// `.textColor`, `.placeholderAttributedString`, and `.frame` access while `LauncherPromptTextView` powers
/// true multi-line word wrapping, auto-growth, and `NSScrollView` vertical scrolling.
@MainActor
private final class PromptMirrorTextField: NSTextField {
    weak var owner: LauncherPanel?

    override var stringValue: String {
        get {
            owner?.promptText ?? super.stringValue
        }
        set {
            super.stringValue = newValue
            owner?.setPromptText(newValue)
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

/// Multi-line plain-text composer editor (`NSTextView`) supporting:
/// - `Return` to submit (strictly guarded by `!hasMarkedText()` so CJK/Pinyin IME candidate confirmation never misfires)
/// - `Shift+Return` / `Option+Return` / `Control+Return` to insert newlines and auto-grow
/// - `Escape` for emergency stop / cancel
/// - `Up` / `Down` (or `Option+Up` / `Option+Down`) prompt history navigation
/// - Plain-text paste (`⌘V`) and standard editing shortcuts (`⌘A`, `⌘C`, `⌘X`, `⌘Z`, `⇧⌘Z`, `⌘M`) in `.nonactivatingPanel`
@MainActor
public final class LauncherPromptTextView: NSTextView {
    var onSubmitPrompt: (@MainActor () -> Void)?
    var onEmergencyStop: (@MainActor () -> Void)?
    var onNavigateHistory: (@MainActor (_ older: Bool) -> Bool)?
    var onToggleOrbCollapse: (@MainActor () -> Void)?
    var onFocusStateChanged: (@MainActor (Bool) -> Void)?

    private var isHandlingMarkedTextKeyDown = false

    public override var mouseDownCanMoveWindow: Bool {
        false
    }

    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    public override func mouseDown(with event: NSEvent) {
        if let window, !window.isKeyWindow {
            window.makeKey()
        }
        if window?.firstResponder !== self {
            window?.makeFirstResponder(self)
        }
        super.mouseDown(with: event)
    }

    public override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted {
            onFocusStateChanged?(true)
        }
        return accepted
    }

    public override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            onFocusStateChanged?(false)
        }
        return resigned
    }

    public override func paste(_ sender: Any?) {
        pasteAsPlainText(sender)
    }

    public override func keyDown(with event: NSEvent) {
        let hadMarked = hasMarkedText()
        isHandlingMarkedTextKeyDown = hadMarked
        defer { isHandlingMarkedTextKeyDown = false }

        if !hadMarked {
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            // Control+Return explicitly inserts a newline instead of submitting.
            if (event.keyCode == 36 || event.keyCode == 76),
               !flags.intersection([.shift, .option, .control]).isEmpty,
               flags.intersection([.command]).isEmpty {
                insertNewlineIgnoringFieldEditor(nil)
                return
            }
        }
        super.keyDown(with: event)
    }

    public override func doCommand(by commandSelector: Selector) {
        if hasMarkedText() || isHandlingMarkedTextKeyDown {
            super.doCommand(by: commandSelector)
            return
        }

        let flags = (NSApp.currentEvent?.modifierFlags ?? []).intersection(.deviceIndependentFlagsMask)
        if handleCommand(selector: commandSelector, modifierFlags: flags) {
            return
        }
        super.doCommand(by: commandSelector)
    }

    @discardableResult
    public func handleCommand(
        selector commandSelector: Selector,
        modifierFlags flags: NSEvent.ModifierFlags = []
    ) -> Bool {
        guard !hasMarkedText(), !isHandlingMarkedTextKeyDown else {
            return false
        }

        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            if !flags.intersection([.shift, .option, .control]).isEmpty {
                super.insertNewlineIgnoringFieldEditor(nil)
                scrollRangeToVisible(selectedRange())
                return true
            }
            onSubmitPrompt?()
            return true
        }

        if commandSelector == #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:))
            || commandSelector == #selector(NSResponder.insertLineBreak(_:)) {
            super.insertNewlineIgnoringFieldEditor(nil)
            scrollRangeToVisible(selectedRange())
            return true
        }

        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            onEmergencyStop?()
            return true
        }

        if commandSelector == #selector(NSResponder.insertTab(_:)), string.isEmpty,
           let panel = window as? LauncherPanel, !panel.resultButton.isHidden {
            return panel.makeFirstResponder(panel.resultButton)
        }

        if commandSelector == #selector(NSResponder.moveUp(_:)) {
            let sel = selectedRange()
            let isOption = flags.contains(.option)
            if isOption || (sel.length == 0 && sel.location == 0) {
                if onNavigateHistory?(true) == true {
                    return true
                }
            }
        }

        if commandSelector == #selector(NSResponder.moveDown(_:)) {
            let sel = selectedRange()
            let isOption = flags.contains(.option)
            let nsLen = (string as NSString).length
            if isOption || (sel.length == 0 && sel.location == nsLen) {
                if onNavigateHistory?(false) == true {
                    return true
                }
            }
        }

        return false
    }

    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard flags.contains(.command),
              !flags.contains(.control),
              let chars = event.charactersIgnoringModifiers?.lowercased()
        else {
            return super.performKeyEquivalent(with: event)
        }

        if !flags.contains(.option) {
            switch chars {
            case "a" where !flags.contains(.shift):
                selectAll(nil)
                return true
            case "c" where !flags.contains(.shift):
                copy(nil)
                return true
            case "v" where !flags.contains(.shift):
                pasteAsPlainText(nil)
                return true
            case "x" where !flags.contains(.shift):
                cut(nil)
                return true
            case "z":
                if flags.contains(.shift) {
                    undoManager?.redo()
                } else {
                    undoManager?.undo()
                }
                return true
            case "m" where !flags.contains(.shift):
                onToggleOrbCollapse?()
                return true
            default:
                break
            }
        }
        return super.performKeyEquivalent(with: event)
    }
}

@MainActor
private final class LauncherReplyTextView: NSTextView {
    override var mouseDownCanMoveWindow: Bool {
        false
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == [.command], let chars = event.charactersIgnoringModifiers?.lowercased() {
            if chars == "c" {
                copy(nil)
                return true
            }
            if chars == "a" {
                selectAll(nil)
                return true
            }
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// Minimal-footprint Skydive-inspired floating glass capsule positioned below the macOS menu bar safe area:
/// 1. Single unified smoked-glass container with zero nested boxes and zero wasted idle status rows (`480×48pt`).
/// 2. Auto-growing multi-line `NSTextView` inside `NSScrollView` (`Shift+Return` / `Option+Return` newlines, automatic
///    word wrapping up to 5.5 lines, smooth vertical scrolling for arbitrarily long inputs, CJK IME safety).
/// 3. Below-header collapsible & scrollable Model Reply drawer preserving complete streaming and multi-paragraph
///    assistant responses even after `session.status` returns to `.idle` (with 1-click Copy, Fold, and Dismiss).
/// 4. One-click collapse into a `46×46pt` Mini Blossom Orb (`⌘M` or clicking the Orb) for near-zero desktop footprint.
@MainActor
public final class LauncherPanel: NSPanel, NSTextViewDelegate, NSMenuDelegate {
    public static let defaultPanelSize = NSSize(width: 480, height: 48)
    public static let minimumPanelSize = NSSize(width: 340, height: 48)
    public static let maximumPanelSize = NSSize(width: 1400, height: 520)
    public static let miniOrbSize = NSSize(width: 46, height: 46)
    public static let activeOrbPillSize = NSSize(width: 216, height: 46)

    private static let stoppedReceipt = TaskReceipt(kind: .info, text: "已停止")
    private static let topSafeMargin: CGFloat = 12
    private static let minPromptEditorHeight: CGFloat = 22
    private static let maxAutoPromptEditorHeight: CGFloat = 112
    private static let minReplyViewportHeight: CGFloat = 24
    private static let maxAutoReplyViewportHeight: CGFloat = 184
    private static let maxStoredTranscriptEntries: Int = 24
    private static let maxPromptHistoryEntries: Int = 30

    private static let primaryTextColor = NSColor(srgbRed: 0.97, green: 0.985, blue: 1.0, alpha: 0.99)
    private static let placeholderTextColor = NSColor(srgbRed: 0.76, green: 0.82, blue: 0.92, alpha: 0.82)
    private static let normalStatusTextColor = NSColor(srgbRed: 0.84, green: 0.89, blue: 0.96, alpha: 0.92)
    private static let mutedUserPromptColor = NSColor(srgbRed: 0.74, green: 0.82, blue: 0.94, alpha: 0.84)
    private static let warningStatusTextColor = NSColor(srgbRed: 1.0, green: 0.84, blue: 0.62, alpha: 0.98)
    private static let insertionCaretColor = NSColor(srgbRed: 0.42, green: 0.85, blue: 1.0, alpha: 1.0)
    private static let unfocusedGlassTint = NSColor(srgbRed: 0.07, green: 0.12, blue: 0.22, alpha: 0.18)
    private static let focusedGlassTint = NSColor(srgbRed: 0.10, green: 0.20, blue: 0.38, alpha: 0.24)

    public var excludedWindowID: CGWindowID? {
        windowNumber > 0 ? CGWindowID(windowNumber) : nil
    }

    public let glassView: ProgressiveGlassView
    public let orbView: BlossomOrbView
    public let promptScrollView: NSScrollView
    public let promptTextView: LauncherPromptTextView
    public let promptTextField: NSTextField
    public let statusLabel: NSTextField
    let pendingScrollView = NSScrollView()
    private let pendingRows = TaskListView()
    private var pendingHeight: CGFloat { min(84, pendingRows.frame.height) }
    public let replyScrollView: NSScrollView
    public let replyTextView: NSTextView
    public let sendButton: NSButton
    public let replyToggleButton: NSButton
    public let copyReplyButton: NSButton
    public let dismissReplyButton: NSButton
    public let microphoneButton: NSButton
    public let stopButton: NSButton
    let resultButton: NSButton
    let detailLabel = NSTextField(labelWithString: "")
    let sharingButton = LauncherPanel.makeCircularIconButton(symbolName: "display", pointSize: 10, weight: .semibold, toolTip: "")
    private let statusIcon = NSImageView()
    private var trackingMenu = false

    private let layoutContainerView: LauncherResponsiveLayoutView
    private let promptPlaceholderLabel: NSTextField
    private let statusDotView: PassthroughDecorationView
    private let drawerDividerView: PassthroughDecorationView
    private let drawerHeaderLabel: NSTextField
    private let promptMirrorField: PromptMirrorTextField

    public private(set) var glassForm: LauncherGlassForm {
        get { activity.form }
        set { activity.form = newValue }
    }
    public private(set) var transcriptEntries: [LauncherTranscriptEntry] = []
    public private(set) var latestAssistantReply: String = ""
    public private(set) var isReplyDrawerCollapsed: Bool = false
    public private(set) var hasUnreadReplyInOrb: Bool = false
    public var isMicrophoneActive: Bool { activity.microphone == .listening }
    var notice: LauncherPresentation.Notice { activity.notice }

    private var activity = LauncherPresentation.State()
    private var presentation = LauncherPresentation.resolve(state: .init(), now: .zero)
    var presentationTime: () -> Duration = { .seconds(ProcessInfo.processInfo.systemUptime) }
    private var titleRevealTask: Task<Void, Never>?
    private var slowWaitTask: Task<Void, Never>?
    private var receiptExpiryTask: Task<Void, Never>?
    private var lastReceipt: TaskReceipt?
    private var receiptRequest: String?
    private var lastUserRequest: String?
    private var partialSpeech: [TranscriptRole: String] = [:]
    private var completedSteps: [String] = []
    private var userPreferredDrawerHeight: CGFloat?
    private var isApplyingProgrammaticFrame: Bool = false
    private(set) var placement: LauncherPlacement?
    private var topCenterVisibleFrame: CGRect?
    private var drag: LauncherPlacement.Drag?
    private var snap: (from: CGPoint, spring: FlightSpring, lastTime: CFTimeInterval)?
    private var snapLink: CADisplayLink?
    private var orbOnRight = false
    private var expandsUp = false
    var reduceMotion = { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    var screenAreas = {
        NSScreen.screens.map { screen in
            let frame = screen.frame, inset = screen.safeAreaInsets
            let safe = CGRect(x: frame.minX + inset.left, y: frame.minY + inset.bottom,
                              width: frame.width - inset.left - inset.right,
                              height: frame.height - inset.top - inset.bottom)
            let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! NSNumber
            return LauncherPlacement.Area(displayID: id.uint32Value, frame: frame, visibleFrame: screen.visibleFrame.intersection(safe))
        }
    }
    var orbCenter: CGPoint {
        convertPoint(toScreen: orbView.convert(CGPoint(x: orbView.bounds.midX, y: orbView.bounds.midY), to: nil))
    }
    private var isSynchronizingPromptText: Bool = false
    private var userPreferredComposerWidth: CGFloat = defaultPanelSize.width
    private var unsentDraft: String?
    private var shelvedDraft: String?
    private var sessionModels: String?
    private var modelSessionActive = false
    private var hasDrawerContent: Bool { pendingHeight > 0 || !transcriptEntries.isEmpty || sessionModels != nil || notice.isDeliveryFailure }
    private var promptHistory: [String] = []
    private var promptHistoryCursor: Int?
    private var stashedLiveDraft: String = ""
    private var copyFeedbackResetTask: Task<Void, Never>?

    private let singleAppItem = NSMenuItem(title: "限定当前应用", action: #selector(toggleSingleApp), keyEquivalent: "")
    private let reselectItem = NSMenuItem(title: "重新指定窗口", action: #selector(reselectWindow), keyEquivalent: "")
    private let showInRecordingItem = NSMenuItem(title: "录屏可见（演示录制）", action: #selector(handleToggleScreenRecordingVisibilityMenu), keyEquivalent: "")
    private let foldOrbMenuItem = NSMenuItem(title: "折叠为迷你悬浮球", action: #selector(handleToggleOrbModeMenu), keyEquivalent: "m")
    private let clearReplyMenuItem = NSMenuItem(title: "清空回复内容", action: #selector(handleDismissReplyClicked), keyEquivalent: "")
    private let clearHistoryItem = NSMenuItem(title: LauncherPresentation.label("清除键入历史", "Clear typed history"),
                                              action: #selector(clearTypedHistory), keyEquivalent: "")
    private let memoryItem = NSMenuItem(title: LauncherPresentation.label("管理本机记忆…", "Manage local memory…"),
                                        action: #selector(openMemory), keyEquivalent: "")
    private let memoryRows = TaskListView()
    private var managingMemory: Bool { replyScrollView.documentView === memoryRows }
    private var replyOrigin = CGPoint.zero
    private var memoryNotes: [String] = []
    private var memoryRequest: MemoryControl.Action?
    private var memoryReview: MemoryControl?
    var onMemoryControl: (@MainActor (MemoryControl) -> Void)? {
        didSet {
            memoryItem.isHidden = onMemoryControl == nil
            if onMemoryControl == nil {
                memoryRequest = nil
                closeMemory()
            }
        }
    }
    var onSetSingleAppMode: (@MainActor (Bool) -> Void)?
    var onPromptFocus: (@MainActor () -> Void)?
    var onToggleScreenRecordingVisibility: (@MainActor () -> Void)?

    public var onSubmitPrompt: (@MainActor (String) -> Void)?
    public var onToggleMicrophone: (@MainActor () -> Void)?
    public var onEmergencyStop: (@MainActor () -> Void)?
    var onTaskControl: (@MainActor (TaskControl) -> Void)?
    var onEndSharing: (@MainActor () -> Void)?
    var onDismissTaskReceipt: (@MainActor () -> Void)?
    public var onWindowVisibilityChanged: (@MainActor () -> Void)?

    public var promptText: String {
        get { promptTextView.string }
        set { setPromptText(newValue) }
    }

    public init(allowScreenRecording: Bool = false) {
        _ = NSApplication.shared
        let initialRect = NSRect(origin: .zero, size: Self.defaultPanelSize)

        let glass = ProgressiveGlassView(
            frame: initialRect,
            cornerRadius: 20,
            tintColor: Self.unfocusedGlassTint,
            forceFallbackVisualEffect: true
        )

        let layoutContainer = LauncherResponsiveLayoutView(frame: initialRect)
        layoutContainer.autoresizingMask = [.width, .height]

        let orb = BlossomOrbView(frame: NSRect(x: 11, y: 9, width: 30, height: 30))

        let statusDot = PassthroughDecorationView(frame: NSRect(x: 34, y: 32, width: 7, height: 7))
        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 3.5
        statusDot.layer?.borderWidth = 1.2
        statusDot.layer?.borderColor = NSColor(srgbRed: 0.04, green: 0.06, blue: 0.10, alpha: 0.92).cgColor
        statusDot.layer?.backgroundColor = NSColor(srgbRed: 0.20, green: 0.83, blue: 0.60, alpha: 0.96).cgColor

        // Multi-line auto-growing + scrollable prompt editor
        let promptScroll = NSScrollView(frame: NSRect(x: 51, y: 13, width: 348, height: 22))
        promptScroll.drawsBackground = false
        promptScroll.borderType = .noBorder
        promptScroll.hasVerticalScroller = true
        promptScroll.hasHorizontalScroller = false
        promptScroll.autohidesScrollers = true
        promptScroll.scrollerStyle = .overlay

        let promptParagraph = NSMutableParagraphStyle()
        promptParagraph.minimumLineHeight = 20
        promptParagraph.maximumLineHeight = 20
        promptParagraph.lineBreakMode = .byWordWrapping

        let promptFont = NSFont.systemFont(ofSize: 14, weight: .regular)
        // The first progress refresh must not switch text systems during IME composition.
        let promptEditor = LauncherPromptTextView(usingTextLayoutManager: false)
        promptEditor.frame = NSRect(x: 0, y: 0, width: 348, height: 22)
        promptEditor.isEditable = true
        promptEditor.isSelectable = true
        promptEditor.isRichText = false
        promptEditor.importsGraphics = false
        promptEditor.allowsUndo = true
        promptEditor.drawsBackground = false
        promptEditor.focusRingType = .none
        promptEditor.font = promptFont
        promptEditor.textColor = Self.primaryTextColor
        promptEditor.insertionPointColor = Self.insertionCaretColor
        promptEditor.defaultParagraphStyle = promptParagraph
        promptEditor.typingAttributes = [
            .font: promptFont,
            .foregroundColor: Self.primaryTextColor,
            .paragraphStyle: promptParagraph
        ]
        promptEditor.selectedTextAttributes = [
            .backgroundColor: NSColor(srgbRed: 0.24, green: 0.58, blue: 0.98, alpha: 0.38),
            .foregroundColor: NSColor.white
        ]
        promptEditor.isAutomaticQuoteSubstitutionEnabled = false
        promptEditor.isAutomaticDashSubstitutionEnabled = false
        promptEditor.isAutomaticTextReplacementEnabled = false
        promptEditor.isHorizontallyResizable = false
        promptEditor.isVerticallyResizable = true
        promptEditor.minSize = NSSize(width: 0, height: Self.minPromptEditorHeight)
        promptEditor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        promptEditor.autoresizingMask = [.width]
        promptEditor.textContainerInset = NSSize(width: 0, height: 1)
        promptEditor.textContainer?.lineFragmentPadding = 0
        promptEditor.textContainer?.widthTracksTextView = true
        promptEditor.textContainer?.containerSize = NSSize(width: 348.0, height: CGFloat.greatestFiniteMagnitude)
        promptScroll.documentView = promptEditor

        let placeholderAttr = NSAttributedString(
            string: "Ask SkyPilot…",
            attributes: [
                .font: NSFont.systemFont(ofSize: 13.5, weight: .regular),
                .foregroundColor: Self.placeholderTextColor
            ]
        )
        let placeholder = PassthroughTextField(labelWithAttributedString: placeholderAttr)
        placeholder.frame = NSRect(x: 51, y: 14, width: 340, height: 20)
        placeholder.lineBreakMode = .byTruncatingTail

        let mirrorField = PromptMirrorTextField(frame: promptScroll.frame)
        mirrorField.isEditable = true
        mirrorField.isBordered = false
        mirrorField.drawsBackground = false
        mirrorField.font = promptFont
        mirrorField.textColor = Self.primaryTextColor
        mirrorField.placeholderAttributedString = placeholderAttr
        mirrorField.usesSingleLineMode = false
        mirrorField.lineBreakMode = .byWordWrapping
        mirrorField.cell?.wraps = true
        mirrorField.cell?.isScrollable = false
        mirrorField.isHidden = true

        let status = LauncherStatusLabel(labelWithString: "Ready · ⌥Space to toggle")
        status.frame = NSRect(x: 51, y: 36, width: 348, height: 16)
        status.font = .systemFont(ofSize: 11.5, weight: .medium)
        status.textColor = Self.normalStatusTextColor
        status.lineBreakMode = .byTruncatingMiddle
        status.isHidden = true

        let sendBtn = Self.makeCircularIconButton(
            symbolName: "arrow.up",
            pointSize: 12,
            weight: .bold,
            toolTip: LauncherPresentation.label("发送 (Return)", "Send (Return)")
        )
        sendBtn.contentTintColor = NSColor(srgbRed: 0.96, green: 0.99, blue: 1.0, alpha: 1.0)
        sendBtn.layer?.backgroundColor = NSColor(srgbRed: 0.16, green: 0.56, blue: 0.98, alpha: 0.86).cgColor
        sendBtn.layer?.borderColor = NSColor(srgbRed: 0.52, green: 0.82, blue: 1.0, alpha: 0.72).cgColor
        sendBtn.isHidden = true

        let replyToggleBtn = Self.makeCircularIconButton(
            symbolName: "chevron.up",
            pointSize: 11,
            weight: .semibold,
            toolTip: LauncherPresentation.label("展开回复", "Expand reply")
        )
        replyToggleBtn.contentTintColor = NSColor(srgbRed: 0.88, green: 0.93, blue: 1.0, alpha: 0.90)
        replyToggleBtn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
        replyToggleBtn.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        replyToggleBtn.isHidden = true

        let micBtn = Self.makeCircularIconButton(
            symbolName: "mic.slash.fill",
            pointSize: 12.5,
            weight: .semibold,
            toolTip: LauncherPresentation.label("打开麦克风", "Turn on microphone")
        )

        let stopBtn = Self.makeCircularIconButton(
            symbolName: "stop.fill",
            pointSize: 13,
            weight: .bold,
            toolTip: LauncherPresentation.label("停止当前任务 (⌘⇧.)", "Stop current task (⌘⇧.)")
        )
        stopBtn.setAccessibilityLabel(LauncherPresentation.label("停止当前任务", "Stop current task"))
        stopBtn.sendAction(on: .leftMouseDown)

        let resultBtn = Self.makeSmallUtilityButton(
            symbolName: "xmark",
            toolTip: LauncherPresentation.label("关闭任务结果", "Dismiss task result")
        )
        resultBtn.isHidden = true

        // Below-header collapsible Model Reply & Transcript Drawer
        let divider = PassthroughDecorationView(frame: NSRect(x: 12, y: 48, width: 456, height: 1))
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.09).cgColor
        divider.isHidden = true

        let drawerHeader = LauncherStatusLabel(labelWithString: "SkyPilot")
        drawerHeader.font = .systemFont(ofSize: 11.5, weight: .semibold)
        drawerHeader.textColor = Self.normalStatusTextColor
        drawerHeader.lineBreakMode = .byTruncatingMiddle
        drawerHeader.isHidden = true

        let copyBtn = Self.makeSmallUtilityButton(
            symbolName: "doc.on.doc",
            toolTip: LauncherPresentation.label("复制回复", "Copy reply")
        )
        copyBtn.isHidden = true

        let dismissBtn = Self.makeSmallUtilityButton(
            symbolName: "trash",
            toolTip: LauncherPresentation.label("清空回复", "Clear replies")
        )
        dismissBtn.isHidden = true

        let replyScroll = NSScrollView(frame: NSRect(x: 14, y: 76, width: 452, height: 60))
        replyScroll.drawsBackground = false
        replyScroll.borderType = .noBorder
        replyScroll.hasVerticalScroller = true
        replyScroll.hasHorizontalScroller = false
        replyScroll.autohidesScrollers = true
        replyScroll.scrollerStyle = .overlay
        replyScroll.isHidden = true

        let replyView = LauncherReplyTextView(frame: NSRect(x: 0, y: 0, width: 452, height: 60))
        replyView.isEditable = false
        replyView.isSelectable = true
        replyView.isRichText = true
        replyView.drawsBackground = false
        replyView.focusRingType = .none
        replyView.isHorizontallyResizable = false
        replyView.isVerticallyResizable = true
        replyView.minSize = NSSize(width: 0, height: Self.minReplyViewportHeight)
        replyView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        replyView.autoresizingMask = [.width]
        replyView.textContainerInset = NSSize(width: 0, height: 2)
        replyView.textContainer?.lineFragmentPadding = 0
        replyView.textContainer?.widthTracksTextView = true
        replyView.textContainer?.containerSize = NSSize(width: 452.0, height: CGFloat.greatestFiniteMagnitude)
        replyView.selectedTextAttributes = [
            .backgroundColor: NSColor(srgbRed: 0.24, green: 0.58, blue: 0.98, alpha: 0.38),
            .foregroundColor: NSColor.white
        ]
        replyScroll.documentView = replyView

        self.glassView = glass
        self.orbView = orb
        self.promptScrollView = promptScroll
        self.promptTextView = promptEditor
        self.promptTextField = mirrorField
        self.statusLabel = status
        self.replyScrollView = replyScroll
        self.replyTextView = replyView
        self.sendButton = sendBtn
        self.replyToggleButton = replyToggleBtn
        self.copyReplyButton = copyBtn
        self.dismissReplyButton = dismissBtn
        self.microphoneButton = micBtn
        self.stopButton = stopBtn
        self.resultButton = resultBtn
        self.layoutContainerView = layoutContainer
        self.promptPlaceholderLabel = placeholder
        self.statusDotView = statusDot
        self.drawerDividerView = divider
        self.drawerHeaderLabel = drawerHeader
        self.promptMirrorField = mirrorField

        super.init(
            contentRect: initialRect,
            styleMask: [.borderless, .resizable, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        detailLabel.font = .systemFont(ofSize: 11)
        detailLabel.textColor = Self.normalStatusTextColor
        detailLabel.lineBreakMode = .byTruncatingTail
        detailLabel.isHidden = true
        sharingButton.isHidden = true
        sharingButton.target = self
        sharingButton.action = #selector(endSharing)
        sharingButton.contentTintColor = .white
        sharingButton.layer?.cornerRadius = 9
        sharingButton.layer?.backgroundColor = NSColor(srgbRed: 0.06, green: 0.41, blue: 0.56, alpha: 1).cgColor
        statusIcon.isHidden = true
        statusIcon.setAccessibilityElement(false)
        mirrorField.owner = self
        self.minSize = Self.minimumPanelSize
        self.maxSize = Self.maximumPanelSize
        self.appearance = NSAppearance(named: .darkAqua)
        self.isOpaque = false
        self.backgroundColor = .clear
        self.hasShadow = true
        self.level = .statusBar
        self.sharingType = allowScreenRecording ? .readOnly : .none
        self.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .transient,
            .ignoresCycle
        ]
        self.isReleasedWhenClosed = false
        self.hidesOnDeactivate = false
        self.isMovableByWindowBackground = false
        self.becomesKeyOnlyIfNeeded = true

        pendingScrollView.drawsBackground = false
        pendingScrollView.hasVerticalScroller = true
        pendingScrollView.autohidesScrollers = true
        pendingScrollView.documentView = pendingRows
        pendingScrollView.isHidden = true
        glass.autoresizingMask = [.width, .height]
        for subview in [
            orb,
            statusDot,
            promptScroll,
            placeholder,
            mirrorField,
            status,
            sendBtn,
            replyToggleBtn,
            micBtn,
            stopBtn,
            resultBtn,
            statusIcon,
            divider,
            drawerHeader,
            copyBtn,
            dismissBtn,
            pendingScrollView,
            replyScroll,
            detailLabel,
            sharingButton
        ] as [NSView] {
            layoutContainer.addSubview(subview)
        }
        glass.contentView.addSubview(layoutContainer)
        self.contentView = glass

        layoutContainer.onLayoutSubviews = { [weak self] containerBounds in
            self?.layoutCapsuleControls(in: containerBounds)
        }

        let menu = NSMenu()
        foldOrbMenuItem.keyEquivalentModifierMask = [.command]
        for item in [singleAppItem, reselectItem] {
            item.target = self
            menu.addItem(item)
        }
        reselectItem.isHidden = true
        showInRecordingItem.target = self
        showInRecordingItem.state = allowScreenRecording ? .on : .off
        menu.addItem(showInRecordingItem)
        menu.addItem(.separator())
        foldOrbMenuItem.target = self
        menu.addItem(foldOrbMenuItem)
        clearReplyMenuItem.target = self
        clearReplyMenuItem.isHidden = true
        menu.addItem(clearReplyMenuItem)
        for item in [clearHistoryItem, memoryItem] {
            item.target = self
            item.isHidden = true
            menu.addItem(item)
        }

        menu.delegate = self
        layoutContainer.menu = menu
        orb.menu = menu
        orb.toolTip = "点击折叠/展开迷你悬浮球 · 右键限定当前应用"
        orb.onOrbClicked = { [weak self] in
            self?.toggleOrbCollapse()
        }

        promptEditor.delegate = self
        promptEditor.onSubmitPrompt = { [weak self] in
            self?.submitCurrentPrompt()
        }
        promptEditor.onEmergencyStop = { [weak self] in
            self?.onEmergencyStop?()
        }
        promptEditor.onNavigateHistory = { [weak self] older in
            self?.navigatePromptHistory(older: older) ?? false
        }
        promptEditor.onToggleOrbCollapse = { [weak self] in
            self?.toggleOrbCollapse()
        }
        promptEditor.onFocusStateChanged = { [weak self] focused in
            if focused { self?.onPromptFocus?() }
            self?.updateGlassFocusTint(isFocused: focused)
        }

        sendBtn.target = self
        sendBtn.action = #selector(handleSendButtonClicked)
        replyToggleBtn.target = self
        replyToggleBtn.action = #selector(handleReplyToggleClicked)
        copyBtn.target = self
        copyBtn.action = #selector(handleCopyReplyClicked)
        dismissBtn.target = self
        dismissBtn.action = #selector(handleDismissReplyClicked)
        micBtn.target = self
        micBtn.action = #selector(handleMicrophoneButtonClicked)
        stopBtn.target = self
        stopBtn.action = #selector(handleStopButtonClicked)
        resultBtn.target = self
        resultBtn.action = #selector(handleResultButtonClicked)
        for field in [status, drawerHeader] {
            field.target = self
            field.wantsLayer = true
            field.addGestureRecognizer(NSClickGestureRecognizer(target: self, action: #selector(showResultDetails)))
        }

        updateMicrophoneState(isActive: false)
    }

    public override func setFrame(_ frameRect: NSRect, display flag: Bool) {
        let clampedSize: NSSize
        if isApplyingProgrammaticFrame {
            clampedSize = frameRect.size
        } else if glassForm == .orb {
            clampedSize = preferredOrbSize()
        } else {
            clampedSize = NSSize(
                width: min(max(frameRect.width, Self.minimumPanelSize.width), Self.maximumPanelSize.width),
                height: min(max(frameRect.height, Self.minimumPanelSize.height), Self.maximumPanelSize.height)
            )
            userPreferredComposerWidth = clampedSize.width
            if glassForm == .expanded, abs(frame.height - clampedSize.height) > 0.5 {
                userPreferredDrawerHeight = clampedSize.height
            }
        }
        let clampedRect = NSRect(origin: frameRect.origin, size: clampedSize)
        let sizeChanged = abs(clampedRect.width - frame.width) > 0.5 || abs(clampedRect.height - frame.height) > 0.5
        super.setFrame(clampedRect, display: flag)
        if sizeChanged {
            glassView.layoutSubtreeIfNeeded()
            layoutCapsuleControls(in: NSRect(origin: .zero, size: clampedSize))
            invalidateShadow()
        }
    }

    public override var canBecomeKey: Bool {
        true
    }

    public override var canBecomeMain: Bool {
        false
    }

    public override func orderFrontRegardless() {
        if orbView.isHidden {
            orbView.isHidden = false
        }
        super.orderFrontRegardless()
        onWindowVisibilityChanged?()
    }

    public override func orderOut(_ sender: Any?) {
        cancelMovement()
        orbView.isHidden = true
        super.orderOut(sender)
        onWindowVisibilityChanged?()
    }

    public override func resignKey() {
        super.resignKey()
        updateGlassFocusTint(isFocused: false)
    }

    public func menuWillOpen(_ menu: NSMenu) { trackingMenu = true }
    public func menuDidClose(_ menu: NSMenu) { trackingMenu = false }

    func relinquishPromptFocus() {
        guard firstResponder === promptTextView, !trackingMenu, !promptTextView.hasMarkedText() else { return }
        makeFirstResponder(nil)
        if isKeyWindow { resignKey() }
    }

    // MARK: - Public Presentation & Tri-State GlassForm Transitions

    public var preferredUnfoldedForm: LauncherGlassForm {
        resolvedComposerForm()
    }

    public func prepareForSummon() {
        if glassForm == .orb {
            setGlassForm(resolvedComposerForm(), focusEditor: false)
        }
    }

    public func positionAtTopCenter(of screen: NSScreen? = NSScreen.main ?? NSScreen.screens.first) {
        if placement != nil {
            resizeToFitCurrentState()
            return
        }
        let areas = screenAreas()
        let area = areas.first(where: { $0.frame == screen?.frame }) ?? areas.first
        let visible = area?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 875)
        orbOnRight = false
        expandsUp = false
        topCenterVisibleFrame = visible
        resizeToFitCurrentState()
        let size = frame.size
        let originX = round(visible.midX - size.width * 0.5)
        let originY = round(visible.maxY - size.height - Self.topSafeMargin)
        setFrameOrigin(NSPoint(x: originX, y: max(visible.minY + 8, originY)))
    }

    public func showLauncher(focusPrompt: Bool = true, reposition: Bool = true) {
        if orbView.isHidden {
            orbView.isHidden = false
        }
        if focusPrompt && glassForm == .orb {
            setGlassForm(resolvedComposerForm(), focusEditor: false)
        }
        if reposition { positionAtTopCenter() }
        orderFrontRegardless()
        if focusPrompt && glassForm != .orb {
            focusPromptEditor()
        }
        onWindowVisibilityChanged?()
    }

    public func hideLauncher() {
        updateGlassFocusTint(isFocused: false)
        orderOut(nil)
    }

    public func toggleLauncher() {
        if isVisible {
            if glassForm == .orb {
                setGlassForm(resolvedComposerForm(), focusEditor: true)
            } else {
                hideLauncher()
            }
        } else {
            showLauncher(focusPrompt: true)
        }
    }

    public func toggleOrbCollapse() {
        if glassForm == .orb {
            setGlassForm(resolvedComposerForm(), focusEditor: true)
        } else {
            setGlassForm(.orb, focusEditor: false)
        }
    }

    public func setGlassForm(_ targetForm: LauncherGlassForm, focusEditor: Bool = false) {
        if targetForm != .expanded { closeMemory() }
        let resolvedTarget: LauncherGlassForm
        switch targetForm {
        case .orb:
            resolvedTarget = .orb
        case .collapsed:
            resolvedTarget = .collapsed
        case .expanded:
            resolvedTarget = hasDrawerContent ? .expanded : .collapsed
        }

        if resolvedTarget == .expanded {
            isReplyDrawerCollapsed = false
            hasUnreadReplyInOrb = false
        } else if resolvedTarget == .collapsed && hasDrawerContent {
            isReplyDrawerCollapsed = true
        }

        glassForm = resolvedTarget
        refreshDrawerHeaderAndControls()
        foldOrbMenuItem.title = (resolvedTarget == .orb) ? "展开悬浮输入框" : "折叠为迷你悬浮球"

        if resolvedTarget == .orb {
            makeFirstResponder(nil)
            updateGlassFocusTint(isFocused: false)
            if isKeyWindow {
                resignKey()
            }
        }
        resizeToFitCurrentState(preserveHorizontalCenter: true)
        if resolvedTarget != .orb && focusEditor {
            focusPromptEditor()
        }
        refreshStatusIndicatorAppearance()
        onWindowVisibilityChanged?()
    }

    // MARK: - Manual placement

    private var manualPosition: (center: CGPoint, area: LauncherPlacement.Area)? {
        if let drag { return (drag.center ?? drag.initialCenter, drag.area) }
        guard let placement else { return nil }
        let areas = screenAreas()
        guard let area = areas.first(where: { $0.displayID == placement.displayID }) ?? areas.first else { return nil }
        var center = placement.center(in: area.visibleFrame)
        if let snap { center.x = snap.from.x + (center.x - snap.from.x) * snap.spring.progress }
        return (center, area)
    }

    func cancelMovement() {
        drag = nil
        snapLink?.invalidate()
        snapLink = nil
        snap = nil
    }

    func restorePlacement(recenter: Bool = true) {
        let needsLayout = recenter || placement != nil || drag?.center != nil
        cancelMovement()
        if needsLayout { positionAtTopCenter() }
    }

    @discardableResult
    func trackDrag(_ event: NSEvent) -> Bool {
        let point = convertPoint(toScreen: event.locationInWindow)
        if event.type == .leftMouseDown {
            let caughtSnap = snap != nil
            cancelMovement()
            let areas = screenAreas()
            guard let area = areas.first(where: { $0.frame.contains(point) }) ?? areas.first else { return false }
            drag = LauncherPlacement.Drag(start: point, initialCenter: orbCenter, caughtSnap: caughtSnap,
                                          areas: areas, area: area, samples: [(point.x, event.timestamp)])
            return false
        }
        guard var drag else { return true }
        let previousDisplay = drag.area.displayID
        drag.move(to: point, time: event.timestamp)
        let released = event.type == .leftMouseUp
        self.drag = released ? nil : drag
        guard let center = drag.center else {
            if released && drag.caughtSnap {
                placement = LauncherPlacement(area: drag.area, orbCenter: drag.initialCenter)
            }
            return false
        }
        if released {
            let reduced = reduceMotion()
            let lateral = abs(point.x - drag.start.x) > abs(point.y - drag.start.y)
            let target = LauncherPlacement.landing(center: center, velocity: reduced || !lateral ? 0 : drag.velocity,
                                                   visibleFrame: drag.area.visibleFrame)
            placement = LauncherPlacement(area: drag.area, orbCenter: target)
            if !reduced && abs(target.x - center.x) > 0.5 {
                snap = (center, FlightSpring(show: true), CACurrentMediaTime())
                let link = displayLink(target: self, selector: #selector(tickSnap))
                link.add(to: .main, forMode: .common)
                snapLink = link
            }
        }
        resizeToFitCurrentState(moving: drag.area.displayID == previousDisplay)
        return true
    }

    @objc private func tickSnap(_ link: CADisplayLink) {
        guard let last = snap?.lastTime else { return }
        snap?.lastTime = link.targetTimestamp
        advanceSnap(by: link.targetTimestamp - last)
    }

    func advanceSnap(by dt: TimeInterval) {
        guard snap != nil else { return }
        snap?.spring.advance(by: dt * 1.65)
        if snap?.spring.progress == 1 || reduceMotion() { cancelMovement() }
        resizeToFitCurrentState(moving: true)
    }

    // MARK: - Prompt Input & Submission

    public func setPromptText(_ newText: String) {
        guard !isSynchronizingPromptText else { return }
        isSynchronizingPromptText = true
        defer { isSynchronizingPromptText = false }

        if promptTextView.string != newText {
            promptTextView.string = newText
            applyPromptTypingAttributes()
        }
        promptHistoryCursor = nil
        handlePromptContentUpdated()
    }

    public func submitCurrentPrompt() {
        guard !promptTextView.hasMarkedText() else { return }
        let draft = promptTextView.string
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard draft.utf16.count <= LauncherPresentation.inputLimit else {
            showInputLimit()
            return
        }

        if promptHistory.last != draft {
            promptHistory.append(draft)
            clearHistoryItem.isHidden = false
            if promptHistory.count > Self.maxPromptHistoryEntries {
                promptHistory.removeFirst(promptHistory.count - Self.maxPromptHistoryEntries)
            }
        }
        promptHistoryCursor = nil
        stashedLiveDraft = ""

        setPromptText(shelvedDraft ?? "")
        shelvedDraft = nil
        unsentDraft = nil
        makeFirstResponder(nil)
        updateGlassFocusTint(isFocused: false)
        if isKeyWindow { resignKey() }
        onSubmitPrompt?(trimmed)
    }

    func showInputLimit() {
        activity.draftTooLong = true
        refreshPresentation()
    }

    func restoreUnsentPrompt(_ text: String) {
        let draft = promptHistory.last.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines) == text ? $0 : nil } ?? text
        if promptText.isEmpty && !promptTextView.hasMarkedText() {
            setPromptText(draft)
        } else {
            unsentDraft = draft
            refreshPresentation()
        }
    }

    func updatePendingTasks(_ tasks: [PendingTask]) {
        guard !tasks.isEmpty || pendingHeight > 0 else { return }
        pendingRows.subviews.forEach { $0.removeFromSuperview() }
        let width = Self.minimumPanelSize.width - 40
        pendingRows.frame.size = NSSize(width: width, height: CGFloat(tasks.count) * 28)
        for (i, task) in tasks.enumerated() {
            let y = CGFloat(i) * 28
            let state = task.state == .queued ? LauncherPresentation.label("排队", "Queued") : LauncherPresentation.label("已暂停", "Paused")
            let count = task.verified.map { " \($0)" + (task.total.map { "/\($0)" } ?? "") } ?? ""
            let after = task.afterTaskId.map { LauncherPresentation.label(" · 等 #\($0)", " · After #\($0)") } ?? ""
            let title = "#\(task.taskId)  \(LauncherPresentation.activityLabels(task.activity).name)\(count) · \(state)\(after)"
            let label = NSTextField(labelWithString: title)
            label.toolTip = title
            label.font = .systemFont(ofSize: 12, weight: .medium)
            label.textColor = Self.normalStatusTextColor
            label.lineBreakMode = .byTruncatingTail
            label.frame = NSRect(x: 0, y: y + 5, width: width - 62, height: 18)
            label.autoresizingMask = [.width]
            pendingRows.addSubview(label)
            for resume in [true, false] {
                let name = resume ? LauncherPresentation.label("继续", "Resume") : LauncherPresentation.label("移除", "Remove")
                let button = Self.makeSmallUtilityButton(symbolName: resume ? "play.fill" : "xmark", toolTip: name + " " + title)
                button.tag = task.taskId
                button.target = self
                button.action = resume ? #selector(resumePendingTask) : #selector(dismissPendingTask)
                button.frame.origin = CGPoint(x: width - (resume ? 56 : 28), y: y + 3)
                button.autoresizingMask = [.minXMargin]
                pendingRows.addSubview(button)
            }
        }
        refreshPresentation()
    }

    @objc private func resumePendingTask(_ sender: NSButton) {
        onTaskControl?(.init(action: .resume, taskId: sender.tag))
    }

    @objc private func dismissPendingTask(_ sender: NSButton) {
        onTaskControl?(.init(action: .dismiss, taskId: sender.tag))
    }

    func updateSessionModels(live: String, cua: String) {
        sessionModels = "Live  " + live + "  ·  CUA  " + cua
        modelSessionActive = true
        rebuildReplyAttributedText()
    }

    func endModelSession() {
        guard modelSessionActive else { return }
        modelSessionActive = false
        rebuildReplyAttributedText()
    }

    // MARK: - Conversation Transcript & Reply Drawer Management

    public func recordUserPrompt(_ text: String) {
        // A deliberate submission starts a new request even when repeating the same words.
        clearTaskReceipt()
        lastUserRequest = nil
        discardPartialSpeech()
        beginRequest(text)
        appendTranscript(role: .user, text: text)
    }

    func discardPartialSpeech() {
        partialSpeech.removeAll()
    }

    private func beginRequest(_ text: String) {
        guard lastUserRequest != text else { return }
        if let receiptRequest, receiptRequest != text {
            clearTaskReceipt()
            onDismissTaskReceipt?()
            refreshPresentation()
        }
        if activity.receipt == nil {
            lastReceipt = nil
        } else {
            receiptRequest = text
        }
        lastUserRequest = text
        isReplyDrawerCollapsed = false
    }

    @discardableResult
    public func recordTranscript(role: TranscriptRole, text: String, isFinal: Bool) -> Bool {
        // Some providers finish a turn with an empty final after a cumulative partial.
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { partialSpeech[role] = trimmed }
        guard isFinal, let final = partialSpeech.removeValue(forKey: role) else { return false }
        if role == .user {
            beginRequest(final)
        } else if final != lastReceipt?.text {
            appendTranscript(role: role, text: final)
        }
        return true
    }

    private func appendTranscript(role: TranscriptRole, text trimmed: String, isReceipt: Bool = false) {
        transcriptEntries.append(LauncherTranscriptEntry(role: role, text: trimmed, isFinal: true))
        if transcriptEntries.count > Self.maxStoredTranscriptEntries {
            transcriptEntries.removeFirst(transcriptEntries.count - Self.maxStoredTranscriptEntries)
        }

        clearReplyMenuItem.isHidden = transcriptEntries.isEmpty

        if role == .assistant {
            latestAssistantReply = trimmed
            if glassForm == .orb || isReplyDrawerCollapsed || (isReceipt && glassForm == .collapsed) || promptTextView.hasMarkedText() {
                hasUnreadReplyInOrb = true
            } else {
                glassForm = .expanded
                hasUnreadReplyInOrb = false
            }
        }

        rebuildReplyAttributedText()
    }

    public func toggleReplyDrawer() {
        guard hasDrawerContent else { return }
        setGlassForm(glassForm == .expanded ? .collapsed : .expanded)
    }

    public func clearTranscript() {
        closeMemory()
        clearTaskReceipt()
        discardPartialSpeech()
        transcriptEntries.removeAll()
        lastUserRequest = nil
        lastReceipt = nil
        latestAssistantReply = ""
        isReplyDrawerCollapsed = false
        hasUnreadReplyInOrb = false
        clearReplyMenuItem.isHidden = true
        if activity.notice == .none { activity.statusText = "Ready · ⌥Space to toggle" }
        if glassForm == .expanded {
            glassForm = .collapsed
        }
        rebuildReplyAttributedText()
    }

    @discardableResult
    public func copyLatestReplyToPasteboard() -> String? {
        if let selectedRange = replyTextView.selectedRanges.first?.rangeValue,
           selectedRange.length > 0,
           let nsText = replyTextView.string as NSString?,
           NSMaxRange(selectedRange) <= nsText.length {
            let selected = nsText.substring(with: selectedRange).trimmingCharacters(in: .whitespacesAndNewlines)
            if !selected.isEmpty {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(selected, forType: .string)
                flashCopyButtonCheckmark()
                return selected
            }
        }

        let assistantTexts = transcriptEntries
            .filter { $0.role == .assistant && !$0.text.isEmpty }
            .map(\.text)
        let payload = assistantTexts.last ?? latestAssistantReply
        guard !payload.isEmpty else { return nil }

        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(payload, forType: .string)
        flashCopyButtonCheckmark()
        return payload
    }

    // MARK: - Microphone, Activity & Status Updates

    func updateSharing(screen: Bool, systemAudio: Bool) {
        activity.screenSharing = screen
        activity.systemAudioSharing = systemAudio
        refreshPresentation()
    }

    func updateMicrophoneLevel(_ level: Float) {
        orbView.speechLevel = level
        let hearing = level > 0 && isMicrophoneActive
        if hearing != activity.receivingSpeech {
            activity.receivingSpeech = hearing
            refreshPresentation()
        }
    }

    public func updateMicrophoneState(isActive: Bool, isConnecting: Bool = false) {
        activity.microphone = isActive ? .listening : (isConnecting ? .connecting : .off)
        let symbolName = isActive ? "mic.fill" : (isConnecting ? "xmark.circle" : "mic.slash.fill")
        let label = isActive ? LauncherPresentation.label("关闭麦克风", "Turn off microphone")
            : (isConnecting ? LauncherPresentation.label("取消连接麦克风", "Cancel microphone connection")
               : LauncherPresentation.label("打开麦克风", "Turn on microphone"))
        microphoneButton.toolTip = label
        microphoneButton.setAccessibilityLabel(label)
        Self.applySymbol(symbolName, pointSize: 13, weight: .semibold, to: microphoneButton, fallbackTitle: isActive ? "Mic" : "Mute")

        if isActive {
            microphoneButton.contentTintColor = NSColor(srgbRed: 0.42, green: 0.92, blue: 1.0, alpha: 1.0)
            microphoneButton.layer?.backgroundColor = NSColor(
                srgbRed: 0.08,
                green: 0.58,
                blue: 0.96,
                alpha: 0.36
            ).cgColor
            microphoneButton.layer?.borderColor = NSColor(
                srgbRed: 0.35,
                green: 0.82,
                blue: 1.0,
                alpha: 0.72
            ).cgColor
        } else {
            microphoneButton.contentTintColor = NSColor(srgbRed: 0.90, green: 0.94, blue: 1.0, alpha: 0.90)
            microphoneButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.11).cgColor
            microphoneButton.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        }
        if !isActive {
            activity.receivingSpeech = false
            orbView.speechLevel = 0.0
        }
        refreshPresentation()
    }

    public func updateStatusText(_ text: String) {
        updateStatusText(text, notice: .none)
    }

    func updateStatusText(_ text: String, notice: LauncherPresentation.Notice) {
        let refreshDetails = activity.notice.isDeliveryFailure || notice.isDeliveryFailure || notice == .connecting && sessionModels != nil
        activity.statusText = text
        activity.notice = notice
        if notice == .connecting {
            lastReceipt = nil
            sessionModels = nil
        }
        updateWaitTimer()
        if refreshDetails { rebuildReplyAttributedText() } else { refreshPresentation() }
    }

    private func updateWaitTimer() {
        let waiting = activity.notice.isConnecting || activity.taskView?.phase == .thinking
        guard waiting != (activity.waitStartedAt != nil) else { return }
        slowWaitTask?.cancel()
        activity.waitStartedAt = waiting ? presentationTime() : nil
        if waiting {
            slowWaitTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(3))
                if !Task.isCancelled { self?.refreshPresentation() }
            }
        }
    }

    func updateConfirmation(_ confirming: Bool) {
        guard activity.confirming != confirming else { return }
        activity.confirming = confirming
        refreshPresentation()
    }

    func clearTaskReceipt() {
        receiptExpiryTask?.cancel()
        activity.receipt = nil
        receiptRequest = nil
    }

    private func showReceipt(_ result: TaskReceipt) {
        clearTaskReceipt()
        // Keep the wire value for deduplication when the gateway acknowledges a local stop.
        lastReceipt = result
        // A tool may settle during interim speech, before the final user transcript.
        if partialSpeech[.user] == nil {
            receiptRequest = activity.task ?? lastUserRequest
        }
        let stopped = result == Self.stoppedReceipt
        let receipt = stopped ? TaskReceipt(kind: .info, text: LauncherPresentation.label("已停止", "Stopped")) : result
        activity.receipt = receipt
        if !stopped {
            let summary = completedSteps.count > 1 ? completedSteps.joined(separator: " → ") + "\n" : ""
            appendTranscript(role: .assistant, text: summary + receipt.text, isReceipt: true)
        }
        if isVisible {
            NSAccessibility.post(element: self, notification: .announcementRequested, userInfo: [
                .announcement: receipt.text, .priority: NSAccessibilityPriorityLevel.medium.rawValue
            ])
        }
        if receipt.kind != .paused {
            let duration: Duration = stopped ? .seconds(1) : .milliseconds(2_200)
            receiptExpiryTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: duration, clock: .continuous)
                guard !Task.isCancelled, let self else { return }
                self.activity.receipt = nil
                self.refreshPresentation()
            }
        }
    }

    func showStopped() {
        titleRevealTask?.cancel()
        activity.startedAt = nil
        activity.taskView = nil
        updateWaitTimer()
        activity.task = nil
        activity.stage = nil
        completedSteps.removeAll()
        discardPartialSpeech()
        orbView.interactionStatus = .idle
        showReceipt(Self.stoppedReceipt)
        refreshPresentation()
    }

    func pulseShortcut() {
        if activity.receipt != nil {
            clearTaskReceipt()
            refreshPresentation()
        }
        guard !reduceMotion() else { return }
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.6
        pulse.toValue = 1.0
        pulse.duration = 0.16
        orbView.layer?.add(pulse, forKey: "shortcut")
    }

    func updateTaskAction(_ kind: DesktopActionKind, commandId: String) {
        guard activity.task != nil else { return }
        let step: String
        switch kind {
        case .click, .doubleClick, .rightClick: step = LauncherPresentation.label("点击", "Click")
        case .type: step = LauncherPresentation.label("输入", "Type")
        case .scroll: step = LauncherPresentation.label("滚动", "Scroll")
        case .drag: step = LauncherPresentation.label("拖动", "Drag")
        case .hotkey: step = LauncherPresentation.label("快捷键", "Shortcut")
        case .authorizeOpen: step = LauncherPresentation.label("打开应用", "Open app")
        case .inspect: step = LauncherPresentation.label("查看界面", "Inspect screen")
        default: return
        }
        activity.stage = (commandId, step)
        refreshPresentation()
    }

    func completeTaskAction(_ commandId: String) {
        guard let stage = activity.stage, stage.commandId == commandId else { return }
        guard completedSteps.last != stage.title else { return }
        completedSteps.append(stage.title)
        if completedSteps.count > 3 { completedSteps.removeFirst() }
    }

    public func updateActivityStatus(status: InteractionStatus, activeTask: String?, receipt: TaskReceipt? = nil,
                                     taskView: TaskView? = nil) {
        let newRun = taskView != nil && taskView?.runId != activity.taskView?.runId
        if newRun {
            activity.waitStartedAt = nil
            slowWaitTask?.cancel()
        }
        let trimmed = activeTask?.trimmingCharacters(in: .whitespacesAndNewlines)
        let task = trimmed?.isEmpty == false ? trimmed : nil
        let running = taskView?.isActive == true
        let working = running || status == .inProgress || task != nil
        let starting = working && (newRun || activity.startedAt == nil || (taskView == nil && task != nil && activity.receipt != nil))
        let changed = taskView != activity.taskView
        if newRun || taskView == nil && task != nil || changed && !running && receipt == nil {
            clearTaskReceipt()
            lastReceipt = nil
        }
        if running && (receipt != nil || changed) { activity.receipt = receipt }
        activity.taskView = taskView
        updateWaitTimer()
        if !working {
            titleRevealTask?.cancel()
            activity.startedAt = nil
        } else if starting {
            titleRevealTask?.cancel()
            activity.startedAt = presentationTime()
            titleRevealTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: LauncherPresentation.titleDelay, clock: .continuous)
                guard !Task.isCancelled, let self else { return }
                self.refreshPresentation()
            }
        }
        if !running, task == nil, let receipt, receipt != lastReceipt {
            showReceipt(receipt)
        }
        if newRun || task != activity.task {
            activity.stage = nil
            completedSteps.removeAll()
        }
        activity.task = task
        orbView.interactionStatus = working ? .inProgress : .idle
        refreshPresentation()
    }

    public func updateSpeechAndInteraction(speechLevel: Float, status: InteractionStatus) {
        orbView.speechLevel = speechLevel
        if activity.task == nil, orbView.interactionStatus != status {
            updateActivityStatus(status: status, activeTask: nil)
        }
    }

    // MARK: - NSTextViewDelegate & Actions

    public func textDidChange(_ notification: Notification) {
        guard !isSynchronizingPromptText else { return }
        promptHistoryCursor = nil
        handlePromptContentUpdated()
    }

    func updateSingleAppMode(_ enabled: Bool) {
        singleAppItem.state = enabled ? .on : .off
        reselectItem.isHidden = !enabled
        activity.singleApp = enabled
        refreshPresentation()
    }

    @objc private func toggleSingleApp() {
        onSetSingleAppMode?(singleAppItem.state == .off)
    }

    @objc private func reselectWindow() {
        onSetSingleAppMode?(true)
    }

    @objc private func handleToggleOrbModeMenu() {
        toggleOrbCollapse()
    }

    @objc private func handleToggleScreenRecordingVisibilityMenu() {
        onToggleScreenRecordingVisibility?()
    }

    func updateScreenRecordingVisibilityState(_ isVisible: Bool) {
        showInRecordingItem.state = isVisible ? .on : .off
    }

    @objc private func handleSendButtonClicked() {
        submitCurrentPrompt()
    }

    @objc private func handleReplyToggleClicked() {
        toggleReplyDrawer()
    }

    @objc private func handleCopyReplyClicked() {
        _ = copyLatestReplyToPasteboard()
    }

    @objc private func handleDismissReplyClicked() {
        clearTranscript()
    }

    @objc private func clearTypedHistory() {
        if promptHistoryCursor != nil && !promptTextView.hasMarkedText() { setPromptText(stashedLiveDraft) }
        promptHistory.removeAll()
        promptHistoryCursor = nil
        stashedLiveDraft = ""
        clearHistoryItem.isHidden = true
    }

    @objc private func openMemory() {
        guard onMemoryControl != nil else { return }
        if !managingMemory {
            replyOrigin = replyScrollView.contentView.bounds.origin
            replyScrollView.documentView = memoryRows
        }
        if memoryRequest == nil { requestMemory(.init(action: .list)) }
        else { renderMemory() }
        setGlassForm(.expanded)
    }

    @objc private func closeMemory() {
        guard managingMemory else { return }
        memoryRows.subviews.forEach { $0.removeFromSuperview() }
        memoryNotes.removeAll()
        memoryReview = nil
        replyScrollView.documentView = replyTextView
        refreshPresentation()
        replyScrollView.contentView.scroll(to: replyOrigin)
    }

    private func requestMemory(_ control: MemoryControl) {
        if memoryRequest != nil { return }
        memoryRequest = control.action
        memoryReview = nil
        renderMemory()
        onMemoryControl?(control)
    }

    func receiveMemory(deleted: Int?, notes: [String] = []) {
        guard let action = memoryRequest else { return }
        memoryRequest = nil
        guard managingMemory else { return }
        memoryNotes = notes
        guard let deleted else {
            renderMemory(message: LauncherPresentation.label("结果未确认，请重新打开核对", "Reopen to check the result."), failed: true)
            return
        }
        let result = action == .clearCompleted
            ? LauncherPresentation.label("已清理 \(deleted) 个已结束任务", deleted == 1 ? "Cleared 1 ended task" : "Cleared \(deleted) ended tasks")
            : LauncherPresentation.label("已删除 \(deleted) 条笔记", deleted == 1 ? "Deleted 1 note" : "Deleted \(deleted) notes")
        renderMemory(message: action == .list ? nil : result)
    }

    @objc private func reviewMemory(_ sender: NSButton) {
        memoryReview = sender.tag == 0 ? .init(action: .clearCompleted) : .init(action: .deleteNote, path: memoryNotes[sender.tag - 1])
        renderMemory()
    }

    @objc private func confirmMemory() {
        if let memoryReview { requestMemory(memoryReview) }
    }

    @objc private func cancelMemoryReview() {
        memoryReview = nil
        renderMemory()
    }

    private func renderMemory(message: String? = nil, failed: Bool = false) {
        memoryRows.subviews.forEach { $0.removeFromSuperview() }
        let width = Self.minimumPanelSize.width - 40
        memoryRows.frame.size.width = width
        var y: CGFloat = 0
        func label(_ text: String, reserved: CGFloat = 0, wrap: NSLineBreakMode = .byTruncatingMiddle) {
            let field = NSTextField(wrappingLabelWithString: text)
            field.font = .systemFont(ofSize: 12)
            field.toolTip = text
            field.lineBreakMode = wrap
            field.preferredMaxLayoutWidth = width - reserved
            let height = wrap == .byTruncatingMiddle ? 28 : ceil(field.intrinsicContentSize.height) + 12
            field.frame = CGRect(x: 0, y: y + 6, width: width - reserved, height: height - 6)
            field.autoresizingMask = [.width]
            memoryRows.addSubview(field)
            y += height
        }
        func button(_ title: String, _ action: Selector, right: Bool = false, tag: Int = 0, hint: String? = nil) {
            let button = FirstMouseButton(title: title, target: self, action: action)
            button.bezelStyle = .rounded
            button.controlSize = .small
            button.tag = tag
            button.toolTip = hint
            button.setAccessibilityLabel(hint ?? title)
            button.sizeToFit()
            button.frame.origin = CGPoint(x: right ? width - button.frame.width : 0, y: y + 1)
            if right { button.autoresizingMask = [.minXMargin] }
            memoryRows.addSubview(button)
        }
        button(LauncherPresentation.label("返回回复", "Back to replies"), #selector(closeMemory), right: true)
        label(LauncherPresentation.label("本机记忆 · 当前 AGH 档案", "Local memory · This AGH profile"), reserved: 112)
        if let message { label(message) }
        if memoryRequest != nil {
            label(LauncherPresentation.label("正在读取本机记录…", "Checking local records…"))
        } else if let memoryReview {
            if let path = memoryReview.path {
                label(LauncherPresentation.label("仅删除这条共享笔记", "Delete only this shared note"))
                label(path, wrap: .byCharWrapping)
                button(LauncherPresentation.label("确认删除", "Delete note"), #selector(confirmMemory))
            } else {
                label(LauncherPresentation.label(
                    "删除已完成和已移除任务的历史及专属笔记。保留未完成任务、依赖和共享笔记。",
                    "Remove ended tasks, their history and task notes. Keep unfinished work, dependencies and shared notes."
                ), wrap: .byWordWrapping)
                button(LauncherPresentation.label("确认清理", "Confirm cleanup"), #selector(confirmMemory))
            }
            button(LauncherPresentation.label("取消", "Cancel"), #selector(cancelMemoryReview), right: true)
            y += 28
        } else if !failed {
            button(LauncherPresentation.label("清理已结束任务", "Clear ended tasks"), #selector(reviewMemory))
            y += 28
            label(LauncherPresentation.label("共享笔记", "Shared notes") + " · \(memoryNotes.count)")
            for (index, path) in memoryNotes.enumerated() {
                let title = LauncherPresentation.label("删除", "Delete")
                button(title, #selector(reviewMemory), right: true, tag: index + 1, hint: title + " " + path)
                label(path, reserved: 80)
            }
        }
        memoryRows.frame.size.height = y
        refreshPresentation()
        replyScrollView.contentView.scroll(to: .zero)
    }

    @objc private func handleMicrophoneButtonClicked() {
        onToggleMicrophone?()
    }

    @objc private func handleStopButtonClicked() {
        onEmergencyStop?()
    }

    @objc private func endSharing() { onEndSharing?() }

    private var canRetrieveDraft: Bool {
        unsentDraft != nil && (notice == .unsent || notice == .warning) && activity.taskView?.isActive != true
    }

    @objc private func handleResultButtonClicked() {
        if canRetrieveDraft, let unsentDraft {
            guard !promptTextView.hasMarkedText() else { return }
            shelvedDraft = promptHistoryCursor == nil ? promptText : stashedLiveDraft
            self.unsentDraft = nil
            setPromptText(unsentDraft)
            if notice == .unsent {
                updateStatusText(LauncherPresentation.label("编辑后重试 · ⌥↓ 返回新草稿", "Edit to retry · ⌥↓ returns to draft"), notice: .unsent)
            } else {
                refreshPresentation()
            }
            return
        }
        if let task = activity.taskView, task.isActive || task.phase == .paused && presentation.result?.kind == .paused {
            onTaskControl?(.init(action: task.isActive ? .pause : .resume, runId: task.runId))
            return
        }
        guard let result = presentation.result else { return }
        clearTaskReceipt()
        refreshPresentation()
        if result.kind == .paused {
            if let onTaskControl { onTaskControl(.init(action: .resume)) }
            else { onSubmitPrompt?("继续") }
        } else {
            onDismissTaskReceipt?()
        }
    }

    @objc private func showResultDetails() {
        guard presentation.result != nil else { return }
        setGlassForm(.expanded)
    }

    // MARK: - Adaptive Layout & Height Measurement

    private func resolvedComposerForm() -> LauncherGlassForm {
        (!transcriptEntries.isEmpty && !isReplyDrawerCollapsed) ? .expanded : .collapsed
    }

    private func preferredOrbSize() -> NSSize {
        var width = presentation.orbWidth
        if presentation.result != nil {
            let controls = 1 + (presentation.showsStop ? 1 : 0) + (presentation.showsMicrophone ? 1 : 0)
            let fixed: CGFloat = 46 + 18 + CGFloat(controls) * 34 + 9
            // NSTextField's intrinsic width omits the two 2 pt cell insets and pixel rounding.
            let textWidth = min(144, ceil(statusLabel.intrinsicContentSize.width) + 5)
            width = max(width, fixed + textWidth)
        }
        return NSSize(width: width, height: Self.miniOrbSize.height)
    }

    private func shouldShowInlineStatusStrip() -> Bool {
        glassForm != .orb && presentation.showsTitle
    }

    private func computeHeaderActionMetrics(in totalWidth: CGFloat) -> (
        orbFrame: NSRect,
        editorX: CGFloat,
        editorWidth: CGFloat,
        sendX: CGFloat?,
        toggleX: CGFloat?,
        micX: CGFloat,
        stopX: CGFloat,
        btnSize: CGFloat
    ) {
        let sidePad: CGFloat = 11.0
        let orbSize: CGFloat = 30.0
        let orbFrame = NSRect(x: sidePad, y: 9.0, width: orbSize, height: orbSize)

        let btnSize: CGFloat = 28.0
        let btnGap: CGFloat = 6.0
        let stopX = round(totalWidth - sidePad - btnSize)
        let micX = round(stopX - btnGap - btnSize)
        var leftMostActionX = micX

        var toggleX: CGFloat? = nil
        if hasDrawerContent {
            let x = round(leftMostActionX - btnGap - btnSize)
            toggleX = x
            leftMostActionX = x
        }

        var sendX: CGFloat? = nil
        let hasDraft = !promptTextView.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasDraft {
            let x = round(leftMostActionX - btnGap - btnSize)
            sendX = x
            leftMostActionX = x
        }

        let editorX = round(orbFrame.maxX + 10.0)
        let editorRight = max(editorX + 80.0, round(leftMostActionX - 10.0))
        let editorWidth = editorRight - editorX

        if orbOnRight {
            let orb = NSRect(x: totalWidth - orbFrame.maxX, y: orbFrame.minY, width: orbSize, height: orbSize)
            func buttonX(_ x: CGFloat) -> CGFloat { totalWidth - x - btnSize }
            return (orb, totalWidth - editorRight, editorWidth, sendX.map(buttonX), toggleX.map(buttonX),
                    buttonX(micX), buttonX(stopX), btnSize)
        }
        return (orbFrame, editorX, editorWidth, sendX, toggleX, micX, stopX, btnSize)
    }

    private func measuredPromptEditorNaturalHeight(forWidth width: CGFloat) -> CGFloat {
        let safeWidth = max(64.0, width)
        if promptTextView.string.isEmpty && !promptTextView.hasMarkedText() {
            return Self.minPromptEditorHeight
        }
        guard let container = promptTextView.textContainer,
              let layoutManager = promptTextView.layoutManager
        else {
            return Self.minPromptEditorHeight
        }
        if abs(container.containerSize.width - safeWidth) > 0.5 {
            container.containerSize = NSSize(width: safeWidth, height: .greatestFiniteMagnitude)
        }
        if abs(promptTextView.frame.width - safeWidth) > 0.5 {
            promptTextView.frame.size.width = safeWidth
        }
        layoutManager.ensureLayout(for: container)
        let used = layoutManager.usedRect(for: container)
        let rawHeight = ceil(used.height + promptTextView.textContainerInset.height * 2.0)
        return max(Self.minPromptEditorHeight, rawHeight)
    }

    private func measuredReplyNaturalHeight(forWidth width: CGFloat) -> CGFloat {
        if managingMemory { return memoryRows.frame.height }
        let safeWidth = max(80.0, width)
        guard hasDrawerContent,
              let container = replyTextView.textContainer,
              let layoutManager = replyTextView.layoutManager
        else {
            return Self.minReplyViewportHeight
        }
        if abs(container.containerSize.width - safeWidth) > 0.5 {
            container.containerSize = NSSize(width: safeWidth, height: .greatestFiniteMagnitude)
        }
        if abs(replyTextView.frame.width - safeWidth) > 0.5 {
            replyTextView.frame.size.width = safeWidth
        }
        layoutManager.ensureLayout(for: container)
        let used = layoutManager.usedRect(for: container)
        let rawHeight = ceil(used.height + replyTextView.textContainerInset.height * 2.0 + 2.0)
        return max(Self.minReplyViewportHeight, rawHeight)
    }

    private var detailHeight: CGFloat { presentation.showsTitle && presentation.detail != nil ? 17 : 0 }
    private var stripHeight: CGFloat { (resultButton.isHidden ? 27 : 36) + detailHeight }

    private func preferredComposerPanelSize(forWidth rawWidth: CGFloat) -> NSSize {
        let w = min(max(rawWidth, Self.minimumPanelSize.width), Self.maximumPanelSize.width)
        let metrics = computeHeaderActionMetrics(in: w)
        let naturalPromptH = measuredPromptEditorNaturalHeight(forWidth: metrics.editorWidth)
        let promptViewportH = min(Self.maxAutoPromptEditorHeight, naturalPromptH)

        let topPad: CGFloat = 14.0
        var totalHeight = topPad + promptViewportH + 12.0

        if glassForm == .expanded && hasDrawerContent && !isReplyDrawerCollapsed {
            let replyWidth = max(80.0, w - 28.0)
            let naturalReplyH = measuredReplyNaturalHeight(forWidth: replyWidth)
            let replyViewportH = min(Self.maxAutoReplyViewportHeight, naturalReplyH)
            let chrome = topPad + promptViewportH + 10.0 + 4.0 + 28.0 + 2.0 + 10.0 + pendingHeight
            totalHeight = max(chrome + detailHeight + Self.minReplyViewportHeight,
                              userPreferredDrawerHeight ?? (chrome + detailHeight + replyViewportH))
        } else if shouldShowInlineStatusStrip() {
            totalHeight = topPad + promptViewportH + stripHeight
        }

        let clampedH = min(max(round(totalHeight), Self.minimumPanelSize.height), Self.maximumPanelSize.height)
        return NSSize(width: round(w), height: clampedH)
    }

    private func resizeToFitCurrentState(preserveHorizontalCenter: Bool = false, moving: Bool = false) {
        let position = manualPosition
        let targetSize: NSSize
        if moving {
            targetSize = frame.size
        } else if glassForm == .orb {
            targetSize = preferredOrbSize()
            self.minSize = targetSize
        } else {
            self.minSize = Self.minimumPanelSize
            let width = position.map { $0.area.visibleFrame.width - 6 } ?? topCenterVisibleFrame.map { $0.width - 12 }
            var size = preferredComposerPanelSize(forWidth: min(userPreferredComposerWidth, width ?? Self.maximumPanelSize.width))
            if position == nil, let visible = topCenterVisibleFrame {
                size.width = min(size.width, visible.width - 6)
                size.height = min(size.height, visible.height - Self.topSafeMargin - 8)
            }
            targetSize = size
        }

        if let position {
            let visible = position.area.visibleFrame
            let rect = LauncherPlacement.frame(for: glassForm, size: targetSize, orbCenter: position.center,
                                               visibleFrame: visible, detailHeight: detailHeight + pendingHeight)
            let right = position.center.x > visible.midX
            let up = rect.midY > position.center.y
            let sameSize = frame.size == rect.size
            if moving && sameSize && right == orbOnRight && up == expandsUp {
                setFrameOrigin(rect.origin)
                return
            }
            orbOnRight = right
            expandsUp = up
            isApplyingProgrammaticFrame = true
            defer { isApplyingProgrammaticFrame = false }
            setFrame(rect, display: isVisible)
            if sameSize { layoutCapsuleControls(in: NSRect(origin: .zero, size: rect.size)) }
        } else if preserveHorizontalCenter || abs(frame.width - targetSize.width) > 0.5 || abs(frame.height - targetSize.height) > 0.5 {
            applyAnchoredFrame(size: targetSize, preserveHorizontalCenter: preserveHorizontalCenter)
        } else {
            layoutCapsuleControls(in: NSRect(origin: .zero, size: frame.size))
        }
    }

    /// Grows or contracts the floating window downward from its top edge (`frame.maxY`) so the header bar
    /// never jumps upward into the macOS menu bar, clamping safely within the active screen's visible bounds.
    private func applyAnchoredFrame(size: NSSize, preserveHorizontalCenter: Bool) {
        let currentFrame = frame
        let topY = currentFrame.maxY
        var newOriginX = preserveHorizontalCenter
            ? round(currentFrame.midX - size.width * 0.5)
            : currentFrame.origin.x
        var newOriginY = round(topY - size.height)

        if let visible = topCenterVisibleFrame ?? (self.screen ?? NSScreen.screens.first(where: { $0.frame.intersects(currentFrame) }))?.visibleFrame {
            if currentFrame.origin != .zero {
                let margin = min(6, (visible.width - size.width) * 0.5)
                newOriginX = min(max(newOriginX, visible.minX + margin), visible.maxX - size.width - margin)
                newOriginY = max(visible.minY + 6.0, min(newOriginY, visible.maxY - size.height - 4.0))
            }
        }

        isApplyingProgrammaticFrame = true
        defer { isApplyingProgrammaticFrame = false }
        setFrame(NSRect(origin: NSPoint(x: newOriginX, y: newOriginY), size: size), display: isVisible)
    }

    private func layoutCapsuleControls(in rawBounds: NSRect) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        defer {
            sharingButton.frame = NSRect(x: orbOnRight ? orbView.frame.minX - 4 : orbView.frame.maxX - 14,
                                         y: orbView.frame.maxY - 14, width: 18, height: 18)
            statusDotView.isHidden = !sharingButton.isHidden
        }
        detailLabel.isHidden = true
        if glassForm == .orb {
            layoutMiniOrbControls(in: rawBounds)
            return
        }

        let w = rawBounds.width
        let h = max(Self.minimumPanelSize.height, rawBounds.height)

        let targetRadius: CGFloat = h > 72.0 ? 16.0 : 20.0
        if abs(glassView.cornerRadius - targetRadius) > 0.25 {
            glassView.cornerRadius = targetRadius
        }

        let metrics = computeHeaderActionMetrics(in: w)
        let headerY = expandsUp ? h - 48 : 0
        orbView.frame = metrics.orbFrame.offsetBy(dx: 0, dy: headerY)
        statusDotView.frame = NSRect(
            x: orbView.frame.maxX - 7.5,
            y: orbView.frame.maxY - 7.5,
            width: 6.5,
            height: 6.5
        )
        statusDotView.layer?.cornerRadius = 3.25
        statusDotView.isHidden = false

        let actionBtnY: CGFloat = headerY + 10.0
        stopButton.isHidden = false
        stopButton.frame = NSRect(x: metrics.stopX, y: actionBtnY, width: metrics.btnSize, height: metrics.btnSize)
        stopButton.layer?.cornerRadius = metrics.btnSize * 0.5

        microphoneButton.isHidden = false
        microphoneButton.frame = NSRect(x: metrics.micX, y: actionBtnY, width: metrics.btnSize, height: metrics.btnSize)
        microphoneButton.layer?.cornerRadius = metrics.btnSize * 0.5

        if let toggleX = metrics.toggleX {
            replyToggleButton.isHidden = false
            replyToggleButton.frame = NSRect(x: toggleX, y: actionBtnY, width: metrics.btnSize, height: metrics.btnSize)
            replyToggleButton.layer?.cornerRadius = metrics.btnSize * 0.5
        } else {
            replyToggleButton.isHidden = true
        }

        if let sendX = metrics.sendX {
            sendButton.isHidden = false
            sendButton.frame = NSRect(x: sendX, y: actionBtnY, width: metrics.btnSize, height: metrics.btnSize)
            sendButton.layer?.cornerRadius = metrics.btnSize * 0.5
        } else {
            sendButton.isHidden = true
        }

        let topPad: CGFloat = 14.0
        let naturalPromptH = measuredPromptEditorNaturalHeight(forWidth: metrics.editorWidth)
        let isDrawerOpen = glassForm == .expanded && hasDrawerContent && !isReplyDrawerCollapsed
        let showsInlineStatus = !isDrawerOpen && shouldShowInlineStatusStrip()

        let promptViewportH: CGFloat
        if isDrawerOpen {
            promptViewportH = min(Self.maxAutoPromptEditorHeight, naturalPromptH, max(Self.minPromptEditorHeight, h - 68 - detailHeight - pendingHeight - Self.minReplyViewportHeight))
        } else {
            let reservedBottom: CGFloat = showsInlineStatus ? stripHeight : 12.0
            let availableForPrompt = max(Self.minPromptEditorHeight, h - topPad - reservedBottom)
            promptViewportH = availableForPrompt
        }

        let promptFrame = NSRect(
            x: metrics.editorX,
            y: expandsUp ? h - 12 - promptViewportH : topPad,
            width: metrics.editorWidth,
            height: promptViewportH
        )
        promptScrollView.isHidden = false
        promptScrollView.frame = promptFrame
        promptMirrorField.frame = promptFrame

        let contentWidth = max(64.0, promptScrollView.contentSize.width)
        promptTextView.textContainer?.containerSize = NSSize(width: contentWidth, height: .greatestFiniteMagnitude)
        promptTextView.frame = NSRect(
            x: 0,
            y: 0,
            width: contentWidth,
            height: max(promptViewportH, naturalPromptH)
        )

        let showPlaceholder = promptTextView.string.isEmpty && !promptTextView.hasMarkedText()
        promptPlaceholderLabel.isHidden = !showPlaceholder
        promptPlaceholderLabel.frame = NSRect(
            x: metrics.editorX + 1.0,
            y: promptFrame.minY,
            width: max(60.0, metrics.editorWidth - 4.0),
            height: 20.0
        )

        statusLabel.isHidden = !showsInlineStatus
        if showsInlineStatus {
            let offset: CGFloat = resultButton.isHidden ? 11 : 16
            let midY = expandsUp ? h - topPad - promptViewportH - offset - detailHeight : promptFrame.maxY + offset
            layoutStatus(statusLabel, from: orbOnRight ? 11 : metrics.editorX,
                         to: orbOnRight ? orbView.frame.minX - 10 : w - 11, midY: midY, resultOnLeft: orbOnRight)
        }

        if isDrawerOpen {
            let dividerY = expandsUp ? promptFrame.minY - 12 : promptFrame.maxY + 10
            drawerDividerView.isHidden = false
            drawerDividerView.frame = NSRect(x: 12.0, y: dividerY, width: max(60.0, w - 24.0), height: 1.0)

            let toolbarY = expandsUp ? 10 : dividerY + 4
            let utilSize: CGFloat = 28.0
            let dismissX = round(w - 12.0 - utilSize)
            dismissReplyButton.isHidden = managingMemory
            dismissReplyButton.frame = NSRect(x: dismissX, y: toolbarY, width: utilSize, height: utilSize)

            var headerRightEdge = dismissX - 6.0
            if !managingMemory && !latestAssistantReply.isEmpty {
                let copyX = round(dismissX - 6.0 - utilSize)
                copyReplyButton.isHidden = false
                copyReplyButton.frame = NSRect(x: copyX, y: toolbarY, width: utilSize, height: utilSize)
                headerRightEdge = copyX - 6.0
            } else {
                copyReplyButton.isHidden = true
            }

            drawerHeaderLabel.isHidden = false
            layoutStatus(drawerHeaderLabel, from: 14.0, to: headerRightEdge, midY: toolbarY + utilSize * 0.5)

            let listY = toolbarY + utilSize + 2.0 + detailHeight
            let replyWidth = max(80.0, w - 28.0)
            pendingScrollView.isHidden = pendingHeight == 0
            pendingScrollView.frame = NSRect(x: 14, y: listY, width: replyWidth, height: pendingHeight)
            pendingRows.frame.size.width = pendingScrollView.contentSize.width
            let replyY = listY + pendingHeight
            let replyViewportH = max(Self.minReplyViewportHeight, (expandsUp ? dividerY - 4 : h - 10) - replyY)
            let naturalReplyH = measuredReplyNaturalHeight(forWidth: replyWidth)

            replyScrollView.isHidden = false
            replyScrollView.frame = NSRect(x: 14.0, y: replyY, width: replyWidth, height: replyViewportH)

            let docWidth = max(80.0, replyScrollView.contentSize.width)
            if managingMemory {
                memoryRows.frame.size.width = docWidth
                return
            }
            replyTextView.textContainer?.containerSize = NSSize(width: docWidth, height: .greatestFiniteMagnitude)
            replyTextView.frame = NSRect(
                x: 0,
                y: 0,
                width: docWidth,
                height: max(replyViewportH, naturalReplyH)
            )
        } else {
            drawerDividerView.isHidden = true
            drawerHeaderLabel.isHidden = true
            copyReplyButton.isHidden = true
            dismissReplyButton.isHidden = true
            replyScrollView.isHidden = true
            pendingScrollView.isHidden = true
        }
    }

    private func layoutMiniOrbControls(in rawBounds: NSRect) {
        let w = max(Self.miniOrbSize.width, rawBounds.width)
        let h = max(Self.miniOrbSize.height, rawBounds.height)
        glassView.cornerRadius = floor(min(w, h) * 0.5)

        promptScrollView.isHidden = true
        promptPlaceholderLabel.isHidden = true
        sendButton.isHidden = true
        replyToggleButton.isHidden = true
        drawerDividerView.isHidden = true
        drawerHeaderLabel.isHidden = true
        copyReplyButton.isHidden = true
        dismissReplyButton.isHidden = true
        replyScrollView.isHidden = true
        pendingScrollView.isHidden = true

        let isExpandedOrbPill = w > Self.miniOrbSize.width + 20.0
        let orbSize: CGFloat = isExpandedOrbPill ? 30.0 : 36.0
        let orbY = round((h - orbSize) * 0.5)
        let orbX: CGFloat = isExpandedOrbPill ? (orbOnRight ? w - 38 : 8) : round((w - orbSize) * 0.5)
        orbView.frame = NSRect(x: orbX, y: orbY, width: orbSize, height: orbSize)

        statusDotView.isHidden = false
        let dotInset: CGFloat = isExpandedOrbPill ? 7.5 : 8.5
        statusDotView.frame = NSRect(
            x: orbView.frame.maxX - dotInset,
            y: orbView.frame.maxY - dotInset,
            width: 6.5,
            height: 6.5
        )
        statusDotView.layer?.cornerRadius = 3.25

        var right = w - 9
        stopButton.isHidden = !presentation.showsStop
        microphoneButton.isHidden = !presentation.showsMicrophone
        for button in [stopButton, microphoneButton] where !button.isHidden {
            button.frame = NSRect(x: orbOnRight ? w - right : right - 28, y: round(h * 0.5) - 14, width: 28, height: 28)
            button.layer?.cornerRadius = 14
            right -= 34
        }
        statusLabel.isHidden = !presentation.showsTitle
        if presentation.showsTitle {
            layoutStatus(statusLabel, from: orbOnRight ? w - right : orbView.frame.maxX + 8,
                         to: orbOnRight ? orbView.frame.minX - 8 : right, midY: round(h * 0.5), resultOnLeft: orbOnRight)
        }
    }

    private func layoutStatus(_ label: NSTextField, from left: CGFloat, to right: CGFloat, midY: CGFloat, resultOnLeft: Bool = false) {
        var minX = left
        var maxX = right
        if !resultButton.isHidden {
            let center = glassForm == .collapsed ? midY + floor(detailHeight / 2) : midY
            resultButton.frame = NSRect(x: resultOnLeft ? left : right - 28, y: center - 14, width: 28, height: 28)
            if resultOnLeft { minX += 34 } else { maxX -= 34 }
        }
        if !statusIcon.isHidden {
            statusIcon.frame = NSRect(x: minX, y: midY - 7, width: 14, height: 14)
            minX += 18
        }
        label.frame = NSRect(x: minX, y: midY - 8, width: maxX - minX, height: 16)
        if glassForm != .orb && detailHeight > 0 {
            detailLabel.isHidden = false
            detailLabel.frame = label.frame.offsetBy(dx: 0, dy: 17)
        }
    }

    // MARK: - Formatting, History & Visual State Helpers

    private func handlePromptContentUpdated() {
        let isEmpty = promptTextView.string.isEmpty && !promptTextView.hasMarkedText()
        promptPlaceholderLabel.isHidden = !isEmpty
        if activity.draftTooLong && promptText.utf16.count <= LauncherPresentation.inputLimit {
            activity.draftTooLong = false
            refreshPresentation()
        } else {
            resizeToFitCurrentState()
        }
        promptTextView.scrollRangeToVisible(promptTextView.selectedRange())
    }

    private func navigatePromptHistory(older: Bool) -> Bool {
        if !older, let shelvedDraft {
            unsentDraft = promptHistoryCursor == nil ? promptText : stashedLiveDraft
            self.shelvedDraft = nil
            setPromptText(shelvedDraft)
            if notice == .unsent {
                updateStatusText(LauncherPresentation.label("取回上条", "Retrieve previous draft"), notice: .unsent)
            } else {
                refreshPresentation()
            }
            return true
        }
        guard !promptHistory.isEmpty else { return false }
        if older {
            let nextIdx: Int
            if let current = promptHistoryCursor {
                guard current > 0 else { return true }
                nextIdx = current - 1
            } else {
                stashedLiveDraft = promptTextView.string
                nextIdx = promptHistory.count - 1
            }
            promptHistoryCursor = nextIdx
            applyHistoryString(promptHistory[nextIdx])
            return true
        } else {
            guard let current = promptHistoryCursor else { return false }
            if current + 1 < promptHistory.count {
                let nextIdx = current + 1
                promptHistoryCursor = nextIdx
                applyHistoryString(promptHistory[nextIdx])
            } else {
                promptHistoryCursor = nil
                applyHistoryString(stashedLiveDraft)
            }
            return true
        }
    }

    private func applyHistoryString(_ value: String) {
        isSynchronizingPromptText = true
        promptTextView.string = value
        applyPromptTypingAttributes()
        let end = (value as NSString).length
        promptTextView.setSelectedRange(NSRange(location: end, length: 0))
        isSynchronizingPromptText = false
        handlePromptContentUpdated()
    }

    private func applyPromptTypingAttributes() {
        let promptParagraph = NSMutableParagraphStyle()
        promptParagraph.minimumLineHeight = 20
        promptParagraph.maximumLineHeight = 20
        promptParagraph.lineBreakMode = .byWordWrapping
        let font = NSFont.systemFont(ofSize: 14, weight: .regular)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: Self.primaryTextColor,
            .paragraphStyle: promptParagraph
        ]
        promptTextView.typingAttributes = attrs
        let fullRange = NSRange(location: 0, length: (promptTextView.string as NSString).length)
        if fullRange.length > 0 {
            promptTextView.textStorage?.setAttributes(attrs, range: fullRange)
        }
    }

    private func rebuildReplyAttributedText() {
        let selection = replyTextView.selectedRange()
        let clipBounds = replyScrollView.contentView.bounds
        let oldDocHeight = replyTextView.frame.height
        let wasPinnedNearBottom = clipBounds.maxY >= oldDocHeight - 1.0

        let result = NSMutableAttributedString()
        let userLabelFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        let userTextFont = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        let assistantFont = NSFont.systemFont(ofSize: 13.5, weight: .regular)

        let userParagraph = NSMutableParagraphStyle()
        userParagraph.lineSpacing = 2.0
        userParagraph.paragraphSpacing = 3.5
        userParagraph.lineBreakMode = .byWordWrapping

        let assistantParagraph = NSMutableParagraphStyle()
        assistantParagraph.lineSpacing = 3.0
        assistantParagraph.paragraphSpacing = 2.5
        assistantParagraph.lineBreakMode = .byWordWrapping

        for (index, entry) in transcriptEntries.enumerated() {
            if index > 0 {
                result.append(NSAttributedString(string: "\n"))
            }
            switch entry.role {
            case .user:
                result.append(NSAttributedString(
                    string: "You  ",
                    attributes: [
                        .font: userLabelFont,
                        .foregroundColor: NSColor(srgbRed: 0.48, green: 0.80, blue: 1.0, alpha: 0.90),
                        .paragraphStyle: userParagraph
                    ]
                ))
                result.append(NSAttributedString(
                    string: entry.text,
                    attributes: [
                        .font: userTextFont,
                        .foregroundColor: Self.mutedUserPromptColor,
                        .paragraphStyle: userParagraph
                    ]
                ))
            case .assistant:
                let normalizedText = Self.collapseExcessBlankLines(in: entry.text)
                Self.appendInlineMarkdownStyledText(
                    normalizedText,
                    into: result,
                    baseFont: assistantFont,
                    boldFont: NSFont.systemFont(ofSize: 13.5, weight: .semibold),
                    codeFont: NSFont.monospacedSystemFont(ofSize: 12.5, weight: .medium),
                    paragraphStyle: assistantParagraph
                )
                if !entry.isFinal {
                    result.append(NSAttributedString(
                        string: " ▍",
                        attributes: [
                            .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                            .foregroundColor: Self.insertionCaretColor,
                            .paragraphStyle: assistantParagraph
                        ]
                    ))
                }
            }
        }

        if sessionModels != nil || notice.isDeliveryFailure {
            let stage = modelSessionActive
                ? LauncherPresentation.label("网关已连接 · 实时会话已建立", "Gateway connected · Live session established")
                : LauncherPresentation.label("上次会话", "Previous session")
            let details = [notice.isDeliveryFailure ? activity.statusText : nil, sessionModels == nil ? nil : stage, sessionModels,
                           LauncherPresentation.label("执行模型按需调用，可在 AGH 测试或调整模型",
                                                      "CUA runs on demand. Test or change models in AGH.")].compactMap { $0 }
            result.append(NSAttributedString(string: (result.length > 0 ? "\n\n" : "") + details.joined(separator: "\n"),
                attributes: [.font: userLabelFont, .foregroundColor: Self.mutedUserPromptColor, .paragraphStyle: userParagraph]))
        }
        replyTextView.textStorage?.setAttributedString(result)

        if selection.length > 0, NSMaxRange(selection) <= result.length {
            replyTextView.setSelectedRange(selection)
        }
        refreshPresentation()
        if managingMemory { return }
        let clip = replyScrollView.contentView
        let bottom = max(0, replyTextView.frame.height - clip.bounds.height)
        clip.scroll(to: wasPinnedNearBottom ? NSPoint(x: 0, y: bottom) : clipBounds.origin)
        replyScrollView.reflectScrolledClipView(clip)
    }

    private func refreshPresentation() {
        let wasVisible = presentation.showsTitle
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
        if !wasVisible, presentation.showsTitle, activity.startedAt != nil, presentation.symbol == nil,
           !reduceMotion() {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.14
            (glassForm == .expanded ? drawerHeaderLabel : statusLabel).layer?.add(fade, forKey: "title")
        }
    }

    private func refreshDrawerHeaderAndControls() {
        presentation = LauncherPresentation.resolve(state: activity, now: presentationTime())
        refreshStopButtonAppearance()
        let collapsed = glassForm != .expanded
        let chevronSymbol = collapsed ? "chevron.down" : "chevron.up"
        let toggle = collapsed ? LauncherPresentation.label("展开回复", "Expand reply") : LauncherPresentation.label("收起回复", "Collapse reply")
        replyToggleButton.toolTip = toggle
        replyToggleButton.setAccessibilityLabel(toggle)
        Self.applySymbol(chevronSymbol, pointSize: 13, weight: .semibold, to: replyToggleButton, fallbackTitle: collapsed ? "▾" : "▴")

        let opening = glassForm == .orb
        orbView.setAccessibilityLabel(opening ? LauncherPresentation.label("展开输入框", "Open composer") : LauncherPresentation.label("折叠为悬浮球", "Collapse to orb"))
        orbView.reduceMotion = reduceMotion()
        orbView.isTaskPaused = presentation.result?.kind == .paused && !isMicrophoneActive
        sharingButton.isHidden = presentation.sharing == nil
        if let sharing = presentation.sharing {
            let label = sharing + " · " + LauncherPresentation.label("停止共享和收音", "Stop sharing and listening")
            sharingButton.setAccessibilityLabel(label)
            sharingButton.toolTip = label
            Self.applySymbol(activity.systemAudioSharing ? "waveform.path.ecg.rectangle" : "display", pointSize: 10,
                             weight: .semibold, to: sharingButton, fallbackTitle: "▣")
        }
        detailLabel.stringValue = presentation.detail ?? ""
        detailLabel.toolTip = presentation.detail
        statusLabel.stringValue = presentation.title
        drawerHeaderLabel.stringValue = presentation.showsTitle ? presentation.title : "SkyPilot"
        drawerHeaderLabel.textColor = presentation.isWarning ? Self.warningStatusTextColor : Self.normalStatusTextColor
        let details = LauncherPresentation.label("查看任务结果", "View task result")
        for field in [statusLabel, drawerHeaderLabel] {
            let keepPrefix = activity.startedAt != nil && presentation.symbol == nil && activity.taskView?.verified == nil
            field.lineBreakMode = keepPrefix ? .byTruncatingTail : .byTruncatingMiddle
            field.toolTip = presentation.showsTitle ? presentation.title : nil
            field.action = presentation.result != nil ? #selector(showResultDetails) : nil
            field.setAccessibilityRole(presentation.result != nil ? .button : .staticText)
            field.setAccessibilityLabel(presentation.result != nil ? details : nil)
        }
        statusIcon.isHidden = presentation.symbol == nil
        if let symbol = presentation.symbol {
            statusIcon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            statusIcon.contentTintColor = drawerHeaderLabel.textColor
        }
        let pause = !opening && activity.taskView?.isActive == true && presentation.showsTitle && !activity.confirming
        let retrieve = !opening && !activity.confirming && canRetrieveDraft
        resultButton.isHidden = presentation.result == nil && !pause && !retrieve
        if retrieve {
            let label = LauncherPresentation.label("取回上条", "Retrieve previous draft")
            resultButton.toolTip = label
            resultButton.setAccessibilityLabel(label)
            Self.applySymbol("arrow.uturn.backward", pointSize: 13, weight: .medium, to: resultButton, fallbackTitle: "↶")
        } else if pause {
            let label = LauncherPresentation.label("暂停当前任务", "Pause current task")
            resultButton.toolTip = label
            resultButton.setAccessibilityLabel(label)
            Self.applySymbol("pause.fill", pointSize: 13, weight: .medium, to: resultButton, fallbackTitle: "Ⅱ")
        } else if let result = presentation.result {
            let resume = result.kind == .paused
            let label = resume ? LauncherPresentation.label("继续当前任务", "Resume current task")
                : LauncherPresentation.label("关闭任务结果", "Dismiss task result")
            resultButton.toolTip = label
            resultButton.setAccessibilityLabel(label)
            Self.applySymbol(resume ? "play.fill" : "xmark", pointSize: 13, weight: .medium, to: resultButton, fallbackTitle: resume ? "▶" : "×")
        }
    }

    private func refreshStopButtonAppearance() {
        let isWorking = activity.startedAt != nil || activity.confirming
        if isWorking {
            stopButton.contentTintColor = NSColor(srgbRed: 1.0, green: 0.54, blue: 0.56, alpha: 1.0)
            stopButton.layer?.backgroundColor = NSColor(srgbRed: 0.92, green: 0.20, blue: 0.26, alpha: 0.34).cgColor
            stopButton.layer?.borderColor = NSColor(srgbRed: 1.0, green: 0.46, blue: 0.50, alpha: 0.52).cgColor
        } else {
            stopButton.contentTintColor = NSColor(srgbRed: 0.88, green: 0.92, blue: 0.98, alpha: 0.76)
            stopButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.08).cgColor
            stopButton.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
        }
    }

    private func refreshStatusIndicatorAppearance() {
        if presentation.isWarning {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 1.0,
                green: 0.62,
                blue: 0.26,
                alpha: 0.98
            ).cgColor
            statusLabel.textColor = Self.warningStatusTextColor
        } else if hasUnreadReplyInOrb {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 0.32,
                green: 0.88,
                blue: 1.0,
                alpha: 1.0
            ).cgColor
            statusLabel.textColor = Self.normalStatusTextColor
        } else if activity.startedAt != nil || isMicrophoneActive {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 0.22,
                green: 0.78,
                blue: 0.98,
                alpha: 0.98
            ).cgColor
            statusLabel.textColor = Self.normalStatusTextColor
        } else {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 0.20,
                green: 0.83,
                blue: 0.60,
                alpha: 0.95
            ).cgColor
            statusLabel.textColor = Self.normalStatusTextColor
        }
    }

    private func focusPromptEditor() {
        makeKey()
        makeFirstResponder(promptTextView)
        promptTextView.insertionPointColor = Self.insertionCaretColor
        updateGlassFocusTint(isFocused: true)
    }

    private func updateGlassFocusTint(isFocused: Bool) {
        glassView.tintColor = isFocused ? Self.focusedGlassTint : Self.unfocusedGlassTint
    }

    private func flashCopyButtonCheckmark() {
        copyFeedbackResetTask?.cancel()
        Self.applySymbol("checkmark", pointSize: 10.5, weight: .bold, to: copyReplyButton, fallbackTitle: "✓")
        copyReplyButton.contentTintColor = NSColor(srgbRed: 0.32, green: 0.92, blue: 0.68, alpha: 1.0)
        copyFeedbackResetTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1_200), clock: .continuous)
            guard !Task.isCancelled, let self else { return }
            Self.applySymbol("doc.on.doc", pointSize: 10.5, weight: .medium, to: self.copyReplyButton, fallbackTitle: "Copy")
            self.copyReplyButton.contentTintColor = NSColor(srgbRed: 0.86, green: 0.91, blue: 0.98, alpha: 0.86)
        }
    }

    private static func collapseExcessBlankLines(in text: String) -> String {
        var out = text.replacingOccurrences(of: "\r\n", with: "\n")
        while out.contains("\n\n\n") {
            out = out.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        return out
    }

    private static func appendInlineMarkdownStyledText(
        _ text: String,
        into target: NSMutableAttributedString,
        baseFont: NSFont,
        boldFont: NSFont,
        codeFont: NSFont,
        paragraphStyle: NSParagraphStyle
    ) {
        let baseAttrs: [NSAttributedString.Key: Any] = [
            .font: baseFont,
            .foregroundColor: Self.primaryTextColor,
            .paragraphStyle: paragraphStyle
        ]
        let boldAttrs: [NSAttributedString.Key: Any] = [
            .font: boldFont,
            .foregroundColor: NSColor.white,
            .paragraphStyle: paragraphStyle
        ]
        let codeAttrs: [NSAttributedString.Key: Any] = [
            .font: codeFont,
            .foregroundColor: NSColor(srgbRed: 0.58, green: 0.88, blue: 1.0, alpha: 0.98),
            .backgroundColor: NSColor.white.withAlphaComponent(0.08),
            .paragraphStyle: paragraphStyle
        ]

        var cursor = text.startIndex
        while cursor < text.endIndex {
            if text[cursor...].hasPrefix("**"),
               let afterOpen = text.index(cursor, offsetBy: 2, limitedBy: text.endIndex),
               afterOpen < text.endIndex,
               let closeRange = text.range(of: "**", range: afterOpen..<text.endIndex),
               closeRange.lowerBound > afterOpen,
               !text[afterOpen..<closeRange.lowerBound].contains("\n") {
                let inner = String(text[afterOpen..<closeRange.lowerBound])
                target.append(NSAttributedString(string: inner, attributes: boldAttrs))
                cursor = closeRange.upperBound
                continue
            }

            if text[cursor] == "`",
               let afterOpen = text.index(cursor, offsetBy: 1, limitedBy: text.endIndex),
               afterOpen < text.endIndex,
               let closeIdx = text[afterOpen..<text.endIndex].firstIndex(of: "`"),
               closeIdx > afterOpen,
               !text[afterOpen..<closeIdx].contains("\n") {
                let inner = String(text[afterOpen..<closeIdx])
                target.append(NSAttributedString(string: inner, attributes: codeAttrs))
                cursor = text.index(after: closeIdx)
                continue
            }

            let nextSpecial = text[cursor..<text.endIndex].dropFirst().firstIndex(where: { $0 == "*" || $0 == "`" }) ?? text.endIndex
            let plain = String(text[cursor..<nextSpecial])
            target.append(NSAttributedString(string: plain, attributes: baseAttrs))
            cursor = nextSpecial
        }
    }

    private static func makeCircularIconButton(
        symbolName: String,
        pointSize: CGFloat,
        weight: NSFont.Weight,
        toolTip: String
    ) -> NSButton {
        let btn = FirstMouseButton(frame: NSRect(x: 0, y: 0, width: 28, height: 28))
        btn.bezelStyle = .circular
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 14
        btn.layer?.borderWidth = 1.0
        btn.toolTip = toolTip
        btn.setAccessibilityLabel(toolTip)
        applySymbol(symbolName, pointSize: pointSize, weight: weight, to: btn, fallbackTitle: "•")
        return btn
    }

    private static func makeSmallUtilityButton(
        symbolName: String,
        toolTip: String
    ) -> NSButton {
        let btn = FirstMouseButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
        btn.bezelStyle = .circular
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        btn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.08).cgColor
        btn.contentTintColor = NSColor(srgbRed: 0.86, green: 0.91, blue: 0.98, alpha: 0.86)
        btn.toolTip = toolTip
        btn.setAccessibilityLabel(toolTip)
        applySymbol(symbolName, pointSize: 10.5, weight: .medium, to: btn, fallbackTitle: "×")
        return btn
    }

    private static func applySymbol(
        _ symbolName: String,
        pointSize: CGFloat,
        weight: NSFont.Weight,
        to button: NSButton,
        fallbackTitle: String
    ) {
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: button.toolTip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
            button.image = img.withSymbolConfiguration(cfg) ?? img
            button.title = ""
        } else {
            button.image = nil
            button.title = fallbackTitle
        }
    }
}
