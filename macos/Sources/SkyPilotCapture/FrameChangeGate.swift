import CoreImage
import CoreVideo
import SkyPilotProtocol

struct FrameChangeGate {
    static let heartbeat: Duration = .milliseconds(1500)

    struct Candidate {
        let luma: [UInt8]
        let capturedAt: ContinuousClock.Instant
        let comparedAt: ContinuousClock.Instant?
        let blocks: CGRect?
    }

    private var previous: [UInt8]?
    private(set) var publishedAt: ContinuousClock.Instant?
    private var largeChanges = 0

    mutating func recordInput() {
        // Keep the pixels for the first post-action delta, but never suppress that frame.
        publishedAt = nil
        largeChanges = 0
    }

    func heartbeatDue(at now: ContinuousClock.Instant) -> Bool {
        guard let publishedAt else { return true }
        return now - publishedAt >= Self.heartbeat
    }

    mutating func evaluate(
        _ luma: [UInt8], at now: ContinuousClock.Instant, force: Bool = false
    ) -> Candidate? {
        let blocks = previous.flatMap { Self.changes(from: $0, to: luma) }
        if blocks == nil && !force && !heartbeatDue(at: now) {
            if let publishedAt, now > publishedAt { largeChanges = 0 }
            return nil
        }
        return Candidate(luma: luma, capturedAt: now, comparedAt: publishedAt, blocks: blocks)
    }

    mutating func publish(_ candidate: Candidate) -> (changedRect: NormalizedRect?, busyAnimation: Bool?) {
        // A one-shot capture can publish while a stream frame is being encoded.
        let blocks = previous.flatMap {
            candidate.comparedAt == publishedAt ? candidate.blocks : Self.changes(from: $0, to: candidate.luma)
        }
        // Measure area before rounding the normalized half-pixel boundaries.
        if publishedAt != nil, let blocks, blocks.width * blocks.height > 0.35 * 160 {
            largeChanges += 1
        } else {
            largeChanges = 0
        }
        previous = candidate.luma
        publishedAt = candidate.capturedAt
        let rect = blocks.map {
            NormalizedRect(x1: Int($0.minX * 1000 / 16), y1: Int($0.minY * 100),
                           x2: Int(ceil($0.maxX * 1000 / 16)), y2: Int($0.maxY * 100))
        }
        return (rect, largeChanges >= 5 ? true : nil)
    }

    private static func changes(from previous: [UInt8], to current: [UInt8]) -> CGRect? {
        var total = 0
        var strong = CGRect.null, diffuse = CGRect.null
        for row in 0..<10 {
            for col in 0..<16 {
                var sum = 0
                for y in (row * 16)..<(row * 16 + 16) {
                    let start = y * 256 + col * 16
                    for i in start..<(start + 16) {
                        sum += abs(Int(current[i]) - Int(previous[i]))
                    }
                }
                total += sum
                if sum * 2 >= 3 * 256 {
                    let block = CGRect(x: col, y: row, width: 1, height: 1)
                    diffuse = diffuse.union(block)
                    if sum >= 6 * 256 { strong = strong.union(block) }
                }
            }
        }
        if !strong.isNull { return strong }
        return total * 2 >= 3 * current.count ? diffuse : nil
    }

    static func luma(of image: CIImage, context: CIContext) -> [UInt8] {
        if let buffer = image.pixelBuffer, CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess {
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            return sample(CVPixelBufferGetBaseAddress(buffer)!, width: CVPixelBufferGetWidth(buffer),
                          height: CVPixelBufferGetHeight(buffer), stride: CVPixelBufferGetBytesPerRow(buffer))
        }

        // Use the same point samples for snapshots, multi-display images and privacy masks.
        let bounds = CGRect(x: 0, y: 0, width: 256, height: 160)
        // At exact pixel boundaries sample right/down like integer BGRA indexing. The
        // bias is smaller than the nearest non-tie (1/512 of a source pixel).
        let transform = CGAffineTransform(scaleX: 256 / image.extent.width, y: 160 / image.extent.height)
            .translatedBy(x: -1.0 / 1024, y: 1.0 / 1024)
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
        var bytes = [UInt8](repeating: 0, count: 256 * 160 * 4)
        return bytes.withUnsafeMutableBytes { pixels in
            if let cg = image.cgImage,
               let ctx = CGContext(data: pixels.baseAddress, width: 256, height: 160,
                                   bitsPerComponent: 8, bytesPerRow: 256 * 4, space: colorSpace,
                                   bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) {
                ctx.interpolationQuality = .none
                ctx.draw(cg, in: image.extent.applying(transform))
            } else {
                let scaled = image.samplingNearest().transformed(by: transform, highQualityDownsample: false)
                context.render(scaled, toBitmap: pixels.baseAddress!, rowBytes: 256 * 4,
                               bounds: bounds, format: .BGRA8, colorSpace: colorSpace)
            }
            return sample(pixels.baseAddress!, width: 256, height: 160, stride: 256 * 4)
        }
    }

    private static func sample(_ source: UnsafeRawPointer, width: Int, height: Int, stride: Int) -> [UInt8] {
        var result = [UInt8](repeating: 0, count: 256 * 160)
        for y in 0..<160 {
            let row = source.advanced(by: ((2 * y + 1) * height / 320) * stride).assumingMemoryBound(to: UInt8.self)
            for x in 0..<256 {
                let i = ((2 * x + 1) * width / 512) * 4
                let sum = 29 * Int(row[i]) + 150 * Int(row[i + 1]) + 77 * Int(row[i + 2])
                result[y * 256 + x] = UInt8((sum + 128) >> 8)
            }
        }
        return result
    }
}
