import AppKit
import CoreGraphics
import Foundation
import SkyPilotOverlay
import SkyPilotProtocol

@MainActor
private final class PassthroughDecorationView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

/// Compact floating Progressive Glass capsule positioned at top-center below the macOS menu bar safe area.
/// Hosts the Metal `BlossomOrbView`, a high-contrast recessed prompt input well (`Enter` sends `input.text`
/// without stealing active app activation), microphone toggle, emergency stop button, and live semantic status line.
@MainActor
public final class LauncherPanel: NSPanel, NSTextFieldDelegate {
    public static let defaultPanelSize = NSSize(width: 556, height: 68)
    private static let topSafeMargin: CGFloat = 12

    private static let primaryTextColor = NSColor(srgbRed: 0.97, green: 0.985, blue: 1.0, alpha: 0.99)
    private static let placeholderTextColor = NSColor(srgbRed: 0.76, green: 0.82, blue: 0.92, alpha: 0.80)
    private static let normalStatusTextColor = NSColor(srgbRed: 0.84, green: 0.89, blue: 0.96, alpha: 0.92)
    private static let warningStatusTextColor = NSColor(srgbRed: 1.0, green: 0.84, blue: 0.62, alpha: 0.96)
    private static let insertionCaretColor = NSColor(srgbRed: 0.42, green: 0.85, blue: 1.0, alpha: 1.0)

    public var excludedWindowID: CGWindowID? {
        windowNumber > 0 ? CGWindowID(windowNumber) : nil
    }

    public let glassView: ProgressiveGlassView
    public let orbView: BlossomOrbView
    public let promptTextField: NSTextField
    public let statusLabel: NSTextField
    public let microphoneButton: NSButton
    public let stopButton: NSButton

    private let orbPedestalView: PassthroughDecorationView
    private let inputWellView: PassthroughDecorationView
    private let statusDotView: PassthroughDecorationView
    private var lastInteractionStatus: InteractionStatus = .idle

    public var onSubmitPrompt: (@MainActor (String) -> Void)?
    public var onToggleMicrophone: (@MainActor () -> Void)?
    public var onEmergencyStop: (@MainActor () -> Void)?
    public var onWindowVisibilityChanged: (@MainActor () -> Void)?

    public private(set) var isMicrophoneActive: Bool = false

    public init() {
        _ = NSApplication.shared
        let initialRect = NSRect(origin: .zero, size: Self.defaultPanelSize)

        let glass = ProgressiveGlassView(
            frame: initialRect,
            cornerRadius: 22,
            tintColor: NSColor(srgbRed: 0.08, green: 0.14, blue: 0.26, alpha: 0.20)
        )

        let pedestal = PassthroughDecorationView(frame: NSRect(x: 13, y: 13, width: 42, height: 42))
        pedestal.wantsLayer = true
        pedestal.layer?.cornerRadius = 21
        pedestal.layer?.backgroundColor = NSColor(srgbRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.42).cgColor
        pedestal.layer?.borderWidth = 1.0
        pedestal.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor

        let orb = BlossomOrbView(frame: NSRect(x: 15, y: 15, width: 38, height: 38))

        let inputWell = PassthroughDecorationView(frame: NSRect(x: 64, y: 29, width: 392, height: 28))
        inputWell.wantsLayer = true
        inputWell.layer?.cornerRadius = 9
        inputWell.layer?.cornerCurve = .continuous
        inputWell.layer?.backgroundColor = NSColor(srgbRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.46).cgColor
        inputWell.layer?.borderWidth = 1.0
        inputWell.layer?.borderColor = NSColor.white.withAlphaComponent(0.15).cgColor

        let promptField = NSTextField(frame: NSRect(x: 73, y: 32, width: 374, height: 21))
        promptField.isEditable = true
        promptField.isSelectable = true
        promptField.isBordered = false
        promptField.drawsBackground = false
        promptField.focusRingType = .none
        promptField.font = .systemFont(ofSize: 14, weight: .medium)
        promptField.textColor = Self.primaryTextColor
        promptField.lineBreakMode = .byTruncatingTail
        promptField.cell?.isScrollable = true
        promptField.cell?.wraps = false
        promptField.placeholderAttributedString = NSAttributedString(
            string: "Ask SkyPilot or type a command…",
            attributes: [
                .font: NSFont.systemFont(ofSize: 13.5, weight: .regular),
                .foregroundColor: Self.placeholderTextColor
            ]
        )

        let statusDot = PassthroughDecorationView(frame: NSRect(x: 68, y: 12, width: 6, height: 6))
        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 3
        statusDot.layer?.backgroundColor = NSColor(srgbRed: 0.20, green: 0.83, blue: 0.60, alpha: 0.95).cgColor

        let status = NSTextField(labelWithString: "Ready · ⌥Space to toggle")
        status.frame = NSRect(x: 80, y: 7, width: 376, height: 16)
        status.font = .systemFont(ofSize: 11.5, weight: .medium)
        status.textColor = Self.normalStatusTextColor
        status.lineBreakMode = .byTruncatingTail

        let micBtn = NSButton(frame: NSRect(x: 468, y: 17, width: 34, height: 34))
        micBtn.bezelStyle = .circular
        micBtn.isBordered = false
        micBtn.wantsLayer = true
        micBtn.layer?.cornerRadius = 17
        micBtn.layer?.borderWidth = 1.0
        micBtn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.16).cgColor
        micBtn.layer?.borderColor = NSColor.white.withAlphaComponent(0.24).cgColor
        micBtn.toolTip = "Toggle Microphone"

