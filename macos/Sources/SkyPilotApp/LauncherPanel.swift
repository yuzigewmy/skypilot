import AppKit
import CoreGraphics
import Foundation
import SkyPilotOverlay
import SkyPilotProtocol

/// Tri-state adaptive footprint inspired by Skydive's `GlassForm`:
/// - `.orb`: ultra-minimal floating Blossom Orb (`46×46pt` idle, or `196×46pt` micro activity pill when working/listening).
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
public final class LauncherPanel: NSPanel, NSTextViewDelegate {
    public static let defaultPanelSize = NSSize(width: 480, height: 48)
    public static let minimumPanelSize = NSSize(width: 340, height: 48)
    public static let maximumPanelSize = NSSize(width: 1400, height: 520)
    public static let miniOrbSize = NSSize(width: 46, height: 46)
    public static let activeOrbPillSize = NSSize(width: 216, height: 46)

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
    public let replyScrollView: NSScrollView
    public let replyTextView: NSTextView
    public let sendButton: NSButton
    public let replyToggleButton: NSButton
    public let copyReplyButton: NSButton
    public let dismissReplyButton: NSButton
    public let microphoneButton: NSButton
    public let stopButton: NSButton

    private let layoutContainerView: LauncherResponsiveLayoutView
    private let promptPlaceholderLabel: NSTextField
    private let statusDotView: PassthroughDecorationView
    private let drawerDividerView: PassthroughDecorationView
    private let drawerHeaderLabel: NSTextField
    private let promptMirrorField: PromptMirrorTextField

    public private(set) var glassForm: LauncherGlassForm = .collapsed
    public private(set) var transcriptEntries: [LauncherTranscriptEntry] = []
    public private(set) var latestAssistantReply: String = ""
    public private(set) var isReplyDrawerCollapsed: Bool = false
    public private(set) var hasUnreadReplyInOrb: Bool = false
    public private(set) var isMicrophoneActive: Bool = false

    private var lastInteractionStatus: InteractionStatus = .idle
    private var activeTaskSummary: String?
    private var taskReceipt: TaskReceipt?
    private var receiptExpiryTask: Task<Void, Never>?
    private var rawStatusText: String = "Ready · ⌥Space to toggle"
    private var isApplyingProgrammaticFrame: Bool = false
    private var isSynchronizingPromptText: Bool = false
    private var userPreferredComposerWidth: CGFloat = defaultPanelSize.width
    private var promptHistory: [String] = []
    private var promptHistoryCursor: Int?
    private var stashedLiveDraft: String = ""
    private var copyFeedbackResetTask: Task<Void, Never>?

