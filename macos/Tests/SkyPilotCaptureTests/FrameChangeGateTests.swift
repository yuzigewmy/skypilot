import CoreImage
import CoreVideo
import Foundation
import Testing
@testable import SkyPilotCapture
import SkyPilotProtocol

@Suite("Pre-JPEG frame change gate")
struct FrameChangeGateTests {
    private let start = ContinuousClock.now
    private let dark = [UInt8](repeating: 0, count: 256 * 160)

    private func required(_ frame: FrameChangeGate.Candidate?) throws -> FrameChangeGate.Candidate {
        try #require(frame)
    }

    @Test("Three frames per second for ten static seconds only encodes the first frame and heartbeats")
    func idle() throws {
        var gate = FrameChangeGate()
        var encoded: [Int] = []
        for i in 0..<30 {
            let now = start + .seconds(Double(i) / 3)
            if let candidate = gate.evaluate(dark, at: now) {
                encoded.append(i)
                let metadata = gate.publish(candidate)
                #expect(metadata.changedRect == nil)
                #expect(metadata.busyAnimation == nil)
            }
        }
        #expect(encoded == [0, 5, 10, 15, 20, 25])
        #expect(!gate.heartbeatDue(at: start + .seconds(25.0 / 3) + .milliseconds(1499)))
        #expect(gate.heartbeatDue(at: start + .seconds(25.0 / 3) + .milliseconds(1500)))
    }

    @Test("Dropped and unencoded candidates never replace the baseline, input bypasses once and retains visual deltas")
    func publicationAndBypass() throws {
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(dark, at: start)))
        let subtle = [UInt8](repeating: 1, count: dark.count)
        #expect(gate.evaluate(subtle, at: start + .milliseconds(50)) == nil)
        let brighter = [UInt8](repeating: 2, count: dark.count)
        #expect(gate.evaluate(brighter, at: start + .milliseconds(100)) != nil)
        gate.recordInput()
        let changed = try required(gate.evaluate(brighter, at: start + .milliseconds(101)))
        #expect(gate.publish(changed).changedRect == NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: 1000))
        #expect(gate.evaluate(brighter, at: start + .milliseconds(102)) == nil)
        gate.recordInput()
        let first = try required(gate.evaluate(brighter, at: start + .milliseconds(103)))
        _ = gate.publish(first)
        #expect(gate.evaluate(brighter, at: start + .milliseconds(104)) == nil)
        #expect(gate.evaluate(brighter, at: start + .milliseconds(105), force: true) != nil)
    }

    @Test("Block mean 6 and global mean 1.5 are inclusive, with a top-left normalized box")
    func thresholds() throws {
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(dark, at: start)))
        var localized = dark
        for y in 16..<32 {
            for x in 32..<64 { localized[y * 256 + x] = 5 }
        }
        #expect(gate.evaluate(localized, at: start + .milliseconds(1)) == nil)
        for i in localized.indices where localized[i] == 5 { localized[i] = 6 }
        let candidate = try required(gate.evaluate(localized, at: start + .milliseconds(2)))
        var diffuse = dark
        for i in 0..<(diffuse.count / 2) { diffuse[i] = 3 }
        #expect(gate.evaluate(diffuse, at: start + .milliseconds(3)) != nil)
        #expect(gate.publish(candidate).changedRect == NormalizedRect(x1: 125, y1: 100, x2: 250, y2: 200))
    }

    @Test("Five consecutive large changes without input set busy, interruptions and static samples break the streak")
    func animation() throws {
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(dark, at: start)))
        let bright = [UInt8](repeating: 200, count: dark.count)
        for i in 1...15 {
            if i == 5 { gate.recordInput() }
            let pixels = i.isMultiple(of: 2) ? dark : bright
            let frame = try required(gate.evaluate(pixels, at: start + .milliseconds(100 * i)))
            let metadata = gate.publish(frame)
            #expect(metadata.busyAnimation == (i == 10 ? true : nil))
            if i == 10 {
                #expect(gate.evaluate(pixels, at: start + .milliseconds(1001)) == nil)
            }
            if i == 14 { gate = FrameChangeGate() }
        }
    }

    @Test("Low contrast changes just meeting the global threshold preserve their actual bounds")
    func diffuseBounds() throws {
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(dark, at: start)))
        var faint = dark
        for i in 0..<(48 * 256) { faint[i] = 5 }
        for i in 1...5 {
            let pixels = i.isMultiple(of: 2) ? dark : faint
            let frame = try required(gate.evaluate(pixels, at: start + .milliseconds(100 * i)))
            let metadata = gate.publish(frame)
            #expect(metadata.changedRect == NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: 300))
            #expect(metadata.busyAnimation == nil)
        }
    }

    @Test("Switching between the stream and a screenshot of the same pattern is not a visual change")
    func samePixels() throws {
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(nil, 1440, 900, kCVPixelFormatType_32BGRA, nil, &buffer)
        try #require(status == kCVReturnSuccess)
        let pixels = try #require(buffer)
        CVPixelBufferLockBaseAddress(pixels, [])
        let bytes = try #require(CVPixelBufferGetBaseAddress(pixels))
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        for row in 0..<900 {
            memset(bytes + stride * row, row.isMultiple(of: 3) ? 255 : 0, stride)
        }
        CVPixelBufferUnlockBaseAddress(pixels, [])
        let context = CIContext(options: [.useSoftwareRenderer: true])
        let image = CIImage(cvPixelBuffer: pixels)
        let cg = try #require(context.createCGImage(image, from: image.extent))
        let stream = FrameChangeGate.luma(of: image, context: context)
        let screenshot = FrameChangeGate.luma(of: CIImage(cgImage: cg), context: context)
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(stream, at: start)))
        #expect(gate.evaluate(screenshot, at: start + .milliseconds(100)) == nil)
    }

    @Test("Core Image composites and native BGRA samples both use top-left coordinates")
    func thumbnailOrientation() throws {
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(nil, 512, 320, kCVPixelFormatType_32BGRA, nil, &buffer)
        try #require(status == kCVReturnSuccess)
        let pixels = try #require(buffer)
        CVPixelBufferLockBaseAddress(pixels, [])
        let bytes = try #require(CVPixelBufferGetBaseAddress(pixels))
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        memset(bytes, 0, stride * 320)
        memset(bytes, 255, stride * 32)
        CVPixelBufferUnlockBaseAddress(pixels, [])
        let context = CIContext(options: [.useSoftwareRenderer: true])
        let image = CIImage(cvPixelBuffer: pixels)
        let luma = FrameChangeGate.luma(of: image, context: context)
        #expect(luma.count == 40_960)
        #expect(luma[0] == 255)
        #expect(luma.last == 0)
        let top = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 288, width: 512, height: 32))
        let composite = top.composited(over: CIImage(color: .black).cropped(to: image.extent))
        let masked = FrameChangeGate.luma(of: composite, context: context)
        #expect(masked[0] == 255)
        #expect(masked.last == 0)
        var gate = FrameChangeGate()
        _ = gate.publish(try required(gate.evaluate(luma, at: start)))
        #expect(gate.evaluate(masked, at: start + .milliseconds(1)) == nil)
    }
}