        let stopBtn = NSButton(frame: NSRect(x: 508, y: 17, width: 34, height: 34))
        stopBtn.bezelStyle = .circular
        stopBtn.isBordered = false
        stopBtn.wantsLayer = true
        stopBtn.layer?.cornerRadius = 17
        stopBtn.layer?.borderWidth = 1.0
        stopBtn.layer?.backgroundColor = NSColor(srgbRed: 0.90, green: 0.20, blue: 0.26, alpha: 0.30).cgColor
        stopBtn.layer?.borderColor = NSColor(srgbRed: 1.0, green: 0.46, blue: 0.50, alpha: 0.46).cgColor
        stopBtn.toolTip = "Emergency Stop (⌘⇧.)"
        if let stopImg = NSImage(systemSymbolName: "stop.fill", accessibilityDescription: "Stop") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .bold)
            stopBtn.image = stopImg.withSymbolConfiguration(cfg) ?? stopImg
            stopBtn.contentTintColor = NSColor(srgbRed: 1.0, green: 0.52, blue: 0.55, alpha: 0.98)
        } else {
            stopBtn.title = "■"
        }

        self.glassView = glass
        self.orbView = orb
        self.promptTextField = promptField
        self.statusLabel = status
        self.microphoneButton = micBtn
        self.stopButton = stopBtn
        self.orbPedestalView = pedestal
        self.inputWellView = inputWell
        self.statusDotView = statusDot

        super.init(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        self.appearance = NSAppearance(named: .darkAqua)
        self.isOpaque = false
        self.backgroundColor = .clear
        self.hasShadow = true
        self.level = .statusBar
        self.sharingType = .none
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
        glass.contentView.addSubview(pedestal)
        glass.contentView.addSubview(orb)
        glass.contentView.addSubview(inputWell)
        glass.contentView.addSubview(promptField)
        glass.contentView.addSubview(statusDot)
        glass.contentView.addSubview(status)
        glass.contentView.addSubview(micBtn)
        glass.contentView.addSubview(stopBtn)
        self.contentView = glass

        promptField.delegate = self
        micBtn.target = self
        micBtn.action = #selector(handleMicrophoneButtonClicked)
        stopBtn.target = self
        stopBtn.action = #selector(handleStopButtonClicked)

        updateMicrophoneState(isActive: false)
        refreshStatusIndicatorAppearance()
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

    // MARK: - Public Presentation & State Updates

    public func positionAtTopCenter(of screen: NSScreen? = NSScreen.main ?? NSScreen.screens.first) {
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 875)
        let size = frame.size
        let originX = round(visible.midX - size.width * 0.5)
        let originY = round(visible.maxY - size.height - Self.topSafeMargin)
        setFrameOrigin(NSPoint(x: originX, y: max(visible.minY + 8, originY)))
    }

    public func showLauncher(focusPrompt: Bool = true) {
        if orbView.isHidden {
            orbView.isHidden = false
        }
        positionAtTopCenter()
        orderFrontRegardless()
        if focusPrompt {
            makeKey()
            makeFirstResponder(promptTextField)
            applyPromptFieldEditorStyling()
            updateInputWellFocusBorder(isFocused: true)
        }
        onWindowVisibilityChanged?()
    }

    public func hideLauncher() {
        updateInputWellFocusBorder(isFocused: false)
        orderOut(nil)
    }

    public func toggleLauncher() {
        if isVisible {
            hideLauncher()
        } else {
            showLauncher(focusPrompt: true)
        }
    }

    public func submitCurrentPrompt() {
        let trimmed = promptTextField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return
        }
        let clamped = ClientEnvelope.truncateInputTextToUTF16Limit(trimmed)
        guard !clamped.isEmpty else {
            return
        }
        promptTextField.stringValue = ""
        onSubmitPrompt?(clamped)
    }

    public func updateMicrophoneState(isActive: Bool) {
        self.isMicrophoneActive = isActive
        let symbolName = isActive ? "mic.fill" : "mic.slash.fill"
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Microphone") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .semibold)
            microphoneButton.image = img.withSymbolConfiguration(cfg) ?? img
        } else {
            microphoneButton.title = isActive ? "Mic" : "Mute"
        }

        if isActive {
            microphoneButton.contentTintColor = NSColor(srgbRed: 0.40, green: 0.90, blue: 1.0, alpha: 1.0)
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
            microphoneButton.contentTintColor = NSColor(srgbRed: 0.92, green: 0.95, blue: 1.0, alpha: 0.92)
            microphoneButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.16).cgColor
            microphoneButton.layer?.borderColor = NSColor.white.withAlphaComponent(0.24).cgColor
        }
        if !isActive {
            orbView.speechLevel = 0.0
        }
        refreshStatusIndicatorAppearance()
    }

    public func updateStatusText(_ text: String) {
        statusLabel.stringValue = text
        refreshStatusIndicatorAppearance()
    }

    public func updateSpeechAndInteraction(
        speechLevel: Float,
        status: InteractionStatus
    ) {
        orbView.speechLevel = speechLevel
        orbView.interactionStatus = status
        if lastInteractionStatus != status {
            lastInteractionStatus = status
            refreshStatusIndicatorAppearance()
        }
    }

    public override func resignKey() {
        super.resignKey()
        updateInputWellFocusBorder(isFocused: false)
    }

    // MARK: - NSTextFieldDelegate & Button Actions

    public func controlTextDidBeginEditing(_ obj: Notification) {
        applyPromptFieldEditorStyling()
        updateInputWellFocusBorder(isFocused: true)
    }

    public func controlTextDidEndEditing(_ obj: Notification) {
        updateInputWellFocusBorder(isFocused: false)
    }

    public func control(
        _ control: NSControl,
        textView: NSTextView,
        doCommandBy commandSelector: Selector
    ) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitCurrentPrompt()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            onEmergencyStop?()
            return true
        }
        return false
    }

    @objc private func handleMicrophoneButtonClicked() {
        onToggleMicrophone?()
    }

    @objc private func handleStopButtonClicked() {
        onEmergencyStop?()
    }

    // MARK: - Visual Styling Helpers

    private func applyPromptFieldEditorStyling() {
        if let editor = promptTextField.currentEditor() as? NSTextView {
            editor.insertionPointColor = Self.insertionCaretColor
        }
    }

    private func updateInputWellFocusBorder(isFocused: Bool) {
        inputWellView.layer?.borderColor = isFocused
            ? NSColor(srgbRed: 0.36, green: 0.75, blue: 1.0, alpha: 0.68).cgColor
            : NSColor.white.withAlphaComponent(0.15).cgColor
    }

    private func refreshStatusIndicatorAppearance() {
        let lower = statusLabel.stringValue.lowercased()
        let isWarningOrError = lower.contains("error")
            || lower.contains("disconnect")
            || lower.contains("permission")
            || lower.contains("failed")
            || lower.contains("denied")
            || lower.contains("required")

        if isWarningOrError {
            statusDotView.layer?.backgroundColor = NSColor(
                srgbRed: 1.0,
                green: 0.62,
                blue: 0.26,
                alpha: 0.98
            ).cgColor
            statusLabel.textColor = Self.warningStatusTextColor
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
}
