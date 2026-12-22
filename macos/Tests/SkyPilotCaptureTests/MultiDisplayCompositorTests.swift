import ApplicationServices
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import Testing
@testable import SkyPilotCapture
import SkyPilotProtocol

@Suite("Milestone 2 — MultiDisplayCompositor, 180KB Iterative Downscale & Multi-Display AX Projection Tests")
struct MultiDisplayCompositorTests {
    private let display1 = DisplayGeometry(
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    private let display2 = DisplayGeometry(
        id: 2,
        originX: 1440,
        originY: 0,
        widthPoints: 1920,
        heightPoints: 1080,
        scaleFactor: 2.0
    )

    private let display3 = DisplayGeometry(
        id: 3,
        originX: 3360,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    private static func makeSolidCGImage(
        width: Int,
        height: Int,
        r: UInt8,
        g: UInt8,
        b: UInt8
    ) throws -> CGImage {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        let ctx = try #require(
            CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            )
        )
        ctx.setFillColor(
            CGColor(
                srgbRed: CGFloat(r) / 255.0,
                green: CGFloat(g) / 255.0,
                blue: CGFloat(b) / 255.0,
                alpha: 1.0
            )
        )
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return try #require(ctx.makeImage())
    }

    private static func makeHighEntropyPortraitCGImage(width: Int, height: Int) throws -> CGImage {
        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        for idx in stride(from: 0, to: pixels.count, by: 4) {
            state &+= 0xBF58_476D_1CE4_E5B9
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            z = z ^ (z >> 31)
            pixels[idx] = UInt8(truncatingIfNeeded: z)
            pixels[idx + 1] = UInt8(truncatingIfNeeded: z >> 8)
            pixels[idx + 2] = UInt8(truncatingIfNeeded: z >> 16)
            pixels[idx + 3] = 255
        }
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let data = Data(pixels)
        let provider = try #require(CGDataProvider(data: data as CFData))
        return try #require(
            CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: width * 4,
                space: colorSpace,
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
            )
        )
    }

    private static func samplePixelTopLeft(in image: CGImage, x: Int, y: Int) throws -> (r: Int, g: Int, b: Int) {
        let w = image.width
        let h = image.height
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        var buf = [UInt8](repeating: 0, count: w * h * 4)
        let ctx = try #require(
            CGContext(
                data: &buf,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
        )
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        let clampedX = min(w - 1, max(0, x))
        let clampedY = min(h - 1, max(0, y))
        let offset = (clampedY * w + clampedX) * 4
        return (Int(buf[offset]), Int(buf[offset + 1]), Int(buf[offset + 2]))
    }

    @Test("Renders Large View + #0B0F18 strip, 3px #FF3B30 red mouse border, 2px cyan active border, and dimmed gray tint on stale (>6s) or missing thumbnails")
    func compositeRenderingOutlinesAndStalenessDimming() throws {
        // Peeking Display 2 while physical mouse is on Display 1; Display 3 is stale (> 6.0s)
        let layout = MultiDisplayLayout(
            displays: [display1, display2, display3],
            activeDisplayID: display2.id,
            mouseDisplayID: display1.id,
            isPeekingDisplay: true
        )

        let activeBlueImage = try Self.makeSolidCGImage(width: 1280, height: 720, r: 30, g: 110, b: 230)
        let brightWhiteThumb = try Self.makeSolidCGImage(width: 320, height: 200, r: 250, g: 250, b: 250)

        let nowUptime: TimeInterval = 100.0
        let freshThumb1 = DisplayThumbnailSnapshot(
            displayID: display1.id,
            image: brightWhiteThumb,
            capturedAtUptime: nowUptime - 1.5 // Fresh (<= 6.0s)
        )
        let staleThumb3 = DisplayThumbnailSnapshot(
            displayID: display3.id,
            image: brightWhiteThumb,
            capturedAtUptime: nowUptime - 7.5 // Stale (> 6.0s)
        )

        let composite = try #require(
            MultiDisplayCompositor.renderCompositeImage(
                activeImage: activeBlueImage,
                layout: layout,
                thumbnails: [
                    display1.id: freshThumb1,
                    display3.id: staleThumb3
                ],
                nowUptime: nowUptime
            )
        )

        #expect(composite.width == layout.compositeWidthPx)
        #expect(composite.height == layout.compositeHeightPx)

        // 1. Top Large View center shows active display blue content
        let largeCenter = try Self.samplePixelTopLeft(
            in: composite,
            x: layout.largeViewWidthPx / 2,
            y: layout.largeViewHeightPx / 2
        )
        #expect(largeCenter.b > 190 && largeCenter.r < 70)

        // 2. Strip background (#0B0F18 -> 11, 15, 24) in left padding
        let stripBg = try Self.samplePixelTopLeft(
            in: composite,
            x: 3,
            y: layout.largeViewHeightPx + 4
        )
        #expect(abs(stripBg.r - 0x0B) <= 4)
        #expect(abs(stripBg.g - 0x0F) <= 4)
        #expect(abs(stripBg.b - 0x18) <= 4)

        // 3. Tile 0 (Display 1 = physical mouse display): 3px #FF3B30 red outline + bright fresh interior
        let tile0 = layout.thumbnails[0].pixelRect
        let redBorderPx = try Self.samplePixelTopLeft(
            in: composite,
            x: Int(tile0.minX.rounded()) + 1,
            y: Int(tile0.midY.rounded())
        )
        #expect(redBorderPx.r >= 220 && redBorderPx.g <= 85 && redBorderPx.b <= 75)

        let freshInteriorPx = try Self.samplePixelTopLeft(
            in: composite,
            x: Int(tile0.midX.rounded()),
            y: Int(tile0.midY.rounded())
        )
        #expect(freshInteriorPx.r >= 230 && freshInteriorPx.g >= 230 && freshInteriorPx.b >= 230)

        // 4. Tile 1 (Display 2 = active Large View display): 2px cyan outline
        let tile1 = layout.thumbnails[1].pixelRect
        let cyanBorderPx = try Self.samplePixelTopLeft(
            in: composite,
            x: Int(tile1.minX.rounded()) + 1,
            y: Int(tile1.midY.rounded())
        )
        #expect(cyanBorderPx.b >= 200 && cyanBorderPx.g >= 170 && cyanBorderPx.r <= 80)

        // 5. Tile 2 (Display 3 = stale > 6.0s): dimmed gray tint compared to fresh white Tile 0
        let tile2 = layout.thumbnails[2].pixelRect
        let staleInteriorPx = try Self.samplePixelTopLeft(
            in: composite,
            x: Int(tile2.midX.rounded()),
            y: Int(tile2.midY.rounded())
        )
        #expect(staleInteriorPx.r < freshInteriorPx.r - 60)
        #expect(abs(staleInteriorPx.r - staleInteriorPx.g) <= 20)
        #expect(abs(staleInteriorPx.g - staleInteriorPx.b) <= 20)

        // 6. Missing secondary thumbnail also renders dimmed gray placeholder
        let compositeMissing = try #require(
            MultiDisplayCompositor.renderCompositeImage(
                activeImage: activeBlueImage,
                layout: layout,
                thumbnails: [display1.id: freshThumb1],
                nowUptime: nowUptime
            )
        )
        let missingInteriorPx = try Self.samplePixelTopLeft(
            in: compositeMissing,
            x: Int(tile2.midX.rounded()),
            y: Int(tile2.midY.rounded())
        )
        #expect(missingInteriorPx.r >= 30 && missingInteriorPx.r <= 110)
        #expect(abs(missingInteriorPx.r - missingInteriorPx.b) <= 25)
    }

    @Test("An impossible JPEG budget drops the frame")
    func impossibleJPEGBudget() throws {
        let image = try Self.makeSolidCGImage(width: 4, height: 4, r: 25, g: 30, b: 45)
        #expect(MultiDisplayCompositor.encodeJPEGWithinBudget(cgImage: image, maxBytes: 1) == nil)
    }

    @Test("Connecting, rearranging and disconnecting secondary displays invalidate old coordinates")
    func generationTracksOrderedDisplays() {
        let capturer = ScreenStreamCapturer()
        func generation(_ displays: [DisplayGeometry], mouseID: UInt32 = 1) -> Int {
            let layout = MultiDisplayLayout(displays: displays, activeDisplayID: display1.id, mouseDisplayID: mouseID)
            return capturer.allocateFrameMetadata(for: display1, layout: layout).displayGeneration
        }
        let moved = DisplayGeometry(
            id: display2.id, originX: -1920, originY: 0, widthPoints: 1920, heightPoints: 1080, scaleFactor: 2
        )
        #expect(capturer.allocateFrameMetadata(for: display1).displayGeneration == 1)
        #expect(generation([display1, display2]) == 2)
        #expect(generation([display2, display1], mouseID: 2) == 2)
        #expect(generation([display1, moved]) == 3)
        #expect(generation([display1, moved, display3]) == 4)
        #expect(capturer.allocateFrameMetadata(for: display1).displayGeneration == 5)
    }

    @Test("A peek ends when its display disappears even if the mouse stays put")
    func disconnectedPeekTarget() {
        #expect(ScreenStreamCapturer.followDisplayID(
            activeDisplayID: 2, mouseID: 1, peekStartMouseID: 1, displays: [display1, display2]
        ) == nil)
        #expect(ScreenStreamCapturer.followDisplayID(
            activeDisplayID: 2, mouseID: 1, peekStartMouseID: 1, displays: [display1]
        ) == 1)
        #expect(ScreenStreamCapturer.followDisplayID(
            activeDisplayID: 2, mouseID: 3, peekStartMouseID: 1, displays: [display1, display2, display3]
        ) == 3)
    }

    @Test("Native full screen follows the largest overlap in global points without undoing a manual peek")
    func fullScreenFollow() {
        let left = DisplayGeometry(
            id: 4, originX: -1920, originY: -280, widthPoints: 1920, heightPoints: 1080, scaleFactor: 1
        )
        let window = CGRect(x: -1820, y: -280, width: 1920, height: 1080)
        func follow(_ active: UInt32, _ peek: UInt32? = nil, _ bounds: CGRect? = nil) -> UInt32? {
            ScreenStreamCapturer.followDisplayID(
                activeDisplayID: active, mouseID: 1, peekStartMouseID: peek,
                displays: [display1, left, display2], fullScreenBounds: bounds
            )
        }
        #expect(follow(1, nil, window) == 4)
        #expect(follow(4, nil, window) == nil)
        #expect(follow(2, 1, window) == nil)
        #expect(follow(2, 4, window) == 1)
        #expect(follow(4) == 1)
        #expect(follow(4, nil, window.offsetBy(dx: -3000, dy: 0)) == 1)
    }

    @Test("A display with no AX window has no application-wide fallback")
    func absentAXWindow() {
        let absent = DisplayGeometry(
            id: 999, originX: 1_000_000, originY: 0, widthPoints: 100, heightPoints: 100, scaleFactor: 1
        )
        let root: AXUIElement? = AXWindowInspector.resolveTargetWindowOrApplicationRoot(
            appElement: AXUIElementCreateApplication(getpid()), targetDisplay: absent
        )
        #expect(root == nil)
    }

    @Test("Portrait Retina (2160x3840) + 132px strip iterative JPEG downscale enforces <= 180_000 bytes and returns exact post-downscale (widthPx, heightPx)")
    func portraitRetinaIterativeJPEGDownscaleBudgetAndExactDimensions() throws {
        let portraitRetina = DisplayGeometry(
            id: 10,
            originX: 0,
            originY: 0,
            widthPoints: 1080,
            heightPoints: 1920,
            scaleFactor: 2.0 // 2160x3840 source pixels
        )
        let secondary = DisplayGeometry(
            id: 20,
            originX: 1080,
            originY: 0,
            widthPoints: 1920,
            heightPoints: 1080,
            scaleFactor: 2.0
        )

        let layout = MultiDisplayLayout(
            displays: [portraitRetina, secondary],
            activeDisplayID: portraitRetina.id,
            mouseDisplayID: portraitRetina.id
        )
        #expect(layout.largeViewWidthPx == 720)
        #expect(layout.largeViewHeightPx == 1280)
        #expect(layout.stripHeightPx == 132)
        #expect(layout.compositeHeightPx == 1412)

        // High-entropy noise image forces iterative downscaling to satisfy <= 180_000 bytes
        let noisyPortrait = try Self.makeHighEntropyPortraitCGImage(width: 2160, height: 3840)
        let compositeCG = try #require(
            MultiDisplayCompositor.renderCompositeImage(
                activeImage: noisyPortrait,
                layout: layout,
                thumbnails: [:],
                nowUptime: 10.0
            )
        )

        let encoded = try #require(
            MultiDisplayCompositor.encodeJPEGWithinBudget(
                cgImage: compositeCG,
                initialQuality: 0.72,
                maxBytes: ScreenStreamCapturer.maxRealtimeJPEGBytes
            )
        )

        #expect(encoded.jpegData.count <= 180_000)
        #expect(encoded.widthPx >= 2 && encoded.heightPx >= 2)
        #expect(encoded.widthPx.isMultiple(of: 2))
        #expect(encoded.heightPx.isMultiple(of: 2))

        // Decode actual JPEG header/image to prove CapturedScreenFrame dimensions match encoded pixels 1:1
        let frame = CapturedScreenFrame(
            frameId: 1,
            captureNtpMs: 1_700_000_000_000,
            displayGeneration: 1,
            geometry: portraitRetina,
            widthPx: encoded.widthPx,
            heightPx: encoded.heightPx,
            jpegData: encoded.jpegData,
            multiDisplayLayout: layout
        )
        let imgSource = try #require(CGImageSourceCreateWithData(frame.jpegData as CFData, nil))
        let decodedCG = try #require(CGImageSourceCreateImageAtIndex(imgSource, 0, nil))
        #expect(decodedCG.width == frame.widthPx)
        #expect(decodedCG.height == frame.heightPx)

        // Secondary thumbnail screenshot config must NEVER enable capturesAudio or excludesCurrentProcessAudio
        let capturer = ScreenStreamCapturer()
        let thumbConfig = capturer.makeSecondaryThumbnailConfiguration(geometry: secondary)
        #expect(thumbConfig.capturesAudio == false)
        #expect(thumbConfig.excludesCurrentProcessAudio == false)
    }

    @Test("AX controls use real titles and visible composite bounds without editable values or protected subtrees")
    func inspectAXControlsProjection() throws {
        let layout = MultiDisplayLayout(displays: [display1, display2], activeDisplayID: display2.id, isPeekingDisplay: true)
        let root = RawAXNode(role: "AXWindow", title: "Private project", children: [
            RawAXNode(role: "AXButton", title: "Don't Save", identifier: "button", isEnabled: false),
            RawAXNode(role: "AXTextField", title: "搜索", value: "private search", identifier: "search"),
            RawAXNode(role: "AXLink", title: "Settings", identifier: "link", url: "https://private.test/"),
            RawAXNode(role: "AXTextArea", value: "private note", identifier: "value"),
            RawAXNode(role: "AXButton", title: "  ", identifier: "blank"),
            RawAXNode(role: "AXButton", title: "Offscreen", identifier: "other"),
            RawAXNode(role: "AXButton", title: "Missing bounds"),
            RawAXNode(role: "AXSecureTextField", title: "Password", identifier: "secret", children: [
                RawAXNode(role: "AXButton", title: "Secret", identifier: "child")
            ])
        ])
        let rect = CGRect(x: 1632, y: 108, width: 192, height: 54)
        var frames = Dictionary(uniqueKeysWithValues: ["button", "link", "value", "blank", "secret", "child"].map { ($0, rect) })
        frames["search"] = CGRect(x: 1420, y: 1050, width: 100, height: 40)
        frames["other"] = CGRect(x: 10, y: 10, width: 100, height: 40)
        let result = AXWindowInspector.projectRawWindowTree(
            root, elementFramesByIdentifier: frames, targetDisplay: display2, multiDisplayLayout: layout
        )
        #expect(result.controls.map(\.title) == ["Don't Save", "搜索", "Settings"])
        let button = try #require(result.controls.first)
        #expect(button.role == "AXButton" && !button.enabled)
        #expect(button.bounds == NormalizedRect(x1: 100, y1: 85, x2: 200, y2: 127))
        let search = try #require(result.controls.first { $0.role == "AXTextField" })
        #expect(search.bounds.x1 == 0 && search.bounds.y2 == layout.largeViewMaxNormY)
        let metadata = String(decoding: try JSONEncoder().encode(result.controls), as: UTF8.self)
        #expect(!metadata.contains("private"))
    }

    @Test("AXWindowInspector projects secondary/peeked display element coordinates into composite Large View sub-rect")
    func axWindowInspectorProjectsPeekedSecondaryDisplayCoordinates() {
        let layout = MultiDisplayLayout(
            displays: [display1, display2],
            activeDisplayID: display2.id,
            mouseDisplayID: display1.id,
            isPeekingDisplay: true
        )

        // Element centered on Display 2 (originX: 1440, originY: 0, 1920x1080 -> center = (2400, 540))
        let buttonOrigin = CGPoint(x: 1440 + 910, y: 520)
        let buttonSize = CGSize(width: 100, height: 40)

        // If inspected against Display 1, point is off-display -> nil
        let wrongDisplayProjected = AXWindowInspector.projectElementBoundsToNormalizedCenter(
            origin: buttonOrigin,
            size: buttonSize,
            targetDisplay: display1,
            multiDisplayLayout: layout
        )
        #expect(wrongDisplayProjected == nil)

        // Inspected against peeked Display 2 + multiDisplayLayout -> non-nil @(x,y) inside Large View sub-rect!
        let projected = AXWindowInspector.projectElementBoundsToNormalizedCenter(
            origin: buttonOrigin,
            size: buttonSize,
            targetDisplay: display2,
            multiDisplayLayout: layout
        )
        let expected = layout.activeDisplayCGPointToCompositeNormalized(CGPoint(x: 2400, y: 540))
        #expect(projected != nil)
        #expect(projected == expected)
        #expect(projected!.x == 500)
        #expect(projected!.y < 500) // Shifted up into Large View sub-rect above the 132px strip!

        // Also verify full window tree rendering with targetDisplay & multiDisplayLayout emits projected @(x,y)
        let rawTree = RawAXNode(
            role: "AXWindow",
            title: "Preview — Export.pdf",
            identifier: "win_root",
            children: [
                RawAXNode(
                    role: "AXButton",
                    title: "Confirm Export",
                    identifier: "btn_export",
                    actions: ["AXPress"]
                )
            ]
        )
        let rendered = AXWindowInspector.projectRawWindowTree(
            rawTree,
            elementFramesByIdentifier: [
                "win_root": CGRect(x: 1440, y: 0, width: 1920, height: 1080),
                "btn_export": CGRect(origin: buttonOrigin, size: buttonSize)
            ],
            targetDisplay: display2,
            multiDisplayLayout: layout
        )
        #expect(rendered.wireOutput.contains("@(\(expected.x),\(expected.y))"))

        // And verify public inspectFrontmostApplication accepts targetDisplay & multiDisplayLayout cleanly
        _ = AXWindowInspector.inspectFrontmostApplication(
            previousSnapshot: nil,
            targetDisplay: display2,
            multiDisplayLayout: layout,
            maxDepth: 4,
            maxNodes: 50
        )
    }
}
