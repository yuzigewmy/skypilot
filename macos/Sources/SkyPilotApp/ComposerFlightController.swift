import AppKit
import Metal
import QuartzCore
import SkyPilotOverlay

enum DockIcon {
    static func tile(_ values: [AnyObject]) -> (URL, CGRect)? {
        var origin = CGPoint.zero, size = CGSize.zero
        guard values[0] as? String == kAXApplicationDockItemSubrole, let url = values[1] as? URL,
              CFGetTypeID(values[2]) == AXValueGetTypeID(), CFGetTypeID(values[3]) == AXValueGetTypeID(),
              AXValueGetValue(unsafeDowncast(values[2], to: AXValue.self), .cgPoint, &origin),
              AXValueGetValue(unsafeDowncast(values[3], to: AXValue.self), .cgSize, &size) else { return nil }
        return (url, CGRect(origin: origin, size: size))
    }

    static func center(for app: URL, primaryHeight: CGFloat, trusted: Bool,
                       items: () -> [(url: URL, frame: CGRect)]) -> CGPoint? {
        guard trusted else { return nil }
        let path = app.standardizedFileURL.path
        let matches = items().filter { $0.url.isFileURL && $0.url.standardizedFileURL.path == path }
        guard matches.count == 1, let frame = matches.first?.frame, !frame.isEmpty else { return nil }
        return OverlayCoordinateSpace.cgPointToAppKitGlobal(CGPoint(x: frame.midX, y: frame.midY),
                                                            primaryScreenHeight: primaryHeight)
    }

    @MainActor
    static func current() -> CGPoint? {
        guard let app = NSRunningApplication.current.bundleURL, app.pathExtension == "app" else { return nil }
        return center(for: app, primaryHeight: CGDisplayBounds(CGMainDisplayID()).height, trusted: AXIsProcessTrusted()) {
            guard let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first else { return [] }
            // Share a single frame across the optional Dock queries on the hotkey path.
            let deadline = CACurrentMediaTime() + 1.0 / 60
            func canRead(_ element: AXUIElement) -> Bool {
                let remaining = deadline - CACurrentMediaTime()
                guard remaining > 0 else { return false }
                AXUIElementSetMessagingTimeout(element, Float(remaining))
                return true
            }
            func children(_ parent: AXUIElement, _ key: String) -> [AXUIElement] {
                guard canRead(parent) else { return [] }
                var value: CFTypeRef?
                AXUIElementCopyAttributeValue(parent, key as CFString, &value)
                return value as? [AXUIElement] ?? []
            }
            let lists = children(AXUIElementCreateApplication(dock.processIdentifier), kAXChildrenAttribute)
            let attributes = [kAXSubroleAttribute, kAXURLAttribute, kAXPositionAttribute, kAXSizeAttribute] as CFArray
            var tiles: [(URL, CGRect)] = []
            for item in lists.flatMap({ children($0, kAXVisibleChildrenAttribute) }) {
                var result: CFArray?
                guard canRead(item), AXUIElementCopyMultipleAttributeValues(item, attributes, [], &result) == .success,
                      let values = result as? [AnyObject] else { return [] }
                if let match = tile(values) { tiles.append(match) }
            }
            return tiles
        }
    }
}

struct FlightPath {
    private let dock: CGRect
    private let launcher: CGRect
    var bounds: CGRect { dock.union(launcher).insetBy(dx: -2, dy: -2).integral }

    init(launcher: CGRect, screen: CGRect, visible: CGRect, dockIcon: () -> CGPoint? = { nil }) {
        self.launcher = launcher
        let left = visible.minX - screen.minX
        let right = screen.maxX - visible.maxX
        let bottom = visible.minY - screen.minY
        let anchor: CGPoint
        if max(left, right, bottom) > 0, let icon = dockIcon(), screen.contains(icon),
           icon.x < visible.minX || icon.x > visible.maxX || icon.y < visible.minY {
            anchor = icon
        } else if max(left, right) > bottom {
            anchor = CGPoint(x: left > right ? screen.minX + left / 2 : screen.maxX - right / 2, y: visible.midY)
        } else {
            anchor = CGPoint(x: visible.midX, y: screen.minY + max(16, bottom / 2))
        }
        dock = CGRect(x: anchor.x - 28, y: anchor.y - 16, width: 56, height: 32)
    }

    func frame(at progress: CGFloat) -> CGRect {
        CGRect(
            x: dock.minX + (launcher.minX - dock.minX) * progress,
            y: dock.minY + (launcher.minY - dock.minY) * progress,
            width: dock.width + (launcher.width - dock.width) * progress,
            height: dock.height + (launcher.height - dock.height) * progress
        )
    }
}

