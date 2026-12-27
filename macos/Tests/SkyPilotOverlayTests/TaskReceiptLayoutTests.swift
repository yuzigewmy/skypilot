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
