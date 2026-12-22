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

@MainActor
private final class LauncherResponsiveLayoutView: NSView {
    var onLayoutSubviews: (@MainActor (NSRect) -> Void)?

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

/// Compact floating smoked-glass capsule positioned at top-center below the macOS menu bar safe area.
/// Supports smooth edge/corner drag resizing (both wider and taller, automatically switching the prompt well
/// into multi-line word-wrapped composition when expanded vertically) with zero outer black border bleed.
@MainActor
public final class LauncherPanel: NSPanel, NSTextFieldDelegate {
    public static let defaultPanelSize = NSSize(width: 556, height: 68)
    public static let minimumPanelSize = NSSize(width: 360, height: 64)
    public static let maximumPanelSize = NSSize(width: 1400, height: 420)
    private static let topSafeMargin: CGFloat = 12
    private static let multilineWellHeightThreshold: CGFloat = 44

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

    private let layoutContainerView: LauncherResponsiveLayoutView
    private let orbPedestalView: PassthroughDecorationView
    private let inputWellView: PassthroughDecorationView
    private let statusDotView: PassthroughDecorationView
    private var lastInteractionStatus: InteractionStatus = .idle
    private var isMultilinePromptMode: Bool = false

    private let singleAppItem = NSMenuItem(title: "限定当前应用", action: #selector(toggleSingleApp), keyEquivalent: "")
    private let reselectItem = NSMenuItem(title: "重新指定窗口", action: #selector(reselectWindow), keyEquivalent: "")
    var onSetSingleAppMode: (@MainActor (Bool) -> Void)?

    public var onSubmitPrompt: (@MainActor (String) -> Void)?
    public var onToggleMicrophone: (@MainActor () -> Void)?
    public var onEmergencyStop: (@MainActor () -> Void)?
    public var onWindowVisibilityChanged: (@MainActor () -> Void)?

    public private(set) var isMicrophoneActive: Bool = false

    public init() {
        _ = NSApplication.shared
        let initialRect = NSRect(origin: .zero, size: Self.defaultPanelSize)

        // Use smoked-dark `.hudWindow` masked glass (`forceFallbackVisualEffect: true`) so WindowServer's
        // stretchable 9-slice `maskImage` clips blur and shadow cleanly with zero outer black border ring.
        let glass = ProgressiveGlassView(
            frame: initialRect,
            cornerRadius: 22,
            tintColor: NSColor(srgbRed: 0.08, green: 0.14, blue: 0.26, alpha: 0.20),
            forceFallbackVisualEffect: true
        )

        let layoutContainer = LauncherResponsiveLayoutView(frame: initialRect)
        layoutContainer.autoresizingMask = [.width, .height]

        let pedestal = PassthroughDecorationView(frame: NSRect(x: 13, y: 13, width: 42, height: 42))
        pedestal.wantsLayer = true
        pedestal.layer?.cornerRadius = 21
        pedestal.layer?.backgroundColor = NSColor(srgbRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.42).cgColor
        pedestal.layer?.borderWidth = 1.0
        pedestal.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor

        let orb = BlossomOrbView(frame: NSRect(x: 15, y: 15, width: 38, height: 38))

        let inputWell = PassthroughDecorationView(frame: NSRect(x: 65, y: 29, width: 391, height: 28))
        inputWell.wantsLayer = true
        inputWell.layer?.cornerRadius = 9
        inputWell.layer?.cornerCurve = .continuous
        inputWell.layer?.backgroundColor = NSColor(srgbRed: 0.02, green: 0.03, blue: 0.06, alpha: 0.46).cgColor
        inputWell.layer?.borderWidth = 1.0
        inputWell.layer?.borderColor = NSColor.white.withAlphaComponent(0.15).cgColor

        let promptField = NSTextField(frame: NSRect(x: 74, y: 32, width: 373, height: 21))
        promptField.isEditable = true
        promptField.isSelectable = true
        promptField.isBordered = false
        promptField.drawsBackground = false
        promptField.focusRingType = .none
        promptField.font = .systemFont(ofSize: 14, weight: .medium)
        promptField.textColor = Self.primaryTextColor
        promptField.usesSingleLineMode = true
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

        let statusDot = PassthroughDecorationView(frame: NSRect(x: 69, y: 12, width: 6, height: 6))
        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 3
        statusDot.layer?.backgroundColor = NSColor(srgbRed: 0.20, green: 0.83, blue: 0.60, alpha: 0.95).cgColor

        let status = NSTextField(labelWithString: "Ready · ⌥Space to toggle")
        status.frame = NSRect(x: 81, y: 7, width: 375, height: 16)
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
        self.layoutContainerView = layoutContainer
        self.orbPedestalView = pedestal
        self.inputWellView = inputWell
        self.statusDotView = statusDot

        super.init(
            contentRect: initialRect,
            styleMask: [.borderless, .resizable, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        self.minSize = Self.minimumPanelSize
        self.maxSize = Self.maximumPanelSize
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
        layoutContainer.addSubview(pedestal)
        layoutContainer.addSubview(orb)
        layoutContainer.addSubview(inputWell)
        layoutContainer.addSubview(promptField)
        layoutContainer.addSubview(statusDot)
        layoutContainer.addSubview(status)
        layoutContainer.addSubview(micBtn)
        layoutContainer.addSubview(stopBtn)
        glass.contentView.addSubview(layoutContainer)
        self.contentView = glass

        layoutContainer.onLayoutSubviews = { [weak self] containerBounds in
            self?.layoutCapsuleControls(in: containerBounds)
        }

        let menu = NSMenu()
        for item in [singleAppItem, reselectItem] {
            item.target = self
            menu.addItem(item)
        }
        reselectItem.isHidden = true
        layoutContainer.menu = menu
        orb.menu = menu
        orb.toolTip = "右键选择「限定当前应用」"

        promptField.delegate = self
        micBtn.target = self
        micBtn.action = #selector(handleMicrophoneButtonClicked)
        stopBtn.target = self
        stopBtn.action = #selector(handleStopButtonClicked)

        updateMicrophoneState(isActive: false)
        refreshStatusIndicatorAppearance()
        layoutCapsuleControls(in: initialRect)
    }

    public override func setFrame(_ frameRect: NSRect, display flag: Bool) {
        let clampedSize = NSSize(
            width: min(max(frameRect.width, Self.minimumPanelSize.width), Self.maximumPanelSize.width),
            height: min(max(frameRect.height, Self.minimumPanelSize.height), Self.maximumPanelSize.height)
        )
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

    // MARK: - Public Presentation & State Updates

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
        if reposition { positionAtTopCenter() }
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
        makeFirstResponder(nil)
        updateInputWellFocusBorder(isFocused: false)
        if isKeyWindow {
            resignKey()
        }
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
        statusLabel.stringValue = singleAppItem.state == .on ? "🔒 \(text)" : text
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
            let flags = NSApp.currentEvent?.modifierFlags ?? []
            if isMultilinePromptMode && (!flags.intersection([.shift, .option]).isEmpty) {
                textView.insertNewlineIgnoringFieldEditor(nil)
                return true
            }
            submitCurrentPrompt()
            return true
        }
        if commandSelector == #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)) {
            if isMultilinePromptMode {
                textView.insertNewlineIgnoringFieldEditor(nil)
                return true
            }
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            onEmergencyStop?()
            return true
        }
        return false
    }

    func updateSingleAppMode(_ enabled: Bool) {
        singleAppItem.state = enabled ? .on : .off
        reselectItem.isHidden = !enabled
    }

    @objc private func toggleSingleApp() {
        onSetSingleAppMode?(singleAppItem.state == .off)
    }

    @objc private func reselectWindow() {
        onSetSingleAppMode?(true)
    }

    @objc private func handleMicrophoneButtonClicked() {
        onToggleMicrophone?()
    }

    @objc private func handleStopButtonClicked() {
        onEmergencyStop?()
    }

    // MARK: - Responsive Layout & Visual Styling Helpers

    /// Dynamically adapts all capsule subviews whenever the floating panel is stretched wider or taller:
    /// - Left Metal Blossom Orb scales gently and stays vertically centered on the left rail.
    /// - Right Mic & Stop circular buttons scale gently and remain anchored to the right rail.
    /// - Bottom Status Dot & Status Label stretch across the full center column width.
    /// - Center Input Well stretches horizontally and expands vertically, seamlessly switching `promptTextField`
    ///   between single-line scrolling (compact height) and multi-line word-wrapping composition (expanded height).
    private func layoutCapsuleControls(in rawBounds: NSRect) {
        let w = max(Self.minimumPanelSize.width, rawBounds.width)
        let h = max(Self.minimumPanelSize.height, rawBounds.height)

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        // 1. Left Orb + Pedestal (gently scales 38..46pt as height expands)
        let orbSize = min(46.0, max(36.0, round(38.0 + max(0.0, h - 68.0) * 0.10)))
        let pedestalSize = orbSize + 4.0
        let pedestalX: CGFloat = 13.0
        let pedestalY = round((h - pedestalSize) * 0.5)
        orbPedestalView.frame = NSRect(x: pedestalX, y: pedestalY, width: pedestalSize, height: pedestalSize)
        orbPedestalView.layer?.cornerRadius = pedestalSize * 0.5
        orbView.frame = NSRect(
            x: pedestalX + 2.0,
            y: pedestalY + 2.0,
            width: orbSize,
            height: orbSize
        )

        // 2. Right Microphone & Emergency Stop circular buttons (pinned to right edge, gently scales 34..40pt)
        let btnSize = min(40.0, max(34.0, round(34.0 + max(0.0, h - 68.0) * 0.07)))
        let rightPad: CGFloat = 14.0
        let btnGap: CGFloat = 6.0
        let stopX = round(w - rightPad - btnSize)
        let micX = round(stopX - btnGap - btnSize)
        let btnY = round((h - btnSize) * 0.5)

        microphoneButton.frame = NSRect(x: micX, y: btnY, width: btnSize, height: btnSize)
        microphoneButton.layer?.cornerRadius = btnSize * 0.5
        stopButton.frame = NSRect(x: stopX, y: btnY, width: btnSize, height: btnSize)
        stopButton.layer?.cornerRadius = btnSize * 0.5

        // 3. Center column horizontal span
        let centerLeft = round(pedestalX + pedestalSize + 10.0)
        let centerRight = max(centerLeft + 120.0, round(micX - 10.0))
        let centerWidth = centerRight - centerLeft

        // 4. Bottom status rail
        let statusY: CGFloat = 7.0
        let statusHeight: CGFloat = 16.0
        statusDotView.frame = NSRect(x: centerLeft + 4.0, y: statusY + 5.0, width: 6.0, height: 6.0)
        statusLabel.frame = NSRect(
            x: centerLeft + 16.0,
            y: statusY,
            width: max(80.0, centerWidth - 16.0),
            height: statusHeight
        )

        // 5. Center recessed Input Well & adaptive single/multi-line prompt text field
        let wellBottom: CGFloat = 28.0
        let wellTop = max(wellBottom + 26.0, h - 11.0)
        let wellHeight = round(wellTop - wellBottom)
        inputWellView.frame = NSRect(
            x: centerLeft,
            y: wellBottom,
            width: centerWidth,
            height: wellHeight
        )
        inputWellView.layer?.cornerRadius = wellHeight >= Self.multilineWellHeightThreshold ? 11.0 : 9.0

        let shouldUseMultiline = wellHeight >= Self.multilineWellHeightThreshold
        if shouldUseMultiline != isMultilinePromptMode {
            isMultilinePromptMode = shouldUseMultiline
            promptTextField.usesSingleLineMode = !shouldUseMultiline
            promptTextField.lineBreakMode = shouldUseMultiline ? .byWordWrapping : .byTruncatingTail
            promptTextField.cell?.wraps = shouldUseMultiline
            promptTextField.cell?.isScrollable = !shouldUseMultiline
        }

        let fieldInsetX: CGFloat = 9.0
        let fieldWidth = max(64.0, centerWidth - fieldInsetX * 2.0)
        if shouldUseMultiline {
            let fieldInsetY: CGFloat = 5.0
            promptTextField.frame = NSRect(
                x: centerLeft + fieldInsetX,
                y: wellBottom + fieldInsetY,
                width: fieldWidth,
                height: max(21.0, wellHeight - fieldInsetY * 2.0)
            )
        } else {
            let singleLineHeight: CGFloat = 21.0
            let fieldY = round(wellBottom + (wellHeight - singleLineHeight) * 0.5)
            promptTextField.frame = NSRect(
                x: centerLeft + fieldInsetX,
                y: fieldY,
                width: fieldWidth,
                height: singleLineHeight
            )
        }

        if let editor = promptTextField.currentEditor() as? NSTextView {
            editor.insertionPointColor = Self.insertionCaretColor
            editor.textContainer?.widthTracksTextView = true
            editor.textContainer?.containerSize = NSSize(
                width: promptTextField.bounds.width,
                height: shouldUseMultiline ? .greatestFiniteMagnitude : promptTextField.bounds.height
            )
        }

        CATransaction.commit()
    }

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