    private let singleAppItem = NSMenuItem(title: "限定当前应用", action: #selector(toggleSingleApp), keyEquivalent: "")
    private let reselectItem = NSMenuItem(title: "重新指定窗口", action: #selector(reselectWindow), keyEquivalent: "")
    private let showInRecordingItem = NSMenuItem(title: "录屏可见（演示录制）", action: #selector(handleToggleScreenRecordingVisibilityMenu), keyEquivalent: "")
    private let foldOrbMenuItem = NSMenuItem(title: "折叠为迷你悬浮球", action: #selector(handleToggleOrbModeMenu), keyEquivalent: "m")
    private let clearReplyMenuItem = NSMenuItem(title: "清空回复内容", action: #selector(handleDismissReplyClicked), keyEquivalent: "")
    var onSetSingleAppMode: (@MainActor (Bool) -> Void)?
    var onToggleScreenRecordingVisibility: (@MainActor () -> Void)?

    public var onSubmitPrompt: (@MainActor (String) -> Void)?
    public var onToggleMicrophone: (@MainActor () -> Void)?
    public var onEmergencyStop: (@MainActor () -> Void)?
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
        let promptEditor = LauncherPromptTextView(frame: NSRect(x: 0, y: 0, width: 348, height: 22))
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

        let status = NSTextField(labelWithString: "Ready · ⌥Space to toggle")
        status.frame = NSRect(x: 51, y: 36, width: 348, height: 16)
        status.font = .systemFont(ofSize: 11.5, weight: .medium)
        status.textColor = Self.normalStatusTextColor
        status.lineBreakMode = .byTruncatingTail
        status.isHidden = true

        let sendBtn = Self.makeCircularIconButton(
            symbolName: "arrow.up",
            pointSize: 12,
            weight: .bold,
            toolTip: "Send (Return)"
        )
        sendBtn.contentTintColor = NSColor(srgbRed: 0.96, green: 0.99, blue: 1.0, alpha: 1.0)
        sendBtn.layer?.backgroundColor = NSColor(srgbRed: 0.16, green: 0.56, blue: 0.98, alpha: 0.86).cgColor
        sendBtn.layer?.borderColor = NSColor(srgbRed: 0.52, green: 0.82, blue: 1.0, alpha: 0.72).cgColor
        sendBtn.isHidden = true

        let replyToggleBtn = Self.makeCircularIconButton(
            symbolName: "chevron.up",
            pointSize: 11,
            weight: .semibold,
            toolTip: "Collapse or Expand Reply"
        )
        replyToggleBtn.contentTintColor = NSColor(srgbRed: 0.88, green: 0.93, blue: 1.0, alpha: 0.90)
        replyToggleBtn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
        replyToggleBtn.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        replyToggleBtn.isHidden = true

        let micBtn = Self.makeCircularIconButton(
            symbolName: "mic.slash.fill",
            pointSize: 12.5,
            weight: .semibold,
            toolTip: "Toggle Microphone"
        )

        let stopBtn = Self.makeCircularIconButton(
            symbolName: "stop.fill",
            pointSize: 10.5,
            weight: .bold,
            toolTip: "Emergency Stop & Clear (⌘⇧.)"
        )

        // Below-header collapsible Model Reply & Transcript Drawer
        let divider = PassthroughDecorationView(frame: NSRect(x: 12, y: 48, width: 456, height: 1))
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.09).cgColor
        divider.isHidden = true

        let drawerHeader = NSTextField(labelWithString: "SkyPilot")
        drawerHeader.font = .systemFont(ofSize: 11.5, weight: .semibold)
        drawerHeader.textColor = Self.normalStatusTextColor
        drawerHeader.lineBreakMode = .byTruncatingTail
        drawerHeader.isHidden = true

        let copyBtn = Self.makeSmallUtilityButton(
            symbolName: "doc.on.doc",
            toolTip: "Copy Reply"
        )
        copyBtn.isHidden = true

        let dismissBtn = Self.makeSmallUtilityButton(
            symbolName: "xmark",
            toolTip: "Dismiss Reply"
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
        self.isMovableByWindowBackground = true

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
            divider,
            drawerHeader,
            copyBtn,
            dismissBtn,
            replyScroll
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

        updateMicrophoneState(isActive: false)
        refreshStopButtonAppearance()
        refreshStatusIndicatorAppearance()
        layoutCapsuleControls(in: initialRect)
    }

    public override func setFrame(_ frameRect: NSRect, display flag: Bool) {
        let clampedSize: NSSize
        if glassForm == .orb {
            let targetOrbSize = preferredOrbSize()
            clampedSize = isApplyingProgrammaticFrame ? frameRect.size : targetOrbSize
        } else {
            clampedSize = NSSize(
                width: min(max(frameRect.width, Self.minimumPanelSize.width), Self.maximumPanelSize.width),
                height: min(max(frameRect.height, Self.minimumPanelSize.height), Self.maximumPanelSize.height)
            )
            if !isApplyingProgrammaticFrame {
                userPreferredComposerWidth = clampedSize.width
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
        orbView.isHidden = true
        super.orderOut(sender)
        onWindowVisibilityChanged?()
    }

    public override func resignKey() {
        super.resignKey()
        updateGlassFocusTint(isFocused: false)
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
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 875)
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
        let resolvedTarget: LauncherGlassForm
        switch targetForm {
        case .orb:
            resolvedTarget = .orb
        case .collapsed:
            resolvedTarget = .collapsed
        case .expanded:
            resolvedTarget = transcriptEntries.isEmpty ? .collapsed : .expanded
        }

        if resolvedTarget == .expanded {
            isReplyDrawerCollapsed = false
        } else if resolvedTarget == .collapsed && !transcriptEntries.isEmpty {
            isReplyDrawerCollapsed = true
        }

        if resolvedTarget != .orb {
            hasUnreadReplyInOrb = false
        }

        glassForm = resolvedTarget
        foldOrbMenuItem.title = (resolvedTarget == .orb) ? "展开悬浮输入框" : "折叠为迷你悬浮球"

        if resolvedTarget == .orb {
            makeFirstResponder(nil)
            updateGlassFocusTint(isFocused: false)
            if isKeyWindow {
                resignKey()
            }
            let orbSize = preferredOrbSize()
            self.minSize = orbSize
            applyAnchoredFrame(size: orbSize, preserveHorizontalCenter: true)
        } else {
            self.minSize = Self.minimumPanelSize
            let targetSize = preferredComposerPanelSize(forWidth: userPreferredComposerWidth)
            applyAnchoredFrame(size: targetSize, preserveHorizontalCenter: true)
            if focusEditor {
                focusPromptEditor()
            }
        }
        refreshStatusIndicatorAppearance()
        onWindowVisibilityChanged?()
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
        let trimmed = promptTextView.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return
        }
        let clamped = ClientEnvelope.truncateInputTextToUTF16Limit(trimmed)
        guard !clamped.isEmpty else {
            return
        }

        if promptHistory.last != clamped {
            promptHistory.append(clamped)
            if promptHistory.count > Self.maxPromptHistoryEntries {
                promptHistory.removeFirst(promptHistory.count - Self.maxPromptHistoryEntries)
            }
        }
        promptHistoryCursor = nil
        stashedLiveDraft = ""

        setPromptText("")
        makeFirstResponder(nil)
        updateGlassFocusTint(isFocused: false)
        if isKeyWindow {
            resignKey()
        }
        onSubmitPrompt?(clamped)
    }

    // MARK: - Conversation Transcript & Reply Drawer Management

    public func recordUserPrompt(_ text: String) {
        recordTranscript(role: .user, text: text, isFinal: true)
    }

    public func finalizeStreamingTranscript(role: TranscriptRole) {
        if let idx = transcriptEntries.lastIndex(where: { $0.role == role && !$0.isFinal }) {
            transcriptEntries[idx].isFinal = true
            rebuildReplyAttributedText(scrollToBottomIfPinned: true)
        }
    }

    public func recordTranscript(role: TranscriptRole, text: String, isFinal: Bool) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            if isFinal {
                finalizeStreamingTranscript(role: role)
            }
            return
        }

        if let lastIdx = transcriptEntries.indices.last,
           transcriptEntries[lastIdx].role == role,
           !transcriptEntries[lastIdx].isFinal {
            transcriptEntries[lastIdx].text = trimmed
            transcriptEntries[lastIdx].isFinal = isFinal
        } else if role == .user,
                  let lastIdx = transcriptEntries.indices.last,
                  transcriptEntries[lastIdx].role == .user,
                  transcriptEntries[lastIdx].text == trimmed {
            transcriptEntries[lastIdx].isFinal = isFinal
        } else {
            transcriptEntries.append(LauncherTranscriptEntry(role: role, text: trimmed, isFinal: isFinal))
            if transcriptEntries.count > Self.maxStoredTranscriptEntries {
                transcriptEntries.removeFirst(transcriptEntries.count - Self.maxStoredTranscriptEntries)
            }
        }

        let prefix = (role == .user) ? "You: " : "SkyPilot: "
        rawStatusText = prefix + trimmed
        clearReplyMenuItem.isHidden = transcriptEntries.isEmpty

        if role == .assistant {
            latestAssistantReply = trimmed
            isReplyDrawerCollapsed = false
            if glassForm == .orb {
                hasUnreadReplyInOrb = true
            } else {
                glassForm = .expanded
            }
        }

        rebuildReplyAttributedText(scrollToBottomIfPinned: true)
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
    }

    public func toggleReplyDrawer() {
        guard !transcriptEntries.isEmpty else { return }
        if glassForm == .orb {
            isReplyDrawerCollapsed = false
            setGlassForm(.expanded, focusEditor: false)
            return
        }
        isReplyDrawerCollapsed.toggle()
        glassForm = isReplyDrawerCollapsed ? .collapsed : .expanded
        refreshDrawerHeaderAndControls()
        resizeToFitCurrentState()
    }

    public func clearTranscript() {
        clearTaskReceipt()
        transcriptEntries.removeAll()
        latestAssistantReply = ""
        isReplyDrawerCollapsed = false
        hasUnreadReplyInOrb = false
        clearReplyMenuItem.isHidden = true
        replyTextView.string = ""
        if glassForm == .expanded {
            glassForm = .collapsed
        }
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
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

    public func updateMicrophoneState(isActive: Bool) {
        self.isMicrophoneActive = isActive
        let symbolName = isActive ? "mic.fill" : "mic.slash.fill"
        Self.applySymbol(symbolName, pointSize: 12.5, weight: .semibold, to: microphoneButton, fallbackTitle: isActive ? "Mic" : "Mute")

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
            orbView.speechLevel = 0.0
        }
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
    }

    public func updateStatusText(_ text: String) {
        rawStatusText = text
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
    }

    func clearTaskReceipt() {
        receiptExpiryTask?.cancel()
        taskReceipt = nil
    }

    func pulseShortcut() {
        if taskReceipt != nil {
            clearTaskReceipt()
            refreshDrawerHeaderAndControls()
            resizeToFitCurrentState()
        }
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.6
        pulse.toValue = 1.0
        pulse.duration = 0.16
        orbView.layer?.add(pulse, forKey: "shortcut")
    }

    public func updateActivityStatus(status: InteractionStatus, activeTask: String?, receipt: TaskReceipt? = nil) {
        let trimmedTask = activeTask?.trimmingCharacters(in: .whitespacesAndNewlines)
        activeTaskSummary = (trimmedTask?.isEmpty == false) ? trimmedTask : nil
        orbView.interactionStatus = status
        if lastInteractionStatus != status {
            lastInteractionStatus = status
            refreshStopButtonAppearance()
        }

        if let task = activeTaskSummary {
            clearTaskReceipt()
            rawStatusText = "Working: \(task)"
        } else if let receipt {
            clearTaskReceipt()
            taskReceipt = receipt
            rawStatusText = "Ready · ⌥Space to toggle"
            if receipt.kind != .paused {
                receiptExpiryTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(2_200), clock: .continuous)
                    guard !Task.isCancelled, let self else { return }
                    self.taskReceipt = nil
                    self.refreshDrawerHeaderAndControls()
                    self.resizeToFitCurrentState()
                }
            }
        } else if status == .idle, !isCurrentStatusWarningOrError() {
            // Preserve any visible transcript reply instead of wiping it out on IDLE transition.
            if transcriptEntries.isEmpty {
                rawStatusText = "Ready · ⌥Space to toggle"
            }
        }

        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
    }

