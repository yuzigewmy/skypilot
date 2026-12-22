import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import SkyPilotProtocol

// MARK: - Secondary Display Thumbnail Cache Snapshot & Encoded JPEG Result

public struct DisplayThumbnailSnapshot: Sendable {
    public let displayID: UInt32
    public let image: CGImage
    public let capturedAtUptime: TimeInterval

    public init(displayID: UInt32, image: CGImage, capturedAtUptime: TimeInterval) {
        self.displayID = displayID
        self.image = image
        self.capturedAtUptime = capturedAtUptime
    }
}

public struct EncodedFrameJPEG: Sendable, Equatable {
    public let jpegData: Data
    public let widthPx: Int
    public let heightPx: Int

    public init(jpegData: Data, widthPx: Int, heightPx: Int) {
        self.jpegData = jpegData
        self.widthPx = widthPx
        self.heightPx = heightPx
    }
}

// MARK: - Multi-Display Single-Frame Thumbnail Strip Compositor

public enum MultiDisplayCompositor {
    public static let staleThumbnailThresholdSeconds: TimeInterval = 6.0
    public static let defaultMaxJPEGBytes: Int = 180_000

    // AX and CGDisplayBounds both report global points, even across different backing scales.
    static func primaryDisplayID(for window: CGRect, in displays: [DisplayGeometry]) -> UInt32? {
        var best: (id: UInt32, area: CGFloat)?
        for display in displays {
            let overlap = window.intersection(CGRect(
                x: display.originX, y: display.originY, width: display.widthPoints, height: display.heightPoints
            ))
            let area = overlap.width * overlap.height
            if area > (best?.area ?? 0) { best = (display.id, area) }
        }
        return best?.id
    }

    /// Renders a composite `CGImage` combining:
    /// - Top `Large View`: `activeImage` scaled to `(layout.largeViewWidthPx, layout.largeViewHeightPx)`
    /// - Bottom `132px` `#0B0F18` strip (when `layout.isMultiDisplay == true`): proportional display thumbnails
    ///   with a `3px` `#FF3B30` red border on the physical-mouse display tile, a `2px` cyan border on the active
    ///   `Large View` display tile, and dimmed gray tinting on stale (`> 6.0s`) or missing secondary tiles.
    public static func renderCompositeImage(
        activeImage: CGImage,
        layout: MultiDisplayLayout,
        thumbnails: [UInt32: DisplayThumbnailSnapshot],
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> CGImage? {
        let compW = max(2, layout.compositeWidthPx)
        let compH = max(2, layout.compositeHeightPx)

        if !layout.isMultiDisplay {
            if activeImage.width == compW && activeImage.height == compH {
                return activeImage
            }
            return resizeCGImage(activeImage, width: compW, height: compH)
        }

        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: compW,
            height: compH,
            bitsPerComponent: 8,
            bytesPerRow: compW * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }

        ctx.interpolationQuality = .high
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)

        let stripH = CGFloat(layout.stripHeightPx)
        let largeH = CGFloat(layout.largeViewHeightPx)
        let canvasW = CGFloat(compW)
        let canvasH = CGFloat(compH)

        // 1. Dark #0B0F18 bottom strip background (bottom-left origin in CGContext: y in 0..<stripH)
        ctx.setFillColor(
            CGColor(
                srgbRed: 11.0 / 255.0,
                green: 15.0 / 255.0,
                blue: 24.0 / 255.0,
                alpha: 1.0
            )
        )
        ctx.fill(CGRect(x: 0, y: 0, width: canvasW, height: stripH))

        // 2. Top Large View (y in stripH..<compH in CGContext bottom-left space)
        let largeViewCGRect = CGRect(x: 0, y: stripH, width: canvasW, height: largeH)
        ctx.draw(activeImage, in: largeViewCGRect)

