import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import Testing
@testable import SkyPilotCapture
import SkyPilotProtocol

@Suite("Secure field redaction before JPEG encoding")
struct SecureFieldRedactorTests {
    private let display = DisplayGeometry(
        id: 1, originX: -240, originY: -90, widthPoints: 240, heightPoints: 160, scaleFactor: 2
    )
    private let field = CGRect(x: -204, y: -70, width: 112, height: 40)
    private let context = CIContext(options: [.useSoftwareRenderer: true])
    private let image = CIImage(color: CIColor(red: 1, green: 0, blue: 1))
        .cropped(to: CGRect(x: 0, y: 0, width: 480, height: 320))

    private func rgbSum(_ image: CIImage, x: Int, y: Int, width: Int = 1, height: Int = 1) -> Int {
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let rect = CGRect(x: x, y: Int(image.extent.height) - y - height, width: width, height: height)
        context.render(image, toBitmap: &pixels, rowBytes: width * 4, bounds: rect,
                       format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        return stride(from: 0, to: pixels.count, by: 4).reduce(0) {
            $0 + Int(pixels[$1]) + Int(pixels[$1 + 1]) + Int(pixels[$1 + 2])
        }
    }

    @Test("Reticle requests cannot start a new desktop capture when the active stream is gone")
    func reticleWithoutStream() async {
        let capturer = ScreenStreamCapturer(preflightScreenCapture: {
            Issue.record("Unexpected desktop capture")
            return false
        })
        let current = capturer.allocateFrameMetadata(for: display)
        let result = await capturer.captureReticle(at: NormalizedPoint(x: 500, y: 500), in: display,
                                                   generation: current.displayGeneration)
        #expect(result == nil)
    }

    @Test("Reticle uses native pixels on an offset Retina display, clipping edges without exposing masked data")
    func reticleCrop() throws {
        let source = CIImage(color: .white).cropped(to: image.extent)
        let redactor = try #require(SecureFieldRedactor(rects: [field], focusedRect: nil,
                                                       secureInput: false, displays: [display]))
        let masked = try #require(redactor.redact(source, on: display))
        let crop = ScreenStreamCapturer.reticleCrop(masked, at: NormalizedPoint(x: 500, y: 500), in: display)
        let jpeg = try #require(MultiDisplayCompositor.encodeJPEGWithinBudget(ciImage: crop, ciContext: context))
        let decoded = try #require(CIImage(data: jpeg.jpegData))
        #expect(jpeg.jpegData.count <= ScreenStreamCapturer.maxRealtimeJPEGBytes)
        #expect(decoded.extent == CGRect(x: 0, y: 0, width: 320, height: 240))
        #expect(rgbSum(decoded, x: 80, y: 38) < 12)
        #expect(rgbSum(decoded, x: 80, y: 116) > 700)
        var pixel = [UInt8](repeating: 0, count: 4)
        context.render(decoded, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: 160, y: 120, width: 1, height: 1),
                       format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        #expect(pixel[0] > 180 && pixel[1] < 90 && pixel[2] > 180)
        let edge = ScreenStreamCapturer.reticleCrop(masked, at: NormalizedPoint(x: 0, y: 0), in: display)
        #expect(edge.extent == crop.extent)
        #expect(rgbSum(edge, x: 32, y: 32) == 0)
        #expect(rgbSum(edge, x: 184, y: 152) > 700)
    }

    @Test("Both secure roles and secure subroles suppress AX text")
    func secureRoles() {
        #expect(AXWindowInspector.isSecureTextField(role: "AXSecureTextField", subrole: nil))
        #expect(AXWindowInspector.isSecureTextField(role: "AXTextField", subrole: "AXSecureTextField"))
        #expect(!AXWindowInspector.isSecureTextField(role: "AXTextField", subrole: nil))
    }

    @Test("A stream frame displayed before input cannot become fresh by waiting in the sample queue")
    func queuedStreamFrame() {
        let arrival = ContinuousClock.now
        let host = CMTime(value: 10_000, timescale: 1000)
        var order = ScreenStreamCapturer.FrameOrder<Int>()
        order.invalidate(at: arrival - .milliseconds(30))
        func capture(_ time: UInt64?) -> (instant: ContinuousClock.Instant, ntpMs: Int64) {
            ScreenStreamCapturer.streamCaptureTime(displayTime: time, hostTime: host,
                                                   receivedAt: arrival, receivedNtpMs: 11_000)
        }
        let late = capture(CMClockConvertHostTimeToSystemUnits(CMTime(value: 99_596, timescale: 10_000)))
        #expect(late.ntpMs == 10_959)
        #expect(order.commit(late.instant) == false)
        let fresh = capture(CMClockConvertHostTimeToSystemUnits(CMTime(value: 99_966, timescale: 10_000)))
        #expect(fresh.ntpMs == 10_996)
        #expect(order.commit(fresh.instant) == true)
        for unavailable in [nil, 0, CMClockConvertHostTimeToSystemUnits(CMTime(value: 11, timescale: 1))] as [UInt64?] {
            let fallback = capture(unavailable)
            #expect(fallback.instant == arrival && fallback.ntpMs == 11_000)
        }
    }

    @Test("Only one stream sample can await AX, and an older image cannot follow a newer capture or input")
    func frameAdmission() {
        var order = ScreenStreamCapturer.FrameOrder<Int>()
        let first = ContinuousClock.now
        #expect(order.offer(1) == true)
        #expect(order.nextSample() == 1)
        #expect(order.offer(2) == false)
        #expect(order.offer(3) == false)
        #expect(order.nextSample() == 3)
        #expect(order.commit(first + .milliseconds(10)) == true)
        #expect(order.commit(first) == false)
        #expect(order.nextSample() == nil)
        #expect(order.offer(4) == true)
        order.invalidate(at: first + .milliseconds(30))
        #expect(order.nextSample() == nil)
        #expect(order.commit(first + .milliseconds(20)) == false)
        #expect(order.commit(first + .milliseconds(40)) == true)
    }

    @Test("Floating windows and modal panels count, but hidden panels and menu items cannot occlude them")
    func visibleApplicationLayers() {
        func visible(_ layer: Int, alpha: Double = 1, onScreen: Bool = true) -> Bool {
            AXWindowInspector.isVisibleApplicationWindow([
                kCGWindowLayer as String: layer, kCGWindowAlpha as String: alpha,
                kCGWindowIsOnscreen as String: onScreen
            ])
        }
        #expect(visible(0))
        #expect(visible(3))
        #expect(visible(3, alpha: 0.5))
        #expect(visible(8))
        #expect(!visible(3, alpha: 0))
        #expect(!visible(3, onScreen: false))
        #expect(!visible(-1))
        #expect(!visible(24))
    }

    @Test("A translucent panel leaves both its own and the underlying secure fields visible")
    func translucentPanel() {
        let bounds = CGRect(x: 0, y: 0, width: 140, height: 100)
        let front = CGRect(x: 10, y: 20, width: 80, height: 20)
        let rear = CGRect(x: 10, y: 60, width: 80, height: 20)
        let masks = AXWindowInspector.visibleSecureFieldRects(windows: [(11, bounds, false), (22, bounds, true)]) { pid, _ in
            pid == 11 ? [front] : [rear]
        }
        #expect(masks == [front, rear])
    }

    @Test("Missing AX roots mask only the window portions without coverage")
    func uncoveredWindows() {
        let first = CGRect(x: 0, y: 0, width: 100, height: 60)
        let second = CGRect(x: 140, y: 0, width: 100, height: 60)
        #expect(AXWindowInspector.uncovered([first, second], by: [first]) == [second])
        #expect(AXWindowInspector.uncovered([first], by: []) == [first])
        #expect(AXWindowInspector.uncovered([first], by: [second]) == [first])
    }

    @Test("Each capture scans current visible bounds and masks only unseen portions of an incomplete window")
    func visibleMasks() {
        let front = CGRect(x: 0, y: 0, width: 100, height: 100)
        let back = CGRect(x: 50, y: 0, width: 150, height: 100)
        let windows: [(pid: pid_t, bounds: CGRect, opaque: Bool)] = [(11, front, true), (22, back, true)]
        var current = CGRect(x: 10, y: 20, width: 60, height: 20)
        func scan() -> [CGRect] {
            AXWindowInspector.visibleSecureFieldRects(windows: windows) { pid, _ in
                pid == 11 ? [current] : nil
            }
        }
        let old = current
        #expect(scan().contains(old))
        current = current.offsetBy(dx: 0, dy: 35)
        let masks = scan()
        #expect(!masks.contains(old))
        #expect(masks.contains(current))
        #expect(masks.contains(CGRect(x: 100, y: 0, width: 100, height: 100)))
        #expect(!masks.contains(back))
    }

    @Test("Stale, missing or off-screen coordinates cannot release a secure input hold")
    func requireLiveFocusedField() throws {
        for focus in [nil, .zero, CGRect(x: 50, y: 10, width: 100, height: 30)] as [CGRect?] {
            #expect(SecureFieldRedactor(rects: [field], focusedRect: focus,
                                        secureInput: true, displays: [display]) == nil)
        }
        #expect(SecureFieldRedactor(rects: [], focusedRect: nil,
                                    secureInput: true, displays: [display]) == nil)
        let open = try #require(SecureFieldRedactor(rects: [], focusedRect: nil,
                                                   secureInput: false, displays: [display]))
        #expect(open.redact(image, on: display) === image)
    }

    @Test("Mask uses global top-left points, a 4pt margin, a LOCK marker and a black JPEG interior")
    func blackPixels() throws {
        let redactor = try #require(SecureFieldRedactor(rects: [], focusedRect: field,
                                                       secureInput: true, displays: [display]))
        let masked = try #require(redactor.redact(image, on: display))
        #expect(rgbSum(masked, x: 64, y: 32) == 0)
        #expect(rgbSum(masked, x: 303, y: 127) == 0)
        #expect(rgbSum(masked, x: 63, y: 32) == rgbSum(image, x: 63, y: 32))
        #expect(rgbSum(masked, x: 303, y: 128) == rgbSum(image, x: 303, y: 128))
        #expect(rgbSum(masked, x: 64, y: 32, width: 72, height: 96) > 0)

        let jpeg = try #require(MultiDisplayCompositor.encodeJPEGWithinBudget(ciImage: masked, ciContext: context))
        let decoded = try #require(CIImage(data: jpeg.jpegData))
        #expect(rgbSum(decoded, x: 160, y: 64, width: 112, height: 32) == 0)
        #expect(rgbSum(decoded, x: 160, y: 256) > 450)
    }

    @Test("An unfocused field straddling displays is clipped and masked on both cached and active images")
    func thumbnailAndActiveDisplay() throws {
        let second = DisplayGeometry(
            id: 2, originX: 0, originY: -90, widthPoints: 480, heightPoints: 320, scaleFactor: 1
        )
        let spanning = CGRect(x: -60, y: 10, width: 220, height: 42)
        let redactor = try #require(SecureFieldRedactor(rects: [field, spanning], focusedRect: nil,
                                                       secureInput: false, displays: [display, second]))
        let source = try #require(context.createCGImage(image, from: image.extent))
        let thumbnail = try #require(redactor.redact(source, on: second, context: context))
        let cached = CIImage(cgImage: thumbnail)
        #expect(rgbSum(cached, x: 134, y: 120) == 0)
        #expect(rgbSum(cached, x: 170, y: 120) > 450)
        let active = try #require(redactor.redact(image, on: display))
        #expect(rgbSum(active, x: 472, y: 224) == 0)
        #expect(rgbSum(active, x: 196, y: 76) == 0)
    }

    @Test("Newly discovered fields mask previously cached thumbnails before compositing")
    func previouslyCachedImage() throws {
        let main = DisplayGeometry(
            id: 2, originX: 0, originY: 0, widthPoints: 640, heightPoints: 360, scaleFactor: 1
        )
        let layout = MultiDisplayLayout(displays: [main, display], activeDisplayID: main.id)
        let source = try #require(context.createCGImage(image, from: image.extent))
        let cache = [display.id: DisplayThumbnailSnapshot(displayID: display.id, image: source, capturedAtUptime: 12)]
        let redactor = try #require(SecureFieldRedactor(rects: [field], focusedRect: nil,
                                                       secureInput: false, displays: layout.orderedDisplays))
        let thumbnails = redactor.redact(cache, in: layout, context: context)
        let masked = try #require(thumbnails[display.id])
        #expect(masked.capturedAtUptime == 12)
        #expect(rgbSum(CIImage(cgImage: masked.image), x: 196, y: 76) == 0)
    }

    @Test("Display intersection excludes off-screen WindowManager sentinel windows while keeping dual-display windows")
    func displayWindowFiltering() {
        let primary = DisplayGeometry(id: 1, originX: 0, originY: 0, widthPoints: 1470, heightPoints: 956, scaleFactor: 2)
        let secondary = DisplayGeometry(id: 2, originX: 1470, originY: 0, widthPoints: 1920, heightPoints: 1080, scaleFactor: 2)
        let displays = [primary, secondary]

        let offscreenSentinel = CGRect(x: 1_000_000_000, y: 1_000_000_000, width: 1, height: 1)
        let primaryWindow = CGRect(x: 0, y: 33, width: 1470, height: 923)
        let secondaryWindow = CGRect(x: 1500, y: 40, width: 1600, height: 900)

        #expect(!AXWindowInspector.windowIntersectsDisplays(offscreenSentinel, displays: displays))
        #expect(!AXWindowInspector.windowIntersectsDisplays(.zero, displays: displays))
        #expect(AXWindowInspector.windowIntersectsDisplays(primaryWindow, displays: displays))
        #expect(AXWindowInspector.windowIntersectsDisplays(secondaryWindow, displays: displays))
    }
}
