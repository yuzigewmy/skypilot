import AppKit
import CoreGraphics
import Foundation
@testable import SkyPilotOverlay
import SkyPilotProtocol
import Testing

@Suite("SkyPilotOverlay Geometry, SF Symbol Parser, Progressive Glass & Overlay Panel Tests")
struct OverlayGeometryAndLabelTests {
    private let sampleDisplay = DisplayGeometry(
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    private let secondaryDisplay = DisplayGeometry(
        id: 2,
        originX: 1440,
        originY: -180,
        widthPoints: 1920,
        heightPoints: 1080,
        scaleFactor: 2.0
    )

    // MARK: - 1. OverlayCoordinateSpace & Hex Color Parsing

    @Test("OverlayCoordinateSpace bridges CG top-left points and rects to AppKit bottom-left global space")
    func coordinateSpaceBridgesCGAndAppKit() {
        let primaryHeight: CGFloat = 900

        #expect(
            OverlayCoordinateSpace.cgPointToAppKitGlobal(CGPoint(x: 0, y: 0), primaryScreenHeight: primaryHeight)
                == CGPoint(x: 0, y: 900)
        )
        #expect(
            OverlayCoordinateSpace.cgPointToAppKitGlobal(CGPoint(x: 720, y: 450), primaryScreenHeight: primaryHeight)
                == CGPoint(x: 720, y: 450)
        )
        #expect(
            OverlayCoordinateSpace.cgPointToAppKitGlobal(CGPoint(x: 1440, y: 900), primaryScreenHeight: primaryHeight)
                == CGPoint(x: 1440, y: 0)
        )
        #expect(
            OverlayCoordinateSpace.cgPointToAppKitGlobal(CGPoint(x: 200, y: -300), primaryScreenHeight: primaryHeight)
                == CGPoint(x: 200, y: 1200)
        )

        let cgRect = CGRect(x: 100, y: 200, width: 300, height: 150)
        let appKitRect = OverlayCoordinateSpace.cgRectToAppKitGlobal(cgRect, primaryScreenHeight: primaryHeight)
        #expect(appKitRect == CGRect(x: 100, y: 550, width: 300, height: 150))

        let upperMonitorCG = CGRect(x: 0, y: -1080, width: 1920, height: 1080)
        let upperMonitorAppKit = OverlayCoordinateSpace.cgRectToAppKitGlobal(
            upperMonitorCG,
            primaryScreenHeight: primaryHeight
        )
        #expect(upperMonitorAppKit == CGRect(x: 0, y: 900, width: 1920, height: 1080))

        let localPoint = OverlayCoordinateSpace.cgPointToOverlayLocal(
            CGPoint(x: 1640, y: 20),
            in: secondaryDisplay
        )
        #expect(localPoint == CGPoint(x: 200, y: 200))
    }

    @Test("OverlayCoordinateSpace parses #RGB, #RRGGBB, #RRGGBBAA hex colors and falls back on malformed strings")
    func hexColorParsingSupportsAllFormatsAndFallbacks() throws {
        let fallback = NSColor(srgbRed: 0.25, green: 0.5, blue: 0.75, alpha: 1.0)

        let shortColor = try #require(
            OverlayCoordinateSpace.parseHexColor("#F0A", defaultColor: fallback).usingColorSpace(.sRGB)
        )
        #expect(abs(shortColor.redComponent - 1.0) < 0.001)
        #expect(abs(shortColor.greenComponent - 0.0) < 0.001)
        #expect(abs(shortColor.blueComponent - (170.0 / 255.0)) < 0.001)
        #expect(abs(shortColor.alphaComponent - 1.0) < 0.001)

        let rgbNoHash = try #require(
            OverlayCoordinateSpace.parseHexColor("336699", defaultColor: fallback).usingColorSpace(.sRGB)
        )
        #expect(abs(rgbNoHash.redComponent - (0x33 / 255.0)) < 0.001)
        #expect(abs(rgbNoHash.greenComponent - (0x66 / 255.0)) < 0.001)
        #expect(abs(rgbNoHash.blueComponent - (0x99 / 255.0)) < 0.001)
        #expect(abs(rgbNoHash.alphaComponent - 1.0) < 0.001)

        let rgbaColor = try #require(
            OverlayCoordinateSpace.parseHexColor(" #11223380 ", defaultColor: fallback).usingColorSpace(.sRGB)
        )
        #expect(abs(rgbaColor.redComponent - (0x11 / 255.0)) < 0.001)
        #expect(abs(rgbaColor.greenComponent - (0x22 / 255.0)) < 0.001)
        #expect(abs(rgbaColor.blueComponent - (0x33 / 255.0)) < 0.001)
        #expect(abs(rgbaColor.alphaComponent - (0x80 / 255.0)) < 0.005)

        for invalid in [nil, "", "#", "#12", "#1234", "#12345", "#GG0000", "+12345", "#-12345"] {
            let resolved = OverlayCoordinateSpace.parseHexColor(invalid, defaultColor: fallback)
            #expect(resolved == fallback)
        }
    }

    // MARK: - 2. InkInterpolator Catmull-Rom

    @Test("InkInterpolator handles 0, 1, 2, and N points, filters non-finite inputs, deduplicates zero-distance knots, and preserves endpoints")
    func catmullRomHandlesAllEdgeCases() {
        #expect(InkInterpolator.smoothCatmullRom([]).isEmpty)

        let p0 = CGPoint(x: 42, y: 84)
        #expect(InkInterpolator.smoothCatmullRom([p0]) == [p0])

        let p1 = CGPoint(x: 180, y: 240)
        let twoPointResult = InkInterpolator.smoothCatmullRom([p0, p1], subdivisionsPerSegment: 8)
        #expect(twoPointResult.count >= 2)
        #expect(twoPointResult.first == p0)
        #expect(twoPointResult.last == p1)
        #expect(twoPointResult.allSatisfy { $0.x.isFinite && $0.y.isFinite })

        let controlPoints = [
            CGPoint(x: 0, y: 0),
            CGPoint(x: 100, y: 200),
            CGPoint(x: 250, y: 50),
            CGPoint(x: 400, y: 180)
        ]
        let smoothed = InkInterpolator.smoothCatmullRom(controlPoints, subdivisionsPerSegment: 8)
        #expect(smoothed.count == 1 + (controlPoints.count - 1) * 8)
        #expect(smoothed.first == controlPoints.first)
        #expect(smoothed.last == controlPoints.last)
        #expect(smoothed.allSatisfy { $0.x.isFinite && $0.y.isFinite })

        // Dirty input with duplicate consecutive points and non-finite coordinates
        let dirtyInput = [
            CGPoint(x: CGFloat.nan, y: 10),
            CGPoint(x: 10, y: 20),
            CGPoint(x: 10, y: 20),
            CGPoint(x: 120, y: 90),
            CGPoint(x: CGFloat.infinity, y: 50),
            CGPoint(x: 120, y: 90),
            CGPoint(x: 260, y: 30),
            CGPoint(x: 260, y: -CGFloat.infinity)
        ]
        let cleanedSmoothed = InkInterpolator.smoothCatmullRom(dirtyInput, subdivisionsPerSegment: 6)
        #expect(cleanedSmoothed.count == 1 + (3 - 1) * 6)
        #expect(cleanedSmoothed.first == CGPoint(x: 10, y: 20))
        #expect(cleanedSmoothed.last == CGPoint(x: 260, y: 30))
        #expect(cleanedSmoothed.allSatisfy { $0.x.isFinite && $0.y.isFinite })

        let allInvalid = [
            CGPoint(x: CGFloat.nan, y: 0),
            CGPoint(x: 0, y: CGFloat.infinity)
        ]
        #expect(InkInterpolator.smoothCatmullRom(allInvalid).isEmpty)

        // Degenerate subdivisionsPerSegment <= 0 clamps safely without crashing or dropping knots
        let zeroSubdiv = InkInterpolator.smoothCatmullRom(controlPoints, subdivisionsPerSegment: 0)
        #expect(zeroSubdiv == controlPoints)
        let negativeSubdiv = InkInterpolator.smoothCatmullRom(controlPoints, subdivisionsPerSegment: -4)
        #expect(negativeSubdiv == controlPoints)
    }

    // MARK: - 3. SFSymbolLabelParser

    @Test("SFSymbolLabelParser extracts valid [[sf:...]] tokens and gracefully degrades malformed or unclosed tokens (Review Focus #4)")
    func sfSymbolParserHandlesValidAndMalformedTokens() {
        #expect(SFSymbolLabelParser.parse("").isEmpty)

        // Exact Review Focus #4 pin
        let focusParsed = SFSymbolLabelParser.parse("Click [[sf:square.and.arrow.up]] Export or [[sf:unclosed")
        #expect(
            focusParsed == [
                .text("Click "),
                .sfSymbol("square.and.arrow.up"),
                .text(" Export or [[sf:unclosed")
            ]
        )

        // Empty [[sf:]] and invalid characters degrade and coalesce into surrounding text
        let malformed = SFSymbolLabelParser.parse("A [[sf:]] B [[sf:bad space]] C [[sf:valid_1-2.ok]]!")
        #expect(
            malformed == [
                .text("A [[sf:]] B [[sf:bad space]] C "),
                .sfSymbol("valid_1-2.ok"),
                .text("!")
            ]
        )

        // Unclosed token earlier in string must NOT swallow a valid token later in string
        let unclosedBeforeValid = SFSymbolLabelParser.parse("Start [[sf:unclosed then [[sf:star.fill]] end")
        #expect(
            unclosedBeforeValid == [
                .text("Start [[sf:unclosed then "),
                .sfSymbol("star.fill"),
                .text(" end")
            ]
        )

        // Multi-scalar emoji + nested [[[sf:star.fill]]] brackets
        let emojiAndNested = SFSymbolLabelParser.parse("👨‍👩‍👧‍👦 🚀 [[[sf:star.fill]]]")
        #expect(
            emojiAndNested == [
                .text("👨‍👩‍👧‍👦 🚀 ["),
                .sfSymbol("star.fill"),
                .text("]")
            ]
        )
    }

    @MainActor
    @Test("SFSymbolLabelParser.buildAttributedString embeds real SF Symbols and degrades unknown symbol names to [name]")
    func sfSymbolAttributedStringEmbedsKnownAndFallsBackOnUnknown() {
        let font = NSFont.systemFont(ofSize: 14, weight: .medium)
        let color = NSColor.white

        let knownAttr = SFSymbolLabelParser.buildAttributedString(
            "Tap [[sf:star.fill]] now",
            font: font,
            color: color
        )
        #expect(knownAttr.string.contains("Tap "))
        #expect(knownAttr.string.contains(" now"))

        var foundAttachment = false
        knownAttr.enumerateAttribute(
            .attachment,
            in: NSRange(location: 0, length: knownAttr.length)
        ) { value, _, _ in
            if let attachment = value as? NSTextAttachment, attachment.image != nil {
                foundAttachment = true
            }
        }
        #expect(foundAttachment)

        let unknownAttr = SFSymbolLabelParser.buildAttributedString(
            "Open [[sf:nonexistent.symbol.xyz.999]] menu or [[sf:unclosed",
            font: font,
            color: color
        )
        #expect(unknownAttr.string == "Open [nonexistent.symbol.xyz.999] menu or [[sf:unclosed")
    }

    // MARK: - 4. ProgressiveGlassView

    @MainActor
    @Test("ProgressiveGlassView supports both native macOS 26 NSGlassEffectView and forced NSVisualEffectView fallback")
    func progressiveGlassViewSupportsNativeAndFallbackPaths() {
        let tint = NSColor(srgbRed: 0.2, green: 0.6, blue: 1.0, alpha: 0.3)

        let defaultGlass = ProgressiveGlassView(
            frame: NSRect(x: 0, y: 0, width: 240, height: 120),
            cornerRadius: 20,
            tintColor: tint,
            forceFallbackVisualEffect: false
        )
        let childA = NSView(frame: NSRect(x: 10, y: 10, width: 50, height: 20))
        defaultGlass.contentView.addSubview(childA)
        #expect(defaultGlass.contentView.isDescendant(of: defaultGlass))
        #expect(childA.isDescendant(of: defaultGlass.contentView))
        if #available(macOS 26.0, *) {
            #expect(defaultGlass.usesNativeGlassEffect == true)
        } else {
            #expect(defaultGlass.usesNativeGlassEffect == false)
        }

        let fallbackGlass = ProgressiveGlassView(
            frame: NSRect(x: 0, y: 0, width: 240, height: 120),
            cornerRadius: 16,
            tintColor: tint,
            forceFallbackVisualEffect: true
        )
        fallbackGlass.layoutSubtreeIfNeeded()
        #expect(fallbackGlass.usesNativeGlassEffect == false)
        #expect(fallbackGlass.contentView.isDescendant(of: fallbackGlass))
        let hasVisualEffectSubview = fallbackGlass.subviews.contains { $0 is NSVisualEffectView }
        #expect(hasVisualEffectSubview)

        // Zero-frame initialization followed by dynamic resize updates contentView bounds
        let zeroInitGlass = ProgressiveGlassView()
        zeroInitGlass.frame = NSRect(x: 0, y: 0, width: 300, height: 140)
        zeroInitGlass.layoutSubtreeIfNeeded()
        #expect(zeroInitGlass.contentView.bounds.size == NSSize(width: 300, height: 140))

        // Light-Mode contrast pin: enforces .darkAqua appearance and avoids mutating NSVisualEffectView's private layer tree
        #expect(defaultGlass.appearance?.name == .darkAqua)
        #expect(fallbackGlass.appearance?.name == .darkAqua)
        if let vfx = fallbackGlass.subviews.first(where: { $0 is NSVisualEffectView }) {
            let injectedCustomLayersOnVFX = (vfx.layer?.sublayers ?? []).contains {
                $0.name == "skypilot.glassTint" || $0.name == "skypilot.glassBorder"
            }
            #expect(injectedCustomLayersOnVFX == false)
        }
    }

    // MARK: - 5. AgentCursorPanel

    @MainActor
    @Test func returnAnimationNeverMovesLogicalCursor() throws {
        let panel = AgentCursorPanel()
        defer { panel.close() }
        let screen = CGRect(x: -1440, y: -100, width: 1440, height: 900)
        let click = CGPoint(x: -300, y: 400)
        let target = CGPoint(x: -135, y: 710)
        for pressed in [true, false] {
            panel.updateCursor(cgPoint: click, angleDegrees: -15, isPressed: pressed, primaryScreenHeight: 900)
        }
        panel.returnCursor(to: target, in: screen, reduceMotion: false)
        let layers = try #require(panel.contentView?.layer?.sublayers)
        let arrows = layers.filter { $0.animation(forKey: "cursorReturn") != nil }
        #expect(arrows.count == 2)
        for layer in arrows {
            let group = try #require(layer.animation(forKey: "cursorReturn") as? CAAnimationGroup)
            #expect(group.duration >= 0.18 && group.duration <= 0.26)
            let move = try #require(group.animations?.compactMap { $0 as? CABasicAnimation }.first { $0.keyPath == "position" })
            let end = try #require(move.toValue as? CGPoint)
            #expect(end.x + panel.frame.minX == target.x)
            #expect(panel.frame.maxY - end.y == target.y)
        }
        #expect(panel.currentCursorCGPoint == click && panel.currentAngleDegrees == -15)
        #expect(!panel.isCursorPressed && panel.tapBurstGeneration == 1)
        #expect(!panel.isVisible && panel.ignoresMouseEvents)
        let next = CGPoint(x: -303, y: 408)
        panel.updateCursor(cgPoint: next, angleDegrees: 30, isPressed: true, primaryScreenHeight: 900)
        #expect(panel.currentCursorCGPoint == next)
        #expect(panel.frame.midX == next.x && panel.frame.midY == 900 - next.y)
        #expect(panel.tapBurstGeneration == 2)
        #expect(arrows.allSatisfy { $0.opacity == 1 && $0.animation(forKey: "cursorReturn") == nil })
    }

    @MainActor
    @Test func hiddenFarCrossScreenAndReducedMotionNeverFly() throws {
        let panel = AgentCursorPanel()
        defer { panel.close() }
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let start = CGPoint(x: 1370, y: 400)
        for target in [nil, CGPoint(x: 1450, y: 500), CGPoint(x: 100, y: 300), CGPoint(x: 1200, y: 400)] {
            panel.updateCursor(cgPoint: start, angleDegrees: 0, isPressed: false, primaryScreenHeight: 900)
            let original = panel.frame
            panel.returnCursor(to: target, in: screen, reduceMotion: target?.x == 1200)
            #expect(panel.frame == original)
            #expect(panel.currentCursorCGPoint == start)
            let layers = try #require(panel.contentView?.layer?.sublayers)
            for layer in layers {
                let group = layer.animation(forKey: "cursorReturn") as? CAAnimationGroup
                #expect(group?.animations?.count ?? 0 <= 1)
            }
        }
        panel.presentConfirmation(confirmId: "existing", cgPoint: start, title: "确认", timeoutMs: 5000,
                                  primaryScreenHeight: 900, onDecision: { _ in })
        let frame = panel.frame
        panel.returnCursor(to: CGPoint(x: 1260, y: 450), in: screen, reduceMotion: false)
        #expect(panel.frame == frame)
        #expect(panel.activeConfirmationID == "existing" && !panel.ignoresMouseEvents)
    }

    @MainActor
    @Test("AgentCursorPanel configures non-activating screen-capture-excluded flags, TapBurst edge trigger, and ConfirmPill idempotence")
    func agentCursorPanelFlagsTapBurstAndConfirmationLifecycle() async throws {
        let panel = AgentCursorPanel()
        defer { panel.close() }

        #expect(panel.styleMask.contains(.borderless))
        #expect(panel.styleMask.contains(.nonactivatingPanel))
        #expect(panel.isOpaque == false)
        #expect(panel.backgroundColor == .clear)
        #expect(panel.hasShadow == false)
        #expect(panel.ignoresMouseEvents == true)
        #expect(panel.level == .screenSaver)
        #expect(panel.sharingType == .none)
        #expect(panel.collectionBehavior.contains(.canJoinAllSpaces))
        #expect(panel.collectionBehavior.contains(.fullScreenAuxiliary))
        #expect(panel.collectionBehavior.contains(.stationary))
        #expect(panel.collectionBehavior.contains(.ignoresCycle))

        if panel.windowNumber > 0 {
            #expect(panel.excludedWindowID == CGWindowID(panel.windowNumber))
        } else {
            #expect(panel.excludedWindowID == nil)
        }

        // TapBurst triggers exclusively on false -> true transition
        let initialBursts = panel.tapBurstGeneration
        panel.updateCursor(cgPoint: CGPoint(x: 300, y: 400), angleDegrees: -15, isPressed: false, primaryScreenHeight: 900)
        #expect(panel.tapBurstGeneration == initialBursts)

        panel.updateCursor(cgPoint: CGPoint(x: 300, y: 400), angleDegrees: -15, isPressed: true, primaryScreenHeight: 900)
        #expect(panel.tapBurstGeneration == initialBursts + 1)

        panel.updateCursor(cgPoint: CGPoint(x: 305, y: 402), angleDegrees: -10, isPressed: true, primaryScreenHeight: 900)
        #expect(panel.tapBurstGeneration == initialBursts + 1)

        panel.updateCursor(cgPoint: CGPoint(x: 305, y: 402), angleDegrees: 0, isPressed: false, primaryScreenHeight: 900)
        #expect(panel.tapBurstGeneration == initialBursts + 1)

        panel.updateCursor(cgPoint: CGPoint(x: 305, y: 402), angleDegrees: 0, isPressed: true, primaryScreenHeight: 900)
        #expect(panel.tapBurstGeneration == initialBursts + 2)

        // 1) Approve idempotence
        var approveDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_approve",
            cgPoint: CGPoint(x: 500, y: 400),
            title: "Confirm [[sf:trash]] Delete?",
            timeoutMs: 5_000,
            primaryScreenHeight: 900
        ) { approved in
            approveDecisions.append(approved)
        }
        #expect(panel.ignoresMouseEvents == false)
        panel.resolveActiveConfirmation(approved: true)
        panel.resolveActiveConfirmation(approved: false)
        panel.cancelConfirmation(confirmId: "cfm_approve")
        #expect(approveDecisions == [true])
        #expect(panel.ignoresMouseEvents == true)

        // 2) Reject idempotence
        var rejectDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_reject",
            cgPoint: CGPoint(x: 500, y: 400),
            title: "Send Payment?",
            timeoutMs: 5_000,
            primaryScreenHeight: 900
        ) { approved in
            rejectDecisions.append(approved)
        }
        #expect(panel.ignoresMouseEvents == false)
        panel.resolveActiveConfirmation(approved: false)
        panel.resolveActiveConfirmation(approved: true)
        #expect(rejectDecisions == [false])
        #expect(panel.ignoresMouseEvents == true)

        // 3) Cancel idempotence (mismatched ID ignored; matching ID cancels timeout without firing decision)
        var cancelDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_cancel",
            cgPoint: CGPoint(x: 500, y: 400),
            title: "Quit App?",
            timeoutMs: 60,
            primaryScreenHeight: 900
        ) { approved in
            cancelDecisions.append(approved)
        }
        panel.cancelConfirmation(confirmId: "wrong_id")
        #expect(panel.ignoresMouseEvents == false)

        panel.cancelConfirmation(confirmId: "cfm_cancel")
        #expect(panel.ignoresMouseEvents == true)
        try await Task.sleep(nanoseconds: 110_000_000)
        panel.resolveActiveConfirmation(approved: true)
        #expect(cancelDecisions.isEmpty)

        // 4) Timeout auto-rejects once
        var timeoutDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_timeout",
            cgPoint: CGPoint(x: 500, y: 400),
            title: "Format Disk?",
            timeoutMs: 45,
            primaryScreenHeight: 900
        ) { approved in
            timeoutDecisions.append(approved)
        }
        try await Task.sleep(nanoseconds: 120_000_000)
        panel.resolveActiveConfirmation(approved: true)
        #expect(timeoutDecisions == [false])
        #expect(panel.ignoresMouseEvents == true)
    }

    // MARK: - 6. DesktopAnnotationOverlay

    @MainActor
    @Test("A long result keeps its qualification visible on the second line")
    func longTaskReceipt() throws {
        let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)
        let text = "已将 12 项写入新文档，未保存"
        let view = try #require(TaskReceiptView(receipt: TaskReceipt(kind: .success, text: text),
            anchor: CGRect(x: 340, y: 100, width: 50, height: 50), bounds: bounds, visible: bounds, avoiding: []))
        let label = try #require(view.card.contentView.subviews.compactMap { $0 as? NSTextField }.first)
        #expect(label.stringValue == text)
        #expect(label.maximumNumberOfLines == 2)
        #expect(label.frame.height >= 36)
    }

    @MainActor
    private func showReceipt(_ overlay: DesktopAnnotationOverlay) throws -> TaskReceiptView {
        overlay.attachToDisplay(sampleDisplay, primaryScreenHeight: 900)
        overlay.showTaskReceipt(TaskReceipt(kind: .info, text: "已填入「上海」\n未提交", commandId: "field"),
                                anchor: CGRect(x: 420, y: 280, width: 220, height: 30))
        return try #require(overlay.contentView?.subviews.compactMap { $0 as? TaskReceiptView }.first)
    }

    @MainActor
    @Test("The receipt owns only two hit regions, without any saved drawings")
    func receiptOnlyCloseHandleWorks() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        let receipt = try showReceipt(overlay)
        let canvas = try #require(overlay.contentView)
        #expect(overlay.activeAnnotationIDs.isEmpty && overlay.dismissHitRectsInOverlay.count == 2)
        #expect(!overlay.isOpaque && overlay.sharingType == .none)
        for control in [receipt.closeButton, receipt.handle] {
            let r = canvas.convert(control.bounds, from: control)
            #expect(r.width >= 28 && r.height >= 28)
            #expect(overlay.dismissHitRectsInOverlay.contains(r))
            let p = CGPoint(x: r.midX, y: r.midY)
            overlay.updatePointerHover(atOverlayPoint: p)
            #expect(!overlay.ignoresMouseEvents)
            #expect(canvas.hitTest(canvas.convert(p, to: canvas.superview)) === control)
        }
        receipt.closeButton.performClick(nil)
        #expect(overlay.ignoresMouseEvents && overlay.dismissHitRectsInOverlay.isEmpty)
        #expect(receipt.superview == nil)
    }

    @MainActor
    @Test("A body click reaches an underlying search page exactly once, controls consume it")
    func bodyClickPassesThrough() throws {
        let overlay = DesktopAnnotationOverlay(allowScreenRecording: true)
        defer { overlay.close() }
        let receipt = try showReceipt(overlay)
        let canvas = try #require(overlay.contentView)
        let page = NSButton(frame: canvas.bounds)
        var underlyingClicks = 0
        for p in [CGPoint(x: receipt.card.frame.midX, y: receipt.card.frame.midY)] +
            overlay.dismissHitRectsInOverlay.map({ CGPoint(x: $0.midX, y: $0.midY) }) {
            overlay.updatePointerHover(atOverlayPoint: p)
            let hit = canvas.hitTest(canvas.convert(p, to: canvas.superview))
            #expect(overlay.ignoresMouseEvents == (hit == nil))
            if overlay.ignoresMouseEvents, page.hitTest(p) != nil { underlyingClicks += 1 }
        }
        #expect(underlyingClicks == 1 && overlay.sharingType == .readOnly)
    }

    @MainActor
    @Test("Drag stays captured beyond the handle and only moves after the threshold")
    func draggedCardStaysInPlace() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        let receipt = try showReceipt(overlay)
        let handle = receipt.handle
        let start = handle.convert(CGPoint(x: 14, y: 14), to: nil)
        let original = receipt.card.frame
        func event(_ kind: NSEvent.EventType, _ dx: CGFloat) throws -> NSEvent {
            try #require(NSEvent.mouseEvent(with: kind, location: CGPoint(x: start.x + dx, y: start.y),
                                            modifierFlags: [], timestamp: 0, windowNumber: overlay.windowNumber,
                                            context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        handle.mouseDown(with: try event(.leftMouseDown, 0))
        handle.mouseDragged(with: try event(.leftMouseDragged, 3))
        #expect(receipt.card.frame == original)
        overlay.updatePointerHover(atOverlayPoint: .zero)
        #expect(!overlay.ignoresMouseEvents)
        handle.mouseDragged(with: try event(.leftMouseDragged, 130))
        handle.mouseUp(with: try event(.leftMouseUp, 130))
        overlay.updatePointerHover(atOverlayPoint: .zero)
        #expect(overlay.ignoresMouseEvents)
        #expect(receipt.card.frame == original.offsetBy(dx: 130, dy: 0))
        #expect(overlay.dismissHitRectsInOverlay.contains(receipt.convert(handle.bounds, from: handle)))
    }

    @MainActor
    @Test("moveExplanationCard captures just the handle, keeps the body transparent and leaves the task alone")
    func moveExplanationCard() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        let action = DesktopAction.platter(id: "step", rect: .init(x1: 200, y1: 200, x2: 500, y2: 460),
                                           title: "下一步", body: "在这里输入")
        overlay.apply(action, in: sampleDisplay)
        let canvas = try #require(overlay.contentView)
        let card = try #require(canvas.subviews.compactMap { $0 as? ProgressiveGlassView }.first { $0.frame.width > 180 })
        let buttons = card.contentView.subviews.compactMap { $0 as? NSButton }
        #expect(buttons.count == 2)
        let handle = try #require(buttons.first { $0.accessibilityLabel() == "拖动讲解卡" })
        let close = try #require(buttons.first { $0 !== handle })
        let original = card.frame
        func point(_ button: NSButton) -> CGPoint {
            button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: canvas)
        }
        func hit(_ p: CGPoint) -> NSView? { canvas.hitTest(canvas.convert(p, to: canvas.superview)) }
        #expect(hit(point(handle)) === handle)
        #expect(hit(point(close)) === close)
        let edge = handle.convert(CGPoint(x: -1, y: handle.bounds.midY), to: canvas)
        #expect(hit(edge) == nil)
        overlay.updatePointerHover(atOverlayPoint: edge)
        #expect(overlay.ignoresMouseEvents)
        let modified = try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: canvas.convert(point(close), to: nil),
            modifierFlags: .command, timestamp: 0, windowNumber: overlay.windowNumber, context: nil,
            eventNumber: 1, clickCount: 1, pressure: 1))
        close.mouseDown(with: modified)
        #expect(overlay.activeAnnotationIDs == ["step"])
        let start = canvas.convert(point(handle), to: nil)
        func event(_ kind: NSEvent.EventType, _ dx: CGFloat) throws -> NSEvent {
            try #require(NSEvent.mouseEvent(with: kind, location: CGPoint(x: start.x + dx, y: start.y),
                                            modifierFlags: [], timestamp: 0, windowNumber: overlay.windowNumber,
                                            context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        handle.mouseDown(with: try event(.leftMouseDown, 0))
        for dx in [2.5, 3.5] {
            handle.mouseDragged(with: try event(.leftMouseDragged, dx))
            #expect(card.frame == original)
        }
        overlay.updatePointerHover(atOverlayPoint: .zero)
        #expect(!overlay.ignoresMouseEvents)
        handle.mouseDragged(with: try event(.leftMouseDragged, 4))
        #expect(card.frame == original.offsetBy(dx: 4, dy: 0))
        handle.mouseDragged(with: try event(.leftMouseDragged, 160))
        handle.mouseUp(with: try event(.leftMouseUp, 160))
        let moved = original.offsetBy(dx: 160, dy: 0)
        #expect(card.frame == moved)
        #expect(overlay.dismissHitRectsInOverlay.contains(canvas.convert(handle.bounds, from: handle)))
        let body = CGPoint(x: moved.midX, y: moved.midY)
        #expect(hit(body) == nil)
        overlay.updatePointerHover(atOverlayPoint: body)
        #expect(overlay.ignoresMouseEvents)
        overlay.apply(action, in: sampleDisplay)
        #expect(card.frame == moved)
        handle.mouseDown(with: try event(.leftMouseDown, 160))
        handle.cancelOperation(nil)
        handle.mouseDragged(with: try event(.leftMouseDragged, 240))
        #expect(card.frame == moved)
        overlay.updatePointerHover(atOverlayPoint: body)
        #expect(overlay.ignoresMouseEvents)
        overlay.attachToDisplay(secondaryDisplay)
        overlay.attachToDisplay(sampleDisplay)
        let restored = try #require(canvas.subviews.compactMap { $0 as? ProgressiveGlassView }.first { $0.frame.width > 180 })
        #expect(restored.frame == moved)
        let dismiss = try #require(restored.contentView.subviews.compactMap { $0 as? NSButton }.first { $0.title == "×" })
        dismiss.performClick(nil)
        #expect(overlay.activeAnnotationIDs.isEmpty)
        #expect(overlay.dismissHitRectsInOverlay.isEmpty)
    }

    @MainActor
    @Test("A platter initially clamped at the edge keeps the drag relative to its visible position")
    func clampedPlatterOffset() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        let action = DesktopAction.platter(id: "tip", rect: .init(x1: 950, y1: 960, x2: 990, y2: 995), title: "操作", body: "说明")
        overlay.apply(action, in: sampleDisplay)
        let card = try #require(overlay.contentView?.subviews.compactMap { $0 as? ProgressiveGlassView }.first { $0.frame.width >= 180 })
        let handle = try #require(card.contentView.subviews.compactMap { $0 as? NSButton }.first { $0.accessibilityLabel() == "拖动讲解卡" })
        let start = handle.convert(CGPoint(x: 11, y: 11), to: nil)
        let target = card.frame.offsetBy(dx: -80, dy: -80)
        func event(_ kind: NSEvent.EventType, _ delta: CGFloat) throws -> NSEvent {
            try #require(NSEvent.mouseEvent(with: kind, location: CGPoint(x: start.x - delta, y: start.y + delta),
                                            modifierFlags: [], timestamp: 0, windowNumber: overlay.windowNumber,
                                            context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        handle.mouseDown(with: try event(.leftMouseDown, 0))
        handle.mouseDragged(with: try event(.leftMouseDragged, 80))
        handle.mouseUp(with: try event(.leftMouseUp, 80))
        #expect(card.frame == target)
        overlay.apply(action, in: sampleDisplay)
        #expect(card.frame == target)
    }

    @MainActor
    @Test("A receipt stays readable while an accessibility control has focus")
    func focusedReceiptLifetime() async throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        overlay.attachToDisplay(sampleDisplay)
        overlay.showTaskReceipt(.init(kind: .info, text: "已选中"), anchor: CGRect(x: 200, y: 180, width: 120, height: 30))
        let receipt = try #require(overlay.contentView?.subviews.compactMap { $0 as? TaskReceiptView }.first)
        receipt.closeButton.setAccessibilityFocused(true)
        try await Task.sleep(for: .seconds(3.1))
        #expect(overlay.taskReceiptAnchor != nil)
        #expect(!receipt.hitRects.isEmpty)
        receipt.closeButton.setAccessibilityFocused(false)
    }

    @MainActor
    @Test("Switching displays restores the original circle without restoring its receipt")
    func receiptIsNeverRestoredFromDisplaySnapshot() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        overlay.apply(.shape(id: "field", shape: .circle,
                             rect: NormalizedRect(x1: 50, y1: 50, x2: 150, y2: 150)), in: sampleDisplay)
        let snapshot = overlay.snapshotsByDisplayID
        let receipt = try showReceipt(overlay)
        #expect(overlay.dismissHitRectsInOverlay.count == 3)
        receipt.closeButton.performClick(nil)
        #expect(overlay.activeAnnotationIDs == ["field"] && overlay.dismissHitRectsInOverlay.count == 1)
        _ = try showReceipt(overlay)
        #expect(overlay.snapshotsByDisplayID == snapshot)
        overlay.attachToDisplay(secondaryDisplay, primaryScreenHeight: 900)
        #expect(overlay.dismissHitRectsInOverlay.isEmpty)
        overlay.attachToDisplay(sampleDisplay, primaryScreenHeight: 900)
        #expect(overlay.activeAnnotationIDs == ["field"] && overlay.dismissHitRectsInOverlay.count == 1)
        _ = try showReceipt(overlay)
        overlay.apply(.clearAnnotations(targetId: nil), in: sampleDisplay)
        #expect(overlay.dismissHitRectsInOverlay.isEmpty && overlay.ignoresMouseEvents)
    }

    @MainActor
    @Test("DesktopAnnotationOverlay applies ink/eraser, shapes (including polyline), platters, labels, ID upserts, and targeted/full clears")
    func desktopAnnotationOverlayLifecycleAndUpsert() {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }

        #expect(overlay.styleMask.contains(.borderless))
        #expect(overlay.styleMask.contains(.nonactivatingPanel))
        #expect(overlay.isOpaque == false)
        #expect(overlay.backgroundColor == .clear)
        #expect(overlay.hasShadow == false)
        #expect(overlay.ignoresMouseEvents == true)
        #expect(overlay.level == .floating)
        #expect(overlay.sharingType == .none)
        #expect(overlay.collectionBehavior.contains(.canJoinAllSpaces))
        #expect(overlay.collectionBehavior.contains(.fullScreenAuxiliary))
        #expect(overlay.collectionBehavior.contains(.stationary))
        #expect(overlay.collectionBehavior.contains(.ignoresCycle))

        overlay.attachToDisplay(secondaryDisplay, primaryScreenHeight: 900)
        #expect(overlay.frame == CGRect(x: 1440, y: 0, width: 1920, height: 1080))

        overlay.attachToDisplay(sampleDisplay, primaryScreenHeight: 900)
        #expect(overlay.frame == CGRect(x: 0, y: 0, width: 1440, height: 900))
        #expect(overlay.activeAnnotationCount == 0)

        // 1) Ink pen + streaming upsert (delta -> ready keeps single entry)
        overlay.apply(
            .ink(
                id: "ink_1",
                tool: .pen,
                points: [NormalizedPoint(x: 100, y: 500), NormalizedPoint(x: 500, y: 500)],
                colorHex: "#00B4FF",
                lineWidth: 4.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 1)
        #expect(overlay.activeAnnotationIDs == ["ink_1"])

        overlay.apply(
            .ink(
                id: "ink_1",
                tool: .pen,
                points: [
                    NormalizedPoint(x: 100, y: 500),
                    NormalizedPoint(x: 500, y: 500),
                    NormalizedPoint(x: 800, y: 500)
                ],
                colorHex: "#00B4FF",
                lineWidth: 4.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 1)

        // 2) Highlighter at top of screen (far from y=500)
        overlay.apply(
            .ink(
                id: "hl_top",
                tool: .highlighter,
                points: [NormalizedPoint(x: 100, y: 100), NormalizedPoint(x: 300, y: 100)],
                colorHex: "#FFEB3B",
                lineWidth: 18.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 2)

        // 3) Eraser crossing ink_1 at (450, 500) removes ink_1 while keeping hl_top
        overlay.apply(
            .ink(
                id: nil,
                tool: .eraser,
                points: [NormalizedPoint(x: 450, y: 400), NormalizedPoint(x: 450, y: 600)],
                colorHex: nil,
                lineWidth: 24.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationIDs == ["hl_top"])
        #expect(overlay.activeAnnotationCount == 1)

        // 4) Shapes: circle, box, arrow, line, polyline
        overlay.apply(
            .shape(
                id: "shape_circle",
                shape: .circle,
                rect: NormalizedRect(x1: 200, y1: 200, x2: 350, y2: 350),
                points: nil,
                colorHex: "#FF3B30",
                fillHex: "#FF3B3022",
                lineWidth: 3.0
            ),
            in: sampleDisplay
        )
        overlay.apply(
            .shape(
                id: "shape_box",
                shape: .box,
                rect: NormalizedRect(x1: 400, y1: 200, x2: 550, y2: 320),
                points: nil,
                colorHex: "#34C759",
                fillHex: nil,
                lineWidth: 2.5
            ),
            in: sampleDisplay
        )
        overlay.apply(
            .shape(
                id: "shape_arrow",
                shape: .arrow,
                rect: NormalizedRect(x1: 700, y1: 700, x2: 550, y2: 400),
                points: nil,
                colorHex: "#FF9500",
                fillHex: nil,
                lineWidth: 3.5
            ),
            in: sampleDisplay
        )
        overlay.apply(
            .shape(
                id: "shape_line",
                shape: .line,
                rect: NormalizedRect(x1: 100, y1: 800, x2: 400, y2: 820),
                points: nil,
                colorHex: "#AF52DE",
                fillHex: nil,
                lineWidth: 2.0
            ),
            in: sampleDisplay
        )
        overlay.apply(
            .shape(
                id: "shape_poly",
                shape: .polyline,
                rect: nil,
                points: [
                    NormalizedPoint(x: 600, y: 150),
                    NormalizedPoint(x: 700, y: 220),
                    NormalizedPoint(x: 760, y: 160),
                    NormalizedPoint(x: 840, y: 240)
                ],
                colorHex: "#5AC8FA",
                fillHex: nil,
                lineWidth: 3.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 6)

        // 5) Platter + in-place upsert without duplicating subviews
        overlay.apply(
            .platter(
                id: "platter_1",
                rect: NormalizedRect(x1: 620, y1: 500, x2: 920, y2: 680),
                title: "Step 1 [[sf:sparkles]]",
                body: "Click [[sf:square.and.arrow.up]] Export in toolbar",
                tintHex: "#0A84FF33",
                cornerRadius: 20
            ),
            in: sampleDisplay
        )
        let subviewCountAfterFirstPlatter = overlay.contentView?.subviews.count ?? 0
        overlay.apply(
            .platter(
                id: "platter_1",
                rect: NormalizedRect(x1: 630, y1: 510, x2: 930, y2: 700),
                title: "Step 1 Updated [[sf:checkmark.circle.fill]]",
                body: "Export ready",
                tintHex: "#30D15833",
                cornerRadius: 22
            ),
            in: sampleDisplay
        )
        #expect(overlay.contentView?.subviews.count == subviewCountAfterFirstPlatter)
        #expect(overlay.activeAnnotationCount == 7)

        // 6) Labels across typography styles + upsert
        overlay.apply(
            .label(
                id: "label_1",
                point: NormalizedPoint(x: 250, y: 180),
                text: "[[sf:hand.tap.fill]] Click Here",
                style: "headline",
                colorHex: "#FFFFFF",
                emphasized: true
            ),
            in: sampleDisplay
        )
        let subviewCountAfterLabel = overlay.contentView?.subviews.count ?? 0
        overlay.apply(
            .label(
                id: "label_1",
                point: NormalizedPoint(x: 255, y: 185),
                text: "[[sf:hand.tap.fill]] Updated Label",
                style: "largeTitle",
                colorHex: "#FFD60A",
                emphasized: false
            ),
            in: sampleDisplay
        )
        #expect(overlay.contentView?.subviews.count == subviewCountAfterLabel)
        #expect(overlay.activeAnnotationCount == 8)

        // Verify all 11 typography styles apply cleanly
        let allStyles = [
            "largeTitle", "title1", "title2", "title3", "headline",
            "body", "callout", "subheadline", "footnote", "caption1", "caption2"
        ]
        for styleName in allStyles {
            overlay.apply(
                .label(
                    id: "label_1",
                    point: NormalizedPoint(x: 255, y: 185),
                    text: "Style \(styleName) [[sf:sparkles]]",
                    style: styleName,
                    colorHex: "#FFFFFF",
                    emphasized: true
                ),
                in: sampleDisplay
            )
        }
        #expect(overlay.activeAnnotationCount == 8)

        // Force synchronous display pass to exercise drawing pipeline without errors
        overlay.contentView?.layoutSubtreeIfNeeded()
        if let contentView = overlay.contentView, contentView.bounds.width > 0, contentView.bounds.height > 0 {
            _ = contentView.bitmapImageRepForCachingDisplay(in: contentView.bounds)
        }

        // 7) Targeted clear removes only matching ID
        overlay.apply(.clearAnnotations(targetId: "shape_box"), in: sampleDisplay)
        #expect(!overlay.activeAnnotationIDs.contains("shape_box"))
        #expect(overlay.activeAnnotationCount == 7)

        overlay.apply(.clearAnnotations(targetId: "platter_1"), in: sampleDisplay)
        #expect(!overlay.activeAnnotationIDs.contains("platter_1"))
        #expect(overlay.activeAnnotationCount == 6)

        // 8) Full clear removes everything
        overlay.apply(.clearAnnotations(targetId: nil), in: sampleDisplay)
        #expect(overlay.activeAnnotationCount == 0)
        #expect(overlay.activeAnnotationIDs.isEmpty)
    }

    // MARK: - 7. Adversarial Regression Suite (Findings #1 - #6)

    @MainActor
    @Test("AgentCursorPanel resolves superseded/closed confirmations with false, clamps ConfirmPill near (1000, 1000), anchors pill across cursor moves, and isolates hitTest")
    func agentCursorPanelRegressionSupersedeClampAndHitTest() {
        let panel = AgentCursorPanel()

        // Finding #1: Superseding presentConfirmation fires prior onDecision(false) deterministically once
        var firstDecisions: [Bool] = []
        var secondDecisions: [Bool] = []

        panel.presentConfirmation(
            confirmId: "cfm_first",
            cgPoint: CGPoint(x: 400, y: 300),
            title: "First Action",
            timeoutMs: 10_000,
            primaryScreenHeight: 900
        ) { approved in
            firstDecisions.append(approved)
        }
        #expect(firstDecisions.isEmpty)

        // Supersede while cfm_first is still active
        let bottomRightCorner = CoordinateMapper.toScreenPoint(
            NormalizedPoint(x: 1000, y: 1000),
            in: sampleDisplay
        )
        panel.presentConfirmation(
            confirmId: "cfm_second",
            cgPoint: bottomRightCorner,
            title: "Corner Action",
            timeoutMs: 10_000,
            primaryScreenHeight: 900
        ) { approved in
            secondDecisions.append(approved)
        }
        #expect(firstDecisions == [false])
        #expect(secondDecisions.isEmpty)

        // Finding #2: Near (1000, 1000) / bottom-right edge, ConfirmPill flips & clamps inside 1440x900 screen bounds
        let screenBounds = CGRect(x: 0, y: 0, width: 1440, height: 900)
        guard let initialPillFrame = panel.activeConfirmPillScreenFrame else {
            Issue.record("Expected activeConfirmPillScreenFrame to be non-nil while confirmation is active")
            panel.close()
            return
        }
        #expect(screenBounds.contains(initialPillFrame))
        #expect(initialPillFrame.size == CGSize(width: 280, height: 96))

        // Moving cursor while confirmation is active keeps pill screen frame anchored
        panel.updateCursor(
            cgPoint: CGPoint(x: 200, y: 180),
            angleDegrees: 15,
            isPressed: false,
            primaryScreenHeight: 900
        )
        #expect(panel.activeConfirmPillScreenFrame == initialPillFrame)

        // hitTest on contentView returns non-nil ONLY inside the ConfirmPill, and nil on cursor / background
        if let contentView = panel.contentView {
            contentView.layoutSubtreeIfNeeded()
            // Cursor hotspot at (200, 180) is far from bottom-right pill -> must pass through (nil)
            let cursorSuperviewPoint = contentView.superview != nil
                ? contentView.convert(CGPoint(x: 48, y: 48), to: contentView.superview)
                : CGPoint(x: 48, y: 48)
            #expect(contentView.hitTest(cursorSuperviewPoint) == nil)

            // Center of pill inside canvas must hit-test into the pill hierarchy
            if let pillSubview = contentView.subviews.first {
                let pillCenterLocal = CGPoint(x: pillSubview.frame.midX, y: pillSubview.frame.midY)
                let pillCenterInSuper = contentView.superview != nil
                    ? contentView.convert(pillCenterLocal, to: contentView.superview)
                    : pillCenterLocal
                #expect(contentView.hitTest(pillCenterInSuper) != nil)
            }
        }

        // Also verify literal CGPoint(x: 1000, y: 1000) past bottom of 900pt screen clamps inside screenBounds
        var thirdDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_third",
            cgPoint: CGPoint(x: 1000, y: 1000),
            title: "Off-Bottom Point",
            timeoutMs: 10_000,
            primaryScreenHeight: 900
        ) { approved in
            thirdDecisions.append(approved)
        }
        #expect(secondDecisions == [false])
        if let clampedOffBottom = panel.activeConfirmPillScreenFrame {
            #expect(screenBounds.contains(clampedOffBottom))
        } else {
            Issue.record("Expected activeConfirmPillScreenFrame for cfm_third")
        }

        // Closing panel resolves active confirmation with false instead of leaking
        // First also verify unmodified Tab/Esc shortcut filtering (modified Cmd+Tab ignored, unmodified Tab approves)
        #expect(panel.handleConfirmationShortcut(keyCode: 48, modifierFlags: [.command]) == false)
        #expect(thirdDecisions.isEmpty)

        var fourthDecisions: [Bool] = []
        panel.presentConfirmation(
            confirmId: "cfm_fourth",
            cgPoint: CGPoint(x: 600, y: 400),
            title: "Close Test",
            timeoutMs: 10_000,
            primaryScreenHeight: 900
        ) { approved in
            fourthDecisions.append(approved)
        }
        #expect(thirdDecisions == [false])

        panel.close()
        #expect(fourthDecisions == [false])
        #expect(panel.activeConfirmPillScreenFrame == nil)
    }

    @MainActor
    @Test("DesktopAnnotationOverlay supports dismiss pills, hitTest click-through isolation, multi-line platter growth, cross-display clear, and directed arrow heads")
    func desktopAnnotationOverlayRegressionDismissWrappingAndArrowDirection() {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }

        overlay.attachToDisplay(sampleDisplay, primaryScreenHeight: 900)
        #expect(overlay.dismissHitRectsInOverlay.isEmpty)

        // Multi-line platter grows taller than a tiny 80pt requested rect to fit wrapped body text
        let longBody = Array(
            repeating: "Click [[sf:square.and.arrow.up]] Export to render the final multi-track audio bundle cleanly.",
            count: 5
        ).joined(separator: " ")

        overlay.apply(
            .platter(
                id: "platter_multiline",
                rect: NormalizedRect(x1: 100, y1: 100, x2: 260, y2: 180),
                title: "Export Guide",
                body: longBody,
                tintHex: "#0A84FF33",
                cornerRadius: 18
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 1)
        #expect(!overlay.dismissHitRectsInOverlay.isEmpty)

        if let platterView = overlay.contentView?.subviews.compactMap({ $0 as? ProgressiveGlassView }).first(where: { $0.frame.width >= 180 }) {
            #expect(platterView.frame.height > 110)
        } else {
            Issue.record("Expected ProgressiveGlassView platter subview")
        }

        // hitTest hits ONLY dismiss button rects, returning nil on empty canvas and platter interior
        if let contentView = overlay.contentView, let firstDismissRect = overlay.dismissHitRectsInOverlay.first {
            contentView.layoutSubtreeIfNeeded()
            let dismissCenterLocal = CGPoint(x: firstDismissRect.midX, y: firstDismissRect.midY)
            overlay.updatePointerHover(atOverlayPoint: dismissCenterLocal)
            #expect(overlay.ignoresMouseEvents == false)

            let dismissInSuper = contentView.superview != nil
                ? contentView.convert(dismissCenterLocal, to: contentView.superview)
                : dismissCenterLocal
            #expect(contentView.hitTest(dismissInSuper) != nil)

            let outsideLocal = CGPoint(x: 700, y: 700)
            overlay.updatePointerHover(atOverlayPoint: outsideLocal)
            #expect(overlay.ignoresMouseEvents == true)

            let outsideInSuper = contentView.superview != nil
                ? contentView.convert(outsideLocal, to: contentView.superview)
                : outsideLocal
            #expect(contentView.hitTest(outsideInSuper) == nil)
        }

        // Dismissing the platter removes it and leaves 0 annotations & 0 dismiss hit rects
        overlay.dismissAnnotation(id: "platter_multiline")
        #expect(overlay.activeAnnotationCount == 0)
        #expect(overlay.dismissHitRectsInOverlay.isEmpty)
        #expect(overlay.ignoresMouseEvents == true)

        // Directed arrow with x2 < x1, y2 < y1 places its arrowhead wings at (x2, y2), NOT (x1, y1)
        overlay.apply(
            .shape(
                id: "arrow_up_left",
                shape: .arrow,
                rect: NormalizedRect(x1: 800, y1: 800, x2: 200, y2: 200),
                points: nil,
                colorHex: "#FF9500",
                fillHex: nil,
                lineWidth: 2.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationIDs == ["arrow_up_left"])

        // Offset perpendicular to shaft near tail (800, 800) misses because wings are NOT at tail
        overlay.apply(
            .ink(
                id: nil,
                tool: .eraser,
                points: [NormalizedPoint(x: 790, y: 804), NormalizedPoint(x: 792, y: 806)],
                colorHex: nil,
                lineWidth: 3.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationIDs == ["arrow_up_left"])

        // Sweeping across the arrowhead wing offset near (200, 200) erases the arrow
        overlay.apply(
            .ink(
                id: nil,
                tool: .eraser,
                points: [NormalizedPoint(x: 196, y: 212), NormalizedPoint(x: 212, y: 196)],
                colorHex: nil,
                lineWidth: 4.0
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationIDs.isEmpty)

        // Cross-display attachToDisplay clears existing annotations from the previous display
        overlay.apply(
            .label(
                id: "lbl_switch",
                point: NormalizedPoint(x: 500, y: 500),
                text: "Multi-line wrapped label text for display switch check",
                style: "body",
                colorHex: "#FFFFFF",
                emphasized: false
            ),
            in: sampleDisplay
        )
        #expect(overlay.activeAnnotationCount == 1)

        overlay.attachToDisplay(secondaryDisplay, primaryScreenHeight: 900)
        #expect(overlay.activeAnnotationCount == 0)
    }
}