struct FlightSpring {
    var show: Bool
    private(set) var progress: CGFloat
    private var velocity: CGFloat = 0
    var target: CGFloat { show ? 1 : 0 }

    init(show: Bool) {
        self.show = show
        progress = show ? 0 : 1
    }

    mutating func advance(by dt: TimeInterval) {
        // Closed-form critical damping preserves velocity across a mid-flight reversal.
        let omega = 25.0
        let offset = progress - target
        let impulse = velocity + omega * offset
        let decay = exp(-omega * dt)
        progress = target + (offset + impulse * dt) * decay
        velocity = (velocity - omega * impulse * dt) * decay
        if abs(progress - target) < 0.002 && abs(velocity) < 0.05 {
            progress = target
            velocity = 0
        }
    }
}

@MainActor
final class FlightBlurOverlayPanel: NSPanel {
    let metalLayer = CAMetalLayer()

    init(allowScreenRecording: Bool = false) {
        super.init(contentRect: CGRect(x: 0, y: 0, width: 1, height: 1),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        ignoresMouseEvents = true
        isOpaque = false
        hasShadow = false
        backgroundColor = .clear
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = allowScreenRecording ? .readOnly : .none
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        metalLayer.isOpaque = false
        metalLayer.pixelFormat = .bgra8Unorm
        contentView?.layer = metalLayer
        contentView?.wantsLayer = true
    }

    func prepare(path: FlightPath, device: any MTLDevice, scale: CGFloat) {
        setFrame(path.bounds, display: false)
        metalLayer.device = device
        metalLayer.contentsScale = scale
        metalLayer.drawableSize = CGSize(width: frame.width * scale, height: frame.height * scale)
    }

    func pixels(_ rect: CGRect) -> SIMD4<Float> {
        let scale = metalLayer.contentsScale
        return SIMD4(Float((rect.minX - frame.minX) * scale), Float((frame.maxY - rect.maxY) * scale),
                     Float(rect.width * scale), Float(rect.height * scale))
    }
}

@MainActor
final class DockFlightRenderer {
    private let pipeline: any MTLRenderPipelineState
    private let queue: any MTLCommandQueue

    init(device: any MTLDevice) throws {
        var url = Bundle.main.url(forResource: "DockMotionBlur", withExtension: "metal")
        #if !SKYPILOT_PORTABLE
        if url == nil, Bundle.main.bundleURL.pathExtension != "app" {
            // The SwiftPM test runner doesn't have the packaged app's Resources directory.
            url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().appending(path: "Resources/DockMotionBlur.metal")
        }
        #endif
        guard let url else { throw CocoaError(.fileNoSuchFile) }
        let source = try String(contentsOf: url, encoding: .utf8)
        let library = try device.makeLibrary(source: source, options: nil)
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "dockVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "dockShutter")
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        pipeline = try device.makeRenderPipelineState(descriptor: descriptor)
        guard let queue = device.makeCommandQueue() else { throw CocoaError(.coderInvalidValue) }
        self.queue = queue
    }

    func snapshot(_ launcher: LauncherPanel) -> (any MTLTexture)? {
        let view = launcher.glassView
        view.layoutSubtreeIfNeeded()
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        guard let snapshot = bitmap.cgImage else { return nil }
        let width = snapshot.width
        let height = snapshot.height
        // Normalize the AppKit bitmap to the blossom pipeline's premultiplied BGRA format.
        guard let pixels = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        ), let bytes = pixels.data else { return nil }
        pixels.draw(snapshot, in: CGRect(x: 0, y: 0, width: width, height: height))
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false
        )
        descriptor.usage = [.shaderRead, .renderTarget]
        descriptor.storageMode = .shared
        guard let image = queue.device.makeTexture(descriptor: descriptor),
              let command = queue.makeCommandBuffer() else { return nil }
        image.replace(region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0,
                      withBytes: bytes, bytesPerRow: pixels.bytesPerRow)

        // AppKit snapshots omit CAMetalLayer. Reuse the live blossom at its measured backing-pixel position.
        let orb = launcher.orbView
        let rect = view.convertToBacking(orb.convert(orb.bounds, to: view))
        let viewport = MTLViewport(originX: rect.minX, originY: Double(height) - rect.maxY,
                                   width: rect.width, height: rect.height, znear: 0, zfar: 1)
        orb.encodeFlightOrb(into: image, viewport: viewport, commandBuffer: command)
        command.commit()
        return image
    }

    func draw(
        image: any MTLTexture, into output: any MTLTexture,
        current: SIMD4<Float>, previous: SIMD4<Float>
    ) -> (any MTLCommandBuffer)? {
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = output
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
        pass.colorAttachments[0].storeAction = .store
        guard let command = queue.makeCommandBuffer(),
              let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { return nil }
        encoder.setRenderPipelineState(pipeline)
        encoder.setFragmentTexture(image, index: 0)
        var frames = (current, previous)
        encoder.setFragmentBytes(&frames, length: MemoryLayout.size(ofValue: frames), index: 0)
        // Limit fragment work to this frame's shutter footprint, keeping the full trajectory transparent.
        let x = max(0, Int(min(current.x, previous.x)) - 1)
        let y = max(0, Int(min(current.y, previous.y)) - 1)
        let right = min(output.width, Int(max(current.x + current.z, previous.x + previous.z)) + 2)
        let bottom = min(output.height, Int(max(current.y + current.w, previous.y + previous.w)) + 2)
        encoder.setScissorRect(MTLScissorRect(x: x, y: y, width: right - x, height: bottom - y))
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()
        return command
    }
}

