import AppKit
import SkyPilotProtocol
@testable import SkyPilotOverlay
import Testing

@Suite("Canvas windows and advanced annotations", .serialized)
@MainActor
struct CanvasAndAdvancedAnnotationsTests {
    private let display = DisplayGeometry(id: 1, originX: 16000, widthPoints: 500, heightPoints: 500, scaleFactor: 1)
    private let other = DisplayGeometry(id: 2, originX: 16600, widthPoints: 500, heightPoints: 500, scaleFactor: 1)
    private let center = NormalizedPoint(x: 500, y: 500)
    private let corners = [NormalizedPoint(x: 200, y: 200), NormalizedPoint(x: 800, y: 800)]
    private let lasso = [
        NormalizedPoint(x: 100, y: 100), NormalizedPoint(x: 900, y: 100),
        NormalizedPoint(x: 100, y: 900), NormalizedPoint(x: 100, y: 100)
    ]

    @Test("New drawing fields survive decoding and encoding without fake geometry")
    func actionWire() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        for json in [
            #"{"kind":"shape","shape":"arc","center":{"x":200,"y":200},"radius":100,"startAngleDeg":12.5,"endAngleDeg":180}"#,
            #"{"kind":"shape","shape":"rect","points":[{"x":20,"y":10},{"x":50,"y":90}],"canvasId":"sketch"}"#,
            ##"{"kind":"shape","shape":"fill","points":[{"x":20,"y":10},{"x":50,"y":90}],"fillHex":"#773311"}"##,
            #"{"kind":"shape","shape":"spotlight","windowTarget":"frontmost","dimOpacity":0.65}"#,
            #"{"kind":"ink","op":"begin","tool":"pen2","points":[]}"#,
            #"{"kind":"ink","tool":"selection","points":[],"selectionEdit":"copy"}"#,
            #"{"kind":"ink","tool":"selection","points":[],"selectionEdit":"cut"}"#,
            #"{"kind":"ink","tool":"selection","points":[],"selectionEdit":"paste","pasteAt":{"x":33,"y":44}}"#,
            #"{"kind":"ink","tool":"text1","points":[{"x":80,"y":80}],"text":"Hi"}"#,
            #"{"kind":"ink","tool":"bg","op":"off","points":[]}"#,
            #"{"kind":"ink","tool":"pen7","points":[{"x":80,"y":80}],"speed":10000}"#,
            ##"{"kind":"label","style":"largeTitle","point":{"x":40,"y":20},"text":"OK","backgroundHex":"#000000","canvasId":"sketch"}"##,
            #"{"kind":"canvas","canvasId":"sketch","action":"focus"}"#,
            #"{"kind":"canvas_list"}"#
        ] {
            let input = Data(json.utf8)
            let action = try decoder.decode(DesktopAction.self, from: input)
            let encoded = try encoder.encode(action)
            #expect(try JSONSerialization.jsonObject(with: encoded) as? NSDictionary == JSONSerialization.jsonObject(with: input) as? NSDictionary)
        }
        let dispatch = #"{"commandId":"c","basisFrameId":1,"basisCaptureNtpMs":0,"displayGeneration":1,"op":"begin","action":{"kind":"ink","tool":"pen","points":[]}}"#
        let streamed = try decoder.decode(CommandDispatchPayload.self, from: Data(dispatch.utf8))
        #expect(streamed.op == .begin)
        #expect(throws: DecodingError.self) {
            try decoder.decode(CommandDispatchPayload.self, from: Data(dispatch.replacingOccurrences(of: "begin", with: "ready").utf8))
        }
        for json in [
            #"{"kind":"shape","shape":"arc","center":{"x":200,"y":200},"radius":100,"startAngleDeg":1}"#,
            #"{"kind":"shape","shape":"rect","points":[{"x":20,"y":10},{"x":20,"y":90}]}"#,
            #"{"kind":"shape","shape":"spotlight"}"#,
            #"{"kind":"shape","shape":"spotlight","windowTarget":"frontmost","dimOpacity":2}"#,
            #"{"kind":"ink","tool":"selection","points":[]}"#,
            #"{"kind":"ink","tool":"selection","selectionEdit":"copy","points":[],"speed":1}"#,
            #"{"kind":"ink","tool":"selection","selectionEdit":"cut","points":[],"lineWidth":2}"#,
            #"{"kind":"ink","tool":"selection","selectionEdit":"copy","points":[],"pasteAt":{"x":3,"y":4}}"#,
            #"{"kind":"ink","tool":"pen","points":[{"x":80,"y":80}],"speed":0}"#,
            #"{"kind":"ink","tool":"pen","points":[{"x":80,"y":80}],"speed":10001}"#,
            #"{"kind":"ink","tool":"text1","points":[{"x":80,"y":80},{"x":80,"y":80}],"text":"Hi"}"#,
            #"{"kind":"canvas","canvasId":"","action":"close"}"#
        ] {
            #expect(throws: DecodingError.self) { try decoder.decode(DesktopAction.self, from: Data(json.utf8)) }
        }
    }

    @Test("11 case-insensitive font styles have distinct size and weight combinations")
    func fontStyles() {
        let styles: [String: CGFloat] = [
            "largeTitle": 26, "title1": 22, "title2": 17, "title3": 15, "headline": 13,
            "body": 13, "callout": 12, "subheadline": 11, "footnote": 10.5, "caption1": 10, "caption2": 9.5
        ]
        for (name, size) in styles {
            let font = DesktopAnnotationOverlay.resolveTypographyFont(style: name.uppercased(), emphasized: false)
            #expect(font.pointSize == size)
            if name == "headline" { #expect(font == NSFont.systemFont(ofSize: 13, weight: .semibold)) }
        }
    }

    @Test("32 real windows have separate snapshots, global drawing IDs and dynamic capture exclusions")
    func canvasWindows() async throws {
        let desktop = DesktopAnnotationOverlay()
        let windows = DesktopCanvasWindows(desktop: desktop)
        defer { windows.closeAll(); desktop.close() }
        try windows.apply(.ink(id: "d", points: corners), in: display)
        desktop.attachToDisplay(other)
        #expect(throws: DrawingError.self) { try windows.apply(.ink(id: "d", points: corners), in: other) }
        for index in 0..<32 {
            try windows.apply(.canvas(action: .open, canvasId: "b\(index)"), in: other)
            await Task.yield()
        }
        #expect(windows.excludedWindowIDs.count == 32)
        #expect(windows.canvases.values.allSatisfy { $0.frame.minX >= other.originX })
        #expect(throws: DrawingError("too_many_canvases")) {
            try windows.apply(.canvas(action: .open, canvasId: "overflow"), in: other)
        }
        try windows.apply(.canvas(action: .focus, canvasId: "b0"), in: other)
        let board = try #require(windows.canvases["b0"])
        #expect(board.isVisible && board.ignoresMouseEvents)
        #expect(throws: DrawingError("d exists on both the desktop and a canvas. Use unique drawing IDs.")) {
            try windows.apply(.label(id: "d", point: center, text: "No", canvasId: "b0"), in: other)
        }
        try windows.apply(.ink(id: "ink", points: corners, canvasId: "b0"), in: other)
        #expect(throws: DrawingError.self) { try windows.apply(.ink(id: "ink", points: corners), in: other) }
        #expect(throws: DrawingError.self) { try windows.apply(.ink(id: "ink", points: corners, canvasId: "b1"), in: other) }
        #expect(board.activeAnnotationIDs == ["ink"])
        try windows.apply(.canvas(action: .open, canvasId: "b0", title: "Moved",
                                  rect: NormalizedRect(x1: 50, y1: 50, x2: 900, y2: 900)), in: display)
        #expect(board.activeAnnotationIDs == ["ink"])
        #expect(desktop.activeAnnotationIDs.isEmpty)
        try windows.apply(.canvas(action: .clear, canvasId: "b0"), in: other)
        #expect(board.activeAnnotationIDs.isEmpty)
        try windows.apply(.canvas(action: .close, canvasId: "b0"), in: other)
        #expect(!board.isVisible && windows.excludedWindowIDs.count == 31)
        try windows.apply(.canvas(action: .open, canvasId: "new"), in: other)
        let list = try #require(try windows.apply(.canvasList, in: other))
        #expect(list.contains("new") && !list.contains("b0"))
        windows.canvases["new"]?.close()
        #expect(windows.canvases["new"] == nil)
        windows.closeAll()
        #expect(windows.excludedWindowIDs.isEmpty)
    }

    @Test("Only strokes inside the closed lasso are copied, cut and translated on the original surface")
    func selection() throws {
        let desktop = DesktopAnnotationOverlay()
        let windows = DesktopCanvasWindows(desktop: desktop)
        defer { windows.closeAll(); desktop.close() }
        let stroke = [corners[0], NormalizedPoint(x: 300, y: 250)]
        try windows.apply(.ink(id: "inside", tool: .pen3, points: stroke, colorHex: "#338800"), in: display)
        try windows.apply(.ink(id: "outside", points: [corners[1]]), in: display)
        let copy = DesktopAction.ink(tool: .selection, points: [], selectionEdit: .copy)
        let cut = DesktopAction.ink(tool: .selection, points: [], selectionEdit: .cut)
        let paste = DesktopAction.ink(tool: .selection, points: [], selectionEdit: .paste, pasteAt: center)
        #expect(throws: DrawingError.self) { try windows.apply(copy, in: display) }
        #expect(throws: DrawingError.self) {
            try windows.apply(.ink(tool: .selection, points: Array(lasso.dropLast())), in: display)
        }
        try windows.apply(.ink(tool: .selection, points: corners, op: .begin), in: display)
        #expect(throws: DrawingError.self) { try windows.apply(cut, in: display) }
        try windows.apply(.ink(tool: .selection, points: lasso), in: display)
        try windows.apply(copy, in: display)
        let outline = try #require(desktop.contentView?.layer?.sublayers?.compactMap { $0 as? CAShapeLayer }.last)
        let ants = try #require(outline.sublayers?.first as? CAShapeLayer)
        #expect(ants.lineDashPattern == [5, 5] && ants.animation(forKey: "march") != nil)
        #expect(throws: DrawingError.self) {
            try windows.apply(.ink(id: "inside", tool: .selection, points: [], selectionEdit: .paste), in: display)
        }
        #expect(desktop.activeAnnotationIDs == ["inside", "outside"])
        try windows.apply(cut, in: display)
        #expect(outline.superlayer == nil)
        #expect(desktop.activeAnnotationIDs == ["outside"])
        #expect(throws: DrawingError.self) { try windows.apply(paste, in: other) }
        try windows.apply(.canvas(action: .open, canvasId: "a"), in: display)
        #expect(throws: DrawingError.self) {
            try windows.apply(.ink(tool: .selection, points: [], selectionEdit: .paste, canvasId: "a"), in: display)
        }
        try windows.apply(paste, in: display)
        let pastedID = try #require(desktop.activeAnnotationIDs.last)
        #expect(desktop.activeAnnotationIDs.count == 2)
        #expect(desktop.snapshotsByDisplayID[display.id]?.actionsByID[pastedID] == .ink(
            id: pastedID, tool: .pen3, points: [center, NormalizedPoint(x: 600, y: 550)], colorHex: "#338800"
        ))
        try windows.apply(.ink(tool: .selection, points: [], selectionEdit: .paste), in: display)
        #expect(desktop.activeAnnotationIDs.count == 3)
    }

    @Test("A concave lasso excludes ink crossing the notch even with both endpoints inside")
    func concaveLasso() throws {
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        let outline = [(100, 100), (300, 100), (300, 700), (700, 700), (700, 100),
                       (900, 100), (900, 900), (100, 900), (100, 100)].map(NormalizedPoint.init)
        panel.apply(.ink(id: "crosses", points: [corners[0], .init(x: 800, y: 200)]), in: display)
        panel.apply(.ink(id: "inside", points: [corners[0], .init(x: 200, y: 800)]), in: display)
        panel.apply(.ink(tool: .selection, points: outline), in: display)
        #expect(panel.apply(.ink(tool: .selection, points: [], selectionEdit: .cut), in: display) == nil)
        #expect(panel.activeAnnotationIDs == ["crosses"])
    }

    @Test("Streamed selection can finish with only the closing point or the whole path")
    func streamedLasso() throws {
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        panel.apply(.ink(id: "inside", points: [corners[0]]), in: display)
        for ready in [[lasso[0]], lasso] {
            panel.apply(.ink(tool: .selection, points: [lasso[0]]), in: display, op: .begin)
            panel.apply(.ink(tool: .selection, points: [lasso[1], lasso[2]]), in: display, op: .delta)
            #expect(panel.apply(.ink(tool: .selection, points: ready), in: display, op: .ready) == nil)
            #expect(panel.apply(.ink(tool: .selection, points: [], selectionEdit: .copy), in: display) == nil)
        }
    }

    @Test("Canvas lasso and clipboard survive display changes without touching either neighbor")
    func canvasSelection() throws {
        let desktop = DesktopAnnotationOverlay()
        let windows = DesktopCanvasWindows(desktop: desktop)
        defer { windows.closeAll(); desktop.close() }
        try windows.apply(.ink(id: "neighbor", points: [corners[0]]), in: display)
        for id in ["x", "y"] {
            try windows.apply(.canvas(action: .open, canvasId: id), in: display)
            try windows.apply(.ink(id: "mark-\(id)", points: [corners[0]], canvasId: id), in: display)
        }
        let x = try #require(windows.canvases["x"])
        try windows.apply(.ink(id: "preview", points: [corners[1]], canvasId: "x"), in: display, op: .begin)
        windows.cancelDrawing(.ink(id: "preview", points: [corners[1]], canvasId: "x"))
        try windows.apply(.ink(tool: .selection, points: lasso, canvasId: "x"), in: other)
        try windows.apply(.ink(tool: .selection, points: [], selectionEdit: .cut, canvasId: "x"), in: other)
        #expect(x.activeAnnotationIDs.isEmpty)
        #expect(throws: DrawingError.self) {
            try windows.apply(.ink(tool: .selection, points: [], selectionEdit: .paste, canvasId: "y"), in: display)
        }
        try windows.apply(.ink(tool: .selection, points: [], selectionEdit: .paste, canvasId: "x"), in: display)
        #expect(x.activeAnnotationCount == 1)
        #expect(windows.canvases["y"]?.activeAnnotationIDs == ["mark-y"])
        #expect(desktop.activeAnnotationIDs == ["neighbor"])
    }

    @Test("Ink labels wait for the previous stroke and keep graphemes and symbols in order")
    func orderedInkLabels() async throws {
        // AppKit pauses the display link for an entirely off-screen panel. Only a blank 10 pt edge is visible.
        let display = DisplayGeometry(id: 1, originX: -490, originY: 50, widthPoints: 500, heightPoints: 500, scaleFactor: 1)
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        panel.reduceMotion = { false }
        panel.attachToDisplay(display)
        panel.orderFrontRegardless()
        panel.apply(.ink(tool: .bg, points: [], op: .off), in: display)
        panel.apply(.ink(id: "line", points: corners, speed: 2), in: display)
        panel.apply(.ink(id: "first", tool: .text1, points: [center], text: "👨‍👩‍👧‍👦您好[[sf:star]]"), in: display)
        panel.apply(.label(id: "second", point: corners[0], text: "下一步"), in: display)
        let view = try #require(panel.contentView)
        let labels = view.subviews.filter { $0.subviews.first is NSTextField }
        let fields = labels.compactMap { $0.subviews.first as? NSTextField }
        try #require(fields.count == 2)
        #expect(labels.allSatisfy { $0.isHidden })
        var partial = false
        let deadline = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < deadline {
            let first = fields[0].attributedStringValue.string
            if !labels[0].isHidden {
                #expect("👨‍👩‍👧‍👦您好\u{FFFC}".hasPrefix(first))
                if first != "👨‍👩‍👧‍👦您好\u{FFFC}" { partial = true }
            }
            if !labels[1].isHidden {
                #expect(first == "👨‍👩‍👧‍👦您好\u{FFFC}")
                if fields[1].stringValue == "下一步" { break }
            }
            try await Task.sleep(for: .milliseconds(12))
        }
        #expect(partial)
        #expect(fields[1].stringValue == "下一步" && !labels[1].isHidden)
        #expect(panel.activeAnnotationIDs == ["line", "first", "second"])
    }

    @Test("Reduce motion and snapshot restore present complete ink text without a queue")
    func staticInkLabel() throws {
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        panel.reduceMotion = { true }
        panel.apply(.ink(tool: .bg, points: [], op: .off), in: display)
        panel.apply(.ink(id: "line", points: corners, speed: 1), in: display)
        panel.apply(.ink(id: "first", tool: .text1, points: [center], text: "已选中"), in: display)
        let view = try #require(panel.contentView)
        func check() throws {
            let label = try #require(view.subviews.first { $0.subviews.first is NSTextField })
            #expect(!label.isHidden)
            #expect((label.subviews.first as? NSTextField)?.stringValue == "已选中")
        }
        try check()
        panel.reduceMotion = { false }
        panel.attachToDisplay(other)
        panel.attachToDisplay(display)
        try check()
    }

    @Test("bg marker gestures, text1 size, label backgrounds and SF Symbols survive redraw")
    func markerAndType() throws {
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        #expect(panel.apply(.ink(tool: .bg, points: [], op: .down), in: display) != nil)
        panel.apply(.ink(tool: .bg, points: [corners[0]], op: .move), in: display)
        panel.apply(.ink(id: "stripe", tool: .bg, points: [], colorHex: "#0088FF", lineWidth: 8, op: .down), in: display)
        panel.apply(.ink(tool: .bg, points: [corners[1]], op: .move, speed: 20), in: display)
        panel.apply(.ink(tool: .bg, points: [], op: .lift), in: display)
        let stripe = DesktopAction.ink(id: "stripe", tool: .bg, points: corners, colorHex: "#0088FF", lineWidth: 8, speed: 20)
        #expect(panel.snapshotsByDisplayID[display.id]?.actionsByID["stripe"] == stripe)
        let view = try #require(panel.contentView)
        panel.apply(.ink(tool: .bg, points: [], colorHex: "#112233", op: .on), in: display)
        panel.apply(.ink(id: "title", tool: .text1, points: [center], lineWidth: 21, text: "Test [[sf:star]]"), in: display)
        panel.apply(.ink(tool: .bg, points: [], op: .off), in: display)
        panel.apply(.label(id: "caption", point: corners[1], text: "Caption"), in: display)
        panel.attachToDisplay(other)
        panel.attachToDisplay(display)
        let labels = view.subviews.filter { $0.subviews.first is NSTextField }
        let title = try #require(labels.first)
        let field = try #require(title.subviews.first as? NSTextField)
        let font = field.attributedStringValue.attribute(.font, at: 0, effectiveRange: nil) as? NSFont
        #expect(font?.pointSize == 21)
        #expect(field.attributedStringValue.string.contains("\u{FFFC}"))
        #expect(title.layer?.backgroundColor?.alpha == 1)
        #expect(labels.last?.layer?.backgroundColor?.alpha == 0)
    }

    @Test("The local clipboard keeps text1's original background after bg changes")
    func pastedTextBackground() throws {
        let panel = DesktopAnnotationOverlay()
        defer { panel.close() }
        panel.apply(.ink(tool: .bg, points: [], colorHex: "#112233", op: .on), in: display)
        panel.apply(.ink(id: "source", tool: .text1, points: [corners[0]], text: "Label"), in: display)
        panel.apply(.ink(tool: .bg, points: [], op: .off), in: display)
        panel.apply(.ink(tool: .selection, points: lasso), in: display)
        #expect(panel.apply(.ink(tool: .selection, points: [], selectionEdit: .cut), in: display) == nil)
        #expect(panel.apply(.ink(tool: .selection, points: [], selectionEdit: .paste, pasteAt: center), in: display) == nil)
        panel.attachToDisplay(other)
        panel.attachToDisplay(display)
        let label = try #require(panel.contentView?.subviews.first { $0.subviews.first is NSTextField })
        #expect(label.layer?.backgroundColor == OverlayCoordinateSpace.parseHexColor("#112233", defaultColor: .clear).cgColor)
    }

    @Test("Visual spotlight cuts out the frontmost rectangle, fill draws an opaque block, and arc uses its radius")
    func renderShapes() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        overlay.frontmostWindowBounds = { CGRect(x: 16100, y: 100, width: 300, height: 300) }
        overlay.apply(.shape(shape: .spotlight, windowTarget: .frontmost, dimOpacity: 0.5), in: display)
        let view = try #require(overlay.contentView)
        let context = try #require(CGContext(data: nil, width: 500, height: 500, bitsPerComponent: 8, bytesPerRow: 2000,
                                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        func alpha(_ x: Int, _ y: Int) -> UInt8 {
            context.data!.assumingMemoryBound(to: UInt8.self)[(y * 500 + x) * 4 + 3]
        }
        view.draw(view.bounds)
        #expect(alpha(250, 250) == 0)
        #expect((126...129).contains(alpha(50, 50)))
        overlay.apply(.clearAnnotations(), in: display)
        overlay.apply(.shape(shape: .fill, points: corners, fillHex: "#FF0000"), in: display)
        overlay.apply(.shape(shape: .arc, colorHex: "#FFFFFF", lineWidth: 8, center: center,
                             radius: 450, startAngleDeg: 0, endAngleDeg: 180), in: display)
        overlay.attachToDisplay(other)
        overlay.attachToDisplay(display)
        context.clear(view.bounds)
        view.draw(view.bounds)
        #expect(alpha(250, 250) == 255)
        #expect(alpha(475, 250) > 200)
        #expect(alpha(10, 10) == 0)
        for end in [-60.0, -300.0] {
            overlay.apply(.clearAnnotations(), in: display)
            overlay.apply(.shape(shape: .arc, colorHex: "#FFFFFF", lineWidth: 8, center: center,
                                 radius: 450, startAngleDeg: 300, endAngleDeg: end), in: display)
            overlay.attachToDisplay(other)
            overlay.attachToDisplay(display)
            context.clear(view.bounds)
            view.draw(view.bounds)
            #expect(alpha(475, 250) > 200)
            #expect((alpha(25, 250) > 200) == (end == -60))
        }
    }
}
