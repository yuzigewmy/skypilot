import ApplicationServices
import Carbon
import CoreImage
import CoreText
import SkyPilotProtocol

actor SecureFieldMonitor {
    func snapshot(for displays: [DisplayGeometry], targetPID: pid_t? = nil) async -> SecureFieldRedactor? {
        let (secureInput, pid) = await MainActor.run {
            (IsSecureEventInputEnabled(), targetPID ?? AXWindowInspector.refreshFrontmostAppSnapshotOnMain()?.pid)
        }
        let trusted = AXIsProcessTrusted()
        if targetPID != nil && !trusted { return nil }
        let field = trusted ? pid.flatMap { AXWindowInspector.focusedField(pid: $0, targetPID: targetPID) } : nil
        if secureInput && field?.secureRect == nil { return nil }
        let info = trusted ? CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] : []
        guard let info, let rects = AXWindowInspector.visibleSecureFieldRects(info: info, displays: displays, targetPID: targetPID)
        else { return nil }
        var redactor = SecureFieldRedactor(rects: rects, focusedRect: field?.secureRect, secureInput: secureInput, displays: displays)
        if let pid {
            let window = AXWindowInspector.referenceWindow(pid: pid, windows: info)
            redactor?.focus = FrameFocus(pid: pid, windowID: window?.id, fieldID: field?.editorID)
        }
        return redactor
    }
}

struct SecureFieldRedactor: Sendable {
    var focus: FrameFocus?
    private var rects: [CGRect]

    init?(rects: [CGRect], focusedRect: CGRect?, secureInput: Bool, displays: [DisplayGeometry]) {
        self.rects = rects
        // A cached field on another window must never authorize an unknown secure input.
        if let focusedRect, !focusedRect.isEmpty, displays.contains(where: {
            CGRect(x: $0.originX, y: $0.originY, width: $0.widthPoints, height: $0.heightPoints)
                .intersects(focusedRect)
        }) {
            if !rects.contains(focusedRect) { self.rects.append(focusedRect) }
        } else if secureInput {
            return nil
        }
    }

    func redact(_ image: CGImage, on display: DisplayGeometry, context: CIContext) -> CGImage? {
        let source = CIImage(cgImage: image)
        guard let masked = redact(source, on: display) else { return nil }
        return masked === source ? image : context.createCGImage(masked, from: masked.extent)
    }

    func redact(
        _ thumbnails: [UInt32: DisplayThumbnailSnapshot],
        in layout: MultiDisplayLayout,
        context: CIContext
    ) -> [UInt32: DisplayThumbnailSnapshot] {
        guard !rects.isEmpty else { return thumbnails }
        var result = thumbnails
        for display in layout.orderedDisplays where display.id != layout.activeDisplay.id {
            guard let snapshot = thumbnails[display.id] else { continue }
            result[display.id] = redact(snapshot.image, on: display, context: context).map {
                DisplayThumbnailSnapshot(displayID: display.id, image: $0, capturedAtUptime: snapshot.capturedAtUptime)
            }
        }
        return result
    }

    func redact(_ image: CIImage, on display: DisplayGeometry) -> CIImage? {
        let extent = image.extent
        let sx = extent.width / display.widthPoints
        let sy = extent.height / display.heightPoints
        var result = image
        for rect in rects {
            let padded = rect.insetBy(dx: -4, dy: -4)
            let pixels = CGRect(
                x: extent.minX + (padded.minX - display.originX) * sx,
                y: extent.maxY - (padded.maxY - display.originY) * sy,
                width: padded.width * sx,
                height: padded.height * sy
            ).integral.intersection(extent)
            if pixels.isEmpty { continue }

            // Render only the mask, leaving the rest of the pixel buffer untouched.
            guard let ctx = CGContext(
                data: nil, width: Int(pixels.width), height: Int(pixels.height),
                bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ) else { return nil }
            ctx.setFillColor(CGColor(gray: 0, alpha: 1))
            ctx.fill(CGRect(origin: .zero, size: pixels.size))
            if pixels.width >= 32, pixels.height >= 10 {
                let label = NSAttributedString(string: "LOCK", attributes: [
                    NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica-Bold" as CFString, 9, nil),
                    NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1)
                ])
                ctx.textPosition = CGPoint(x: 3, y: pixels.height / 2 - 3)
                CTLineDraw(CTLineCreateWithAttributedString(label), ctx)
            }
            guard let mask = ctx.makeImage() else { return nil }
            result = CIImage(cgImage: mask)
                .transformed(by: CGAffineTransform(translationX: pixels.minX, y: pixels.minY))
                .composited(over: result)
        }
        return result
    }
}