@MainActor
final class ComposerFlightController: NSObject {
    private struct Flight {
        let path: FlightPath
        let image: any MTLTexture
        var motion: FlightSpring
        var lastTime: CFTimeInterval
    }

    let overlay: FlightBlurOverlayPanel
    private let launcher: LauncherPanel
    private lazy var renderer = MTLCreateSystemDefaultDevice().flatMap { try? DockFlightRenderer(device: $0) }
    private var flight: Flight?
    private var link: CADisplayLink?
    var onMotionInterrupted: ((Notification.Name) -> Void)?

    init(launcher: LauncherPanel, allowScreenRecording: Bool = false) {
        self.launcher = launcher
        self.overlay = FlightBlurOverlayPanel(allowScreenRecording: allowScreenRecording)
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(motionChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        center.addObserver(self, selector: #selector(motionChanged), name: NSWindow.didChangeOcclusionStateNotification, object: overlay)
        for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification] {
            NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(motionChanged), name: name, object: nil)
        }
    }

    @objc private func motionChanged(_ note: Notification) {
        if note.name == NSWindow.didChangeOcclusionStateNotification,
           flight == nil || overlay.occlusionState.contains(.visible) { return }
        interruptMotion(note.name)
    }

    func interruptMotion(_ name: Notification.Name) {
        launcher.restorePlacement(recenter: name == NSApplication.didChangeScreenParametersNotification)
        finish()
        onMotionInterrupted?(name)
    }

    func toggle() {
        if flight == nil && launcher.isVisible && launcher.glassForm == .orb {
            launcher.setGlassForm(launcher.preferredUnfoldedForm, focusEditor: true)
            return
        }
        setVisible(!(flight?.motion.show ?? launcher.isVisible))
    }

    func setVisible(_ show: Bool) {
        let inFlight = flight != nil
        if inFlight {
            flight?.motion.show = show
        } else if show != launcher.isVisible, !launcher.reduceMotion() {
            if show {
                launcher.prepareForSummon()
                launcher.positionAtTopCenter()
            }
            if let screen = launcher.screen ?? NSScreen.main, let image = renderer?.snapshot(launcher) {
                let path = FlightPath(launcher: launcher.frame, screen: screen.frame, visible: screen.visibleFrame,
                                      dockIcon: DockIcon.current)
                overlay.prepare(path: path, device: image.device, scale: screen.backingScaleFactor)
                flight = Flight(path: path, image: image, motion: FlightSpring(show: show), lastTime: CACurrentMediaTime())
                launcher.alphaValue = 0
                launcher.ignoresMouseEvents = true
                overlay.orderFrontRegardless()
                let link = overlay.displayLink(target: self, selector: #selector(tick))
                link.add(to: .main, forMode: .common)
                self.link = link
            }
        }

        if show {
            // Only the initial summon can request focus. A reversal preserves outside clicks and edits.
            launcher.showLauncher(focusPrompt: !inFlight, reposition: flight == nil)
        } else {
            launcher.hideLauncher()
        }
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard var flight else { return }
        let previous = flight.path.frame(at: flight.motion.progress)
        flight.motion.advance(by: link.targetTimestamp - flight.lastTime)
        flight.lastTime = link.targetTimestamp
        self.flight = flight
        let current = flight.path.frame(at: flight.motion.progress)
        guard flight.motion.progress != flight.motion.target,
              let drawable = overlay.metalLayer.nextDrawable(),
              let command = renderer?.draw(image: flight.image, into: drawable.texture,
                                           current: overlay.pixels(current), previous: overlay.pixels(previous))
        else {
            finish()
            return
        }
        command.present(drawable)
        command.commit()
    }

    func finish() {
        link?.invalidate()
        link = nil
        flight = nil
        overlay.orderOut(nil)
        launcher.alphaValue = 1
        launcher.ignoresMouseEvents = false
        // The summon already requested focus. A later outside click or menu takes precedence.
        launcher.onWindowVisibilityChanged?()
    }
}