    public func updateSpeechAndInteraction(
        speechLevel: Float,
        status: InteractionStatus
    ) {
        orbView.speechLevel = speechLevel
        orbView.interactionStatus = status
        if lastInteractionStatus != status {
            lastInteractionStatus = status
            if status == .idle {
                activeTaskSummary = nil
            }
            refreshStopButtonAppearance()
            refreshDrawerHeaderAndControls()
            refreshStatusIndicatorAppearance()
            resizeToFitCurrentState()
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
        refreshDrawerHeaderAndControls()
        refreshStatusIndicatorAppearance()
        resizeToFitCurrentState()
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

    @objc private func handleMicrophoneButtonClicked() {
        onToggleMicrophone?()
    }

    @objc private func handleStopButtonClicked() {
        onEmergencyStop?()
    }

    // MARK: - Adaptive Layout & Height Measurement

    private func resolvedComposerForm() -> LauncherGlassForm {
        (!transcriptEntries.isEmpty && !isReplyDrawerCollapsed) ? .expanded : .collapsed
    }

    private func preferredOrbSize() -> NSSize {
        let needsActivePill = lastInteractionStatus == .inProgress
            || taskReceipt != nil
            || isMicrophoneActive
            || isCurrentStatusWarningOrError()
        return needsActivePill ? Self.activeOrbPillSize : Self.miniOrbSize
    }

    private func shouldShowInlineStatusStrip() -> Bool {
        guard glassForm == .collapsed else { return false }
        if singleAppItem.state == .on || taskReceipt != nil { return true }
        if isCurrentStatusWarningOrError() { return true }
        if lastInteractionStatus == .inProgress || isMicrophoneActive { return true }
        let lower = rawStatusText.lowercased()
        if lower.hasPrefix("connecting") || lower == "stopped" || lower.hasPrefix("working:") || lower.hasPrefix("listening") {
            return true
        }
        return false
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
        if !transcriptEntries.isEmpty {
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
        let safeWidth = max(80.0, width)
        guard !transcriptEntries.isEmpty,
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

    private func preferredComposerPanelSize(forWidth rawWidth: CGFloat) -> NSSize {
        let w = min(max(rawWidth, Self.minimumPanelSize.width), Self.maximumPanelSize.width)
        let metrics = computeHeaderActionMetrics(in: w)
        let naturalPromptH = measuredPromptEditorNaturalHeight(forWidth: metrics.editorWidth)
        let promptViewportH = min(Self.maxAutoPromptEditorHeight, naturalPromptH)

        let topPad: CGFloat = 14.0
        var totalHeight = topPad + promptViewportH + 12.0

        if glassForm == .expanded && !transcriptEntries.isEmpty && !isReplyDrawerCollapsed {
            let replyWidth = max(80.0, w - 28.0)
            let naturalReplyH = measuredReplyNaturalHeight(forWidth: replyWidth)
            let replyViewportH = min(Self.maxAutoReplyViewportHeight, naturalReplyH)
            // 1pt divider + 24pt toolbar + replyViewportH + 11pt bottom margin
            totalHeight = (topPad + promptViewportH + 10.0) + 1.0 + 24.0 + replyViewportH + 11.0
        } else if shouldShowInlineStatusStrip() {
            totalHeight = topPad + promptViewportH + 3.0 + 16.0 + 8.0
        }

        let clampedH = min(max(round(totalHeight), Self.minimumPanelSize.height), Self.maximumPanelSize.height)
        return NSSize(width: round(w), height: clampedH)
    }

    private func resizeToFitCurrentState() {
        let targetSize: NSSize
        if glassForm == .orb {
            targetSize = preferredOrbSize()
            self.minSize = targetSize
        } else {
            self.minSize = Self.minimumPanelSize
            targetSize = preferredComposerPanelSize(forWidth: userPreferredComposerWidth)
        }

        if abs(frame.width - targetSize.width) > 0.5 || abs(frame.height - targetSize.height) > 0.5 {
            applyAnchoredFrame(size: targetSize, preserveHorizontalCenter: false)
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

        if let activeScreen = self.screen ?? NSScreen.screens.first(where: { $0.frame.intersects(currentFrame) }) {
            let visible = activeScreen.visibleFrame
            if currentFrame.origin != .zero {
                newOriginX = min(max(newOriginX, visible.minX + 6.0), max(visible.minX + 6.0, visible.maxX - size.width - 6.0))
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

        if glassForm == .orb {
            layoutMiniOrbControls(in: rawBounds)
            return
        }

        let w = max(Self.minimumPanelSize.width, rawBounds.width)
        let h = max(Self.minimumPanelSize.height, rawBounds.height)

        let targetRadius: CGFloat = h > 72.0 ? 16.0 : 20.0
        if abs(glassView.cornerRadius - targetRadius) > 0.25 {
            glassView.cornerRadius = targetRadius
        }

        let metrics = computeHeaderActionMetrics(in: w)
        orbView.frame = metrics.orbFrame
        statusDotView.frame = NSRect(
            x: metrics.orbFrame.maxX - 7.5,
            y: metrics.orbFrame.maxY - 7.5,
            width: 6.5,
            height: 6.5
        )
        statusDotView.layer?.cornerRadius = 3.25
        statusDotView.isHidden = false

        let actionBtnY: CGFloat = 10.0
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
        let isDrawerOpen = glassForm == .expanded && !transcriptEntries.isEmpty && !isReplyDrawerCollapsed
        let showsInlineStatus = !isDrawerOpen && shouldShowInlineStatusStrip()

        let promptViewportH: CGFloat
        if isDrawerOpen {
            promptViewportH = min(Self.maxAutoPromptEditorHeight, naturalPromptH)
        } else {
            let reservedBottom: CGFloat = showsInlineStatus ? (3.0 + 16.0 + 8.0) : 12.0
            let availableForPrompt = max(Self.minPromptEditorHeight, h - topPad - reservedBottom)
            promptViewportH = availableForPrompt
        }

        let promptFrame = NSRect(
            x: metrics.editorX,
            y: topPad,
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
            y: topPad,
            width: max(60.0, metrics.editorWidth - 4.0),
            height: 20.0
        )

        if showsInlineStatus {
            statusLabel.isHidden = false
            statusLabel.frame = NSRect(
                x: metrics.editorX,
                y: promptFrame.maxY + 3.0,
                width: metrics.editorWidth,
                height: 16.0
            )
        } else {
            statusLabel.isHidden = true
        }

        if isDrawerOpen {
            let dividerY = promptFrame.maxY + 10.0
            drawerDividerView.isHidden = false
            drawerDividerView.frame = NSRect(x: 12.0, y: dividerY, width: max(60.0, w - 24.0), height: 1.0)

            let toolbarY = dividerY + 4.0
            let utilSize: CGFloat = 22.0
            let dismissX = round(w - 12.0 - utilSize)
            dismissReplyButton.isHidden = false
            dismissReplyButton.frame = NSRect(x: dismissX, y: toolbarY, width: utilSize, height: utilSize)

            var headerRightEdge = dismissX - 6.0
            if !latestAssistantReply.isEmpty {
                let copyX = round(dismissX - 4.0 - utilSize)
                copyReplyButton.isHidden = false
                copyReplyButton.frame = NSRect(x: copyX, y: toolbarY, width: utilSize, height: utilSize)
                headerRightEdge = copyX - 6.0
            } else {
                copyReplyButton.isHidden = true
            }

            drawerHeaderLabel.isHidden = false
            drawerHeaderLabel.frame = NSRect(
                x: 14.0,
                y: toolbarY + 3.0,
                width: max(60.0, headerRightEdge - 14.0),
                height: 16.0
            )

            let replyY = toolbarY + utilSize + 2.0
            let replyWidth = max(80.0, w - 28.0)
            let replyViewportH = max(Self.minReplyViewportHeight, h - replyY - 10.0)
            let naturalReplyH = measuredReplyNaturalHeight(forWidth: replyWidth)

            replyScrollView.isHidden = false
            replyScrollView.frame = NSRect(x: 14.0, y: replyY, width: replyWidth, height: replyViewportH)

            let docWidth = max(80.0, replyScrollView.contentSize.width)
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

        let isExpandedOrbPill = w > Self.miniOrbSize.width + 20.0
        let orbSize: CGFloat = isExpandedOrbPill ? 30.0 : 36.0
        let orbY = round((h - orbSize) * 0.5)
        let orbX: CGFloat = isExpandedOrbPill ? 8.0 : round((w - orbSize) * 0.5)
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

        if isExpandedOrbPill {
            let btnSize: CGFloat = 28.0
            let btnX = round(w - 9.0 - btnSize)
            let btnY = round((h - btnSize) * 0.5)

            if lastInteractionStatus == .inProgress {
                stopButton.isHidden = false
                microphoneButton.isHidden = true
                stopButton.frame = NSRect(x: btnX, y: btnY, width: btnSize, height: btnSize)
                stopButton.layer?.cornerRadius = btnSize * 0.5
            } else {
                microphoneButton.isHidden = false
                stopButton.isHidden = true
                microphoneButton.frame = NSRect(x: btnX, y: btnY, width: btnSize, height: btnSize)
                microphoneButton.layer?.cornerRadius = btnSize * 0.5
            }

            statusLabel.isHidden = false
            statusLabel.frame = NSRect(
                x: orbView.frame.maxX + 8.0,
                y: round((h - 16.0) * 0.5),
                width: max(48.0, btnX - orbView.frame.maxX - 14.0),
                height: 16.0
            )
        } else {
            statusLabel.isHidden = true
            microphoneButton.isHidden = true
            stopButton.isHidden = true
        }
    }

    // MARK: - Formatting, History & Visual State Helpers

    private func handlePromptContentUpdated() {
        let isEmpty = promptTextView.string.isEmpty && !promptTextView.hasMarkedText()
        promptPlaceholderLabel.isHidden = !isEmpty
        resizeToFitCurrentState()
        promptTextView.scrollRangeToVisible(promptTextView.selectedRange())
    }

    private func navigatePromptHistory(older: Bool) -> Bool {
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

    private func rebuildReplyAttributedText(scrollToBottomIfPinned: Bool) {
        let clipBounds = replyScrollView.contentView.bounds
        let oldDocHeight = replyTextView.frame.height
        let wasPinnedNearBottom = oldDocHeight <= clipBounds.height + 4.0
            || clipBounds.maxY >= oldDocHeight - 32.0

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

        replyTextView.textStorage?.setAttributedString(result)

        if scrollToBottomIfPinned && wasPinnedNearBottom {
            let end = result.length
            if end > 0 {
                replyTextView.scrollRangeToVisible(NSRange(location: end, length: 0))
            }
        }
    }

    private func refreshDrawerHeaderAndControls() {
        let chevronSymbol = isReplyDrawerCollapsed ? "chevron.down" : "chevron.up"
        Self.applySymbol(chevronSymbol, pointSize: 11, weight: .semibold, to: replyToggleButton, fallbackTitle: isReplyDrawerCollapsed ? "▾" : "▴")

        let lockPrefix = singleAppItem.state == .on ? "🔒 " : ""
        statusLabel.stringValue = lockPrefix + (taskReceipt?.text ?? rawStatusText)
        if isCurrentStatusWarningOrError() {
            drawerHeaderLabel.stringValue = lockPrefix + rawStatusText
            drawerHeaderLabel.textColor = Self.warningStatusTextColor
        } else if let task = activeTaskSummary, lastInteractionStatus == .inProgress {
            drawerHeaderLabel.stringValue = "\(lockPrefix)Working · \(task)"
            drawerHeaderLabel.textColor = Self.normalStatusTextColor
        } else if let taskReceipt {
            drawerHeaderLabel.stringValue = lockPrefix + taskReceipt.text
            drawerHeaderLabel.textColor = taskReceipt.kind == .error ? Self.warningStatusTextColor : Self.normalStatusTextColor
        } else if lastInteractionStatus == .inProgress || transcriptEntries.last?.isFinal == false {
            drawerHeaderLabel.stringValue = "\(lockPrefix)SkyPilot · Replying…"
            drawerHeaderLabel.textColor = Self.normalStatusTextColor
        } else if isMicrophoneActive {
            drawerHeaderLabel.stringValue = "\(lockPrefix)SkyPilot · Listening…"
            drawerHeaderLabel.textColor = Self.normalStatusTextColor
        } else {
            drawerHeaderLabel.stringValue = "\(lockPrefix)SkyPilot"
            drawerHeaderLabel.textColor = Self.normalStatusTextColor
        }
    }

    private func refreshStopButtonAppearance() {
        let isWorking = lastInteractionStatus == .inProgress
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

    private func isCurrentStatusWarningOrError() -> Bool {
        let lower = rawStatusText.lowercased()
        return lower.contains("error")
            || lower.contains("permission")
            || lower.contains("failed")
            || lower.contains("denied")
            || lower.contains("required")
            || lower.contains("unavailable")
            || lower.contains("重新指定窗口")
            || lower.hasPrefix("disconnected:")
    }

    private func refreshStatusIndicatorAppearance() {
        if isCurrentStatusWarningOrError() {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 1.0,
                green: 0.62,
                blue: 0.26,
                alpha: 0.98
            ).cgColor
            statusLabel.textColor = Self.warningStatusTextColor
        } else if hasUnreadReplyInOrb && glassForm == .orb {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 0.32,
                green: 0.88,
                blue: 1.0,
                alpha: 1.0
            ).cgColor
            statusLabel.textColor = Self.normalStatusTextColor
        } else if lastInteractionStatus == .inProgress || isMicrophoneActive {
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