        // Subtle divider line between Large View and bottom strip
        ctx.saveGState()
        ctx.setStrokeColor(CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.12))
        ctx.setLineWidth(1.0)
        ctx.move(to: CGPoint(x: 0, y: stripH - 0.5))
        ctx.addLine(to: CGPoint(x: canvasW, y: stripH - 0.5))
        ctx.strokePath()
        ctx.restoreGState()

        // 3. Proportional display thumbnails in bottom strip
        for tile in layout.thumbnails {
            let cgTileRect = topLeftRectToCGBottomLeft(tile.pixelRect, canvasHeight: canvasH)
            let isActive = tile.displayID == layout.activeDisplay.id
            let isMouse = tile.displayID == layout.mouseDisplayID

            if isActive {
                ctx.draw(activeImage, in: cgTileRect)
            } else if let snapshot = thumbnails[tile.displayID] {
                ctx.draw(snapshot.image, in: cgTileRect)
                let age = nowUptime - snapshot.capturedAtUptime
                if age > staleThumbnailThresholdSeconds {
                    // Dimmed gray tint for stale (> 6.0s) secondary thumbnails
                    ctx.saveGState()
                    ctx.setFillColor(
                        CGColor(
                            srgbRed: 0.22,
                            green: 0.24,
                            blue: 0.27,
                            alpha: 0.72
                        )
                    )
                    ctx.fill(cgTileRect)
                    ctx.restoreGState()
                }
            } else {
                // Dimmed gray placeholder for missing secondary thumbnail
                ctx.saveGState()
                ctx.setFillColor(
                    CGColor(
                        srgbRed: 0.24,
                        green: 0.26,
                        blue: 0.30,
                        alpha: 1.0
                    )
                )
                ctx.fill(cgTileRect)
                ctx.restoreGState()
            }

            // Tile borders: 3px #FF3B30 red for physical-mouse display; 2px cyan for active Large View display
            if isMouse {
                ctx.saveGState()
                ctx.setLineWidth(3.0)
                ctx.setStrokeColor(
                    CGColor(
                        srgbRed: 1.0,
                        green: 59.0 / 255.0,
                        blue: 48.0 / 255.0,
                        alpha: 1.0
                    )
                )
                ctx.stroke(cgTileRect.insetBy(dx: 1.5, dy: 1.5))
                ctx.restoreGState()
            }

            if isActive {
                let inset: CGFloat = isMouse ? 4.0 : 1.0
                if cgTileRect.width > inset * 2.0 && cgTileRect.height > inset * 2.0 {
                    ctx.saveGState()
                    ctx.setLineWidth(2.0)
                    ctx.setStrokeColor(
                        CGColor(
                            srgbRed: 0.0,
                            green: 216.0 / 255.0,
                            blue: 1.0,
                            alpha: 1.0
                        )
                    )
                    ctx.stroke(cgTileRect.insetBy(dx: inset, dy: inset))
                    ctx.restoreGState()
                }
            }

            if !isMouse && !isActive {
                ctx.saveGState()
                ctx.setLineWidth(1.0)
                ctx.setStrokeColor(CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.18))
                ctx.stroke(cgTileRect.insetBy(dx: 0.5, dy: 0.5))
                ctx.restoreGState()
            }
        }

        return ctx.makeImage()
    }

    // MARK: - Strict <= 180 KB Iterative JPEG Encoder Returning Exact Post-Downscale Dimensions

    public static func encodeJPEGWithinBudget(
        ciImage: CIImage,
        ciContext: CIContext,
        initialQuality: Double = 0.72,
        maxBytes: Int = MultiDisplayCompositor.defaultMaxJPEGBytes
    ) -> EncodedFrameJPEG? {
        let extent = ciImage.extent
        let rawW = Int(extent.width.rounded())
        let rawH = Int(extent.height.rounded())
        guard rawW >= 2, rawH >= 2 else {
            return nil
        }

        let normalizedCI: CIImage
        if extent.origin == .zero {
            normalizedCI = ciImage
        } else {
            normalizedCI = ciImage.transformed(
                by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y)
            )
        }

        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let cgImage = ciContext.createCGImage(
            normalizedCI,
            from: CGRect(x: 0, y: 0, width: rawW, height: rawH),
            format: .RGBA8,
            colorSpace: colorSpace
        ) else {
            return nil
        }

        return encodeJPEGWithinBudget(
            cgImage: cgImage,
            initialQuality: initialQuality,
            maxBytes: maxBytes
        )
    }

    public static func encodeJPEGWithinBudget(
        cgImage: CGImage,
        initialQuality: Double = 0.72,
        maxBytes: Int = MultiDisplayCompositor.defaultMaxJPEGBytes
    ) -> EncodedFrameJPEG? {
        let clampedInitial = max(0.1, min(1.0, initialQuality.isFinite ? initialQuality : 0.72))

        let baseEvenW = max(2, (cgImage.width / 2) * 2)
        let baseEvenH = max(2, (cgImage.height / 2) * 2)
        let baseImage: CGImage
        if cgImage.width == baseEvenW && cgImage.height == baseEvenH {
            baseImage = cgImage
        } else if let resized = resizeCGImage(cgImage, width: baseEvenW, height: baseEvenH) {
            baseImage = resized
        } else {
            return nil
        }

        var fullSizeQualities: [Double] = [clampedInitial]
        for candidate in [0.62, 0.56, 0.48, 0.40, 0.30] where candidate < clampedInitial - 0.02 {
            fullSizeQualities.append(candidate)
        }

        for q in fullSizeQualities {
            if let data = encodeCGImageToJPEG(baseImage, quality: q), data.count <= maxBytes {
                return EncodedFrameJPEG(
                    jpegData: data,
                    widthPx: baseImage.width,
                    heightPx: baseImage.height
                )
            }
        }

        // Iteratively downscale even dimensions until jpegData.count <= budget
        var scale = 0.82
        var lastTriedDims = (w: baseImage.width, h: baseImage.height)
        while scale >= 0.05 {
            let scaledW = max(2, Int(((Double(baseImage.width) * scale) / 2.0).rounded()) * 2)
            let scaledH = max(2, Int(((Double(baseImage.height) * scale) / 2.0).rounded()) * 2)
            scale *= 0.80

            if scaledW == lastTriedDims.w && scaledH == lastTriedDims.h {
                continue
            }
            lastTriedDims = (scaledW, scaledH)

            guard let scaledCG = resizeCGImage(baseImage, width: scaledW, height: scaledH) else {
                continue
            }

            for q in [0.60, 0.48, 0.36, 0.22] {
                if let data = encodeCGImageToJPEG(scaledCG, quality: q), data.count <= maxBytes {
                    return EncodedFrameJPEG(
                        jpegData: data,
                        widthPx: scaledCG.width,
                        heightPx: scaledCG.height
                    )
                }
            }

            if scaledW <= 2 && scaledH <= 2 {
                break
            }
        }

        return nil
    }

    // MARK: - CoreGraphics / ImageIO Helpers

    private static func topLeftRectToCGBottomLeft(_ rect: CGRect, canvasHeight: CGFloat) -> CGRect {
        CGRect(
            x: rect.origin.x,
            y: canvasHeight - rect.origin.y - rect.size.height,
            width: rect.size.width,
            height: rect.size.height
        )
    }

    private static func resizeCGImage(_ source: CGImage, width: Int, height: Int) -> CGImage? {
        guard width >= 2, height >= 2 else { return nil }
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .high
        ctx.draw(source, in: CGRect(x: 0, y: 0, width: width, height: height))
        return ctx.makeImage()
    }

    private static func encodeCGImageToJPEG(_ cgImage: CGImage, quality: Double) -> Data? {
        let outData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            outData as CFMutableData,
            "public.jpeg" as CFString,
            1,
            nil
        ) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: max(0.08, min(1.0, quality))
        ]
        CGImageDestinationAddImage(dest, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return outData as Data
    }
}
