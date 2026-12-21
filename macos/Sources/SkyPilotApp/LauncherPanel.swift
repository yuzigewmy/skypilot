import AppKit
import CoreGraphics
import Foundation
import SkyPilotOverlay
import SkyPilotProtocol

/// Compact floating Progressive Glass capsule positioned at top-center below the macOS menu bar safe area.
/// Hosts the Metal `BlossomOrbView`, a keyable non-activating prompt input field (`Enter` sends `input.text`
/// without stealing active app activation), microphone toggle, emergency stop button, and live status/transcript line.
@MainActor
public final class LauncherPanel: NSPanel, NSTextFieldDelegate {
    public static let defaultPanelSize = NSSize(width: 540, height: 64)
    private static let topSafeMargin: CGFloat = 12

    public var excludedWindowID: CGWindowID? {
        windowNumber > 0 ? CGWindowID(windowNumber) : nil
    }

    public let glassView: ProgressiveGlassView
    public let orbView: BlossomOrbView
    public let promptTextField: NSTextField
    public let statusLabel: NSTextField
    public let microphoneButton: NSButton
    public let stopButton: NSButton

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
            cornerRadius: 24,
            tintColor: NSColor(srgbRed: 0.06, green: 0.12, blue: 0.24, alpha: 0.26)
        )
        let orb = BlossomOrbView(frame: NSRect(x: 13, y: 13, width: 38, height: 38))

        let promptField = NSTextField(frame: NSRect(x: 62, y: 28, width: 384, height: 24))
        promptField.isEditable = true
        promptField.isSelectable = true
        promptField.isBordered = false
        promptField.drawsBackground = false
        promptField.focusRingType = .none
        promptField.font = .systemFont(ofSize: 14, weight: .medium)
        promptField.textColor = .white
        promptField.lineBreakMode = .byTruncatingTail
        promptField.cell?.isScrollable = true
        promptField.cell?.wraps = false
        promptField.placeholderAttributedString = NSAttributedString(
            string: "Ask SkyPilot or type a command…",
            attributes: [
                .font: NSFont.systemFont(ofSize: 14, weight: .regular),
                .foregroundColor: NSColor.white.withAlphaComponent(0.45)
            ]
        )

        let status = NSTextField(labelWithString: "Ready · ⌥Space to toggle")
        status.frame = NSRect(x: 62, y: 9, width: 384, height: 16)
        status.font = .systemFont(ofSize: 11, weight: .regular)
        status.textColor = NSColor.white.withAlphaComponent(0.68)
        status.lineBreakMode = .byTruncatingTail

        let micBtn = NSButton(frame: NSRect(x: 454, y: 16, width: 32, height: 32))
        micBtn.bezelStyle = .circular
        micBtn.isBordered = false
        micBtn.wantsLayer = true
        micBtn.layer?.cornerRadius = 16
        micBtn.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.12).cgColor
        micBtn.toolTip = "Toggle Microphone"

        let stopBtn = NSButton(frame: NSRect(x: 494, y: 16, width: 32, height: 32))
        stopBtn.bezelStyle = .circular
        stopBtn.isBordered = false
        stopBtn.wantsLayer = true
        stopBtn.layer?.cornerRadius = 16
        stopBtn.layer?.backgroundColor = NSColor(srgbRed: 0.92, green: 0.24, blue: 0.28, alpha: 0.22).cgColor
        stopBtn.toolTip = "Emergency Stop (⌘⇧.)"
        if let stopImg = NSImage(systemSymbolName: "stop.fill", accessibilityDescription: "Stop") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .bold)
            stopBtn.image = stopImg.withSymbolConfiguration(cfg) ?? stopImg
            stopBtn.contentTintColor = NSColor(srgbRed: 1.0, green: 0.42, blue: 0.45, alpha: 0.95)
        } else {
            stopBtn.title = "■"
        }

        self.glassView = glass
        self.orbView = orb
        self.promptTextField = promptField
        self.statusLabel = status
        self.microphoneButton = micBtn
        self.stopButton = stopBtn

        super.init(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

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
        glass.contentView.addSubview(orb)
        glass.contentView.addSubview(promptField)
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
        }
        onWindowVisibilityChanged?()
    }

    public func hideLauncher() {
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
            let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
            microphoneButton.image = img.withSymbolConfiguration(cfg) ?? img
        } else {
            microphoneButton.title = isActive ? "Mic" : "Mute"
        }

        if isActive {
            microphoneButton.contentTintColor = NSColor(srgbRed: 0.22, green: 0.82, blue: 1.0, alpha: 1.0)
            microphoneButton.layer?.backgroundColor = NSColor(
                srgbRed: 0.12,
                green: 0.62,
                blue: 1.0,
                alpha: 0.28
            ).cgColor
        } else {
            microphoneButton.contentTintColor = NSColor.white.withAlphaComponent(0.75)
            microphoneButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.12).cgColor
        }
        if !isActive {
            orbView.speechLevel = 0.0
        }
    }

    public func updateStatusText(_ text: String) {
        statusLabel.stringValue = text
    }

    public func updateSpeechAndInteraction(
        speechLevel: Float,
        status: InteractionStatus
    ) {
        orbView.speechLevel = speechLevel
        orbView.interactionStatus = status
    }

    // MARK: - NSTextFieldDelegate & Button Actions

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
}
