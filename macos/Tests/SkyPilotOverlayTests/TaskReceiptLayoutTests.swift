import AppKit
@testable import SkyPilotOverlay
import SkyPilotProtocol
import Testing

struct TaskReceiptLayoutTests {
    private let visible = CGRect(x: 16, y: 27, width: 800, height: 550)
    private let card = CGSize(width: 180, height: 60)

    @Test("Card fits all four corners in points, independent of screen origin and scale")
    func cornersAndScale() throws {
        for (x, y, scale) in [(-1600.0, 0.0, 1.0), (0, -900, 2), (1440, 0, 1)] {
            let display = DisplayGeometry(id: 2, originX: x, originY: y, widthPoints: 850, heightPoints: 600, scaleFactor: scale)
            for px in [visible.minX, visible.maxX - 100] {
                for py in [visible.minY, visible.maxY - 30] {
                    let global = CGRect(x: x + px, y: y + py, width: 100, height: 30)
                    let target = OverlayCoordinateSpace.cgRectToOverlayLocal(global, in: display)
                    let rect = try #require(TaskReceiptLayout.place(target: target, size: card, visible: visible, avoiding: []))
                    #expect(visible.insetBy(dx: 12, dy: 12).contains(rect))
                    #expect(rect.size == card)
                    #expect(rect.minY == target.maxY + 12 || rect.maxY == target.minY - 12)
                }
            }
        }
    }

    @Test("A candidate panel below and teaching cards on either side are avoided in order")
    func candidatesAndTeachingCards() throws {
        let target = CGRect(x: 330, y: 200, width: 200, height: 50)
        var occupied: [CGRect] = []
        for edge in 0..<4 {
            let r = try #require(TaskReceiptLayout.place(target: target, size: card, visible: visible, avoiding: occupied))
            #expect([r.minY - target.maxY, target.minY - r.maxY, r.minX - target.maxX, target.minX - r.maxX][edge] == 12)
            #expect(occupied.allSatisfy { !$0.insetBy(dx: -8, dy: -8).intersects(r) })
            occupied.append(r)
        }
        #expect(TaskReceiptLayout.place(target: target, size: card, visible: visible, avoiding: occupied) == nil)
        #expect(TaskReceiptLayout.place(target: target, size: visible.size, visible: visible, avoiding: []) == nil)
        #expect(TaskReceiptLayout.place(target: target.offsetBy(dx: 1200, dy: 0), size: card, visible: visible, avoiding: []) == nil)
    }

    @Test("A short card preserves the unsubmitted or unsaved result when a second line cannot fit")
    @MainActor
    func compactReceipt() throws {
        let bounds = CGRect(x: 0, y: 0, width: 300, height: 100)
        let target = CGRect(x: 38, y: 14, width: 224, height: 30)
        #expect(TaskReceiptView(receipt: .init(kind: .success, text: "已将 12 项写入新文档，未保存"), anchor: target,
                                bounds: bounds, visible: bounds, avoiding: []) == nil)
        for text in ["已填入\n未提交", "已写入新文档\n未保存"] {
            let view = try #require(TaskReceiptView(receipt: .init(kind: .info, text: text), anchor: target,
                                                    bounds: bounds, visible: bounds, avoiding: []))
            let title = try #require(view.card.contentView.subviews.compactMap { $0 as? NSTextField }.first)
            #expect(title.stringValue == text.replacingOccurrences(of: "\n", with: "，"))
            #expect(title.fittingSize.width <= title.frame.width)
            #expect(view.card.frame.height == 32)
        }
    }

    @Test("Dismissing a remote receipt restores the desktop before another target or a clear")
    @MainActor
    func remoteReceiptLifetime() throws {
        let overlay = DesktopAnnotationOverlay()
        defer { overlay.close() }
        let display = DisplayGeometry(id: 1, originX: 0, originY: 0, widthPoints: 1440, heightPoints: 900, scaleFactor: 2)
        overlay.attachToDisplay(display, primaryScreenHeight: 900)
        let home = overlay.frame
        let receipt = TaskReceipt(kind: .info, text: "已处理 3 项")
        let anchor = CGRect(x: 200, y: 180, width: 160, height: 42)
        func place() {
            overlay.showLauncherReceipt(receipt, near: anchor.offsetBy(dx: -1000, dy: 0),
                                        visibleFrame: CGRect(x: -1000, y: 0, width: 900, height: 600), avoiding: [])
            #expect(overlay.frame.minX == -1000)
            #expect(overlay.taskReceiptAnchor != nil)
        }
        place()
        overlay.showTaskReceipt(receipt, anchor: anchor)
        #expect(overlay.frame == home)
        #expect(overlay.taskReceiptAnchor == anchor)
        place()
        overlay.clearAllAnnotationsAcrossDisplays()
        #expect(overlay.frame == home)
        #expect(overlay.taskReceiptAnchor == nil)
        #expect(overlay.attachedDisplay == display)
        #expect(overlay.snapshotsByDisplayID.isEmpty)
    }

    @Test("Time spent hovering or focused is excluded and departure leaves a reading interval")
    func expiry() {
        var lifetime = TaskReceiptLifetime(remaining: 4)
        #expect(lifetime.resume(at: 1) == 4)
        lifetime.pause(at: 2)
        #expect(lifetime.resume(at: 19) == 3)
        lifetime.pause(at: 21.9)
        #expect(lifetime.resume(at: 27) == 0.6)
    }
}
