import AppKit
import Metal
import QuartzCore
import ServiceManagement
import Testing
import SkyPilotShortcut
@testable import SkyPilotApp

@Suite("Guided permissions, launcher hotkey and Dock flight")
@MainActor
struct PermissionGuideAndFlightTests {
    @Test("Settings detection uses the active process, never the localized window name")
    func settingsWindow() {
        let frame = CGRect(x: -1250, y: 110, width: 720, height: 570)
        let windows: [[String: Any]] = [
            ["kCGWindowOwnerPID": 33, "kCGWindowLayer": 0, "kCGWindowBounds": CGRect.zero.dictionaryRepresentation],
            ["kCGWindowOwnerPID": 41, "kCGWindowLayer": 10, "kCGWindowBounds": CGRect.zero.dictionaryRepresentation],
            ["kCGWindowOwnerPID": 41, "kCGWindowLayer": 0, "kCGWindowBounds": frame.dictionaryRepresentation]
        ]
        for id in ["com.apple.systempreferences", "com.apple.systemsettings", "dev.skypilot.mac"] {
            let result = PermissionGuideController.settingsFrame(
                windows: windows, frontmostPID: 41, primaryHeight: 900, bundleID: { _ in id }
            )
            #expect(result == (id == "dev.skypilot.mac" ? nil : CGRect(x: -1250, y: 220, width: 720, height: 570)))
        }
        #expect(PermissionGuideController.settingsFrame(
            windows: windows, frontmostPID: 99, primaryHeight: 900, bundleID: { _ in "com.apple.systemsettings" }
        ) == nil)
    }

    @Test("A moving Settings window switches sides and stays on the intersecting screen")
    func settingsLayout() throws {
        let left = CGRect(x: -1440, y: -200, width: 1440, height: 900)
        let right = CGRect(x: 0, y: 0, width: 1760, height: 900)
        for screen in [left, right] {
            for nearRight in [false, true] {
                let settings = CGRect(
                    x: nearRight ? screen.maxX - 710 : screen.minX + 10, y: screen.maxY - 300, width: 700, height: 540
                )
                let layout = try #require(PermissionGuideController.layout(settings: settings, screens: [left, right]))
                #expect(screen.contains(layout.card))
                #expect(screen.contains(layout.arrow))
                #expect(layout.pointsRight == nearRight)
                #expect(!layout.card.intersects(settings))
                #expect(!layout.arrow.intersects(layout.card))
            }
        }
        #expect(PermissionGuideController.layout(settings: left, screens: []) == nil)
    }

    @Test("A dismissed Screen Recording request stays silent until an explicit retry")
    func screenPermissionRetry() {
        var state = PermissionGuideState()
        #expect(state.request(screen: false, accessibility: true) == .guide(.screenRecording))
        state.dismiss()
        #expect(state.observe(screen: false, accessibility: true) == nil)
        #expect(state.pending == nil)
        #expect(state.request(screen: false, accessibility: true) == .guide(.screenRecording))
    }

    @Test("The companion requests recording even if Accessibility has not been granted")
    func companionRequestsRecordingFirst() {
        var state = PermissionGuideState()
        #expect(state.request(screen: false, accessibility: false, screenFirst: true) == .guide(.screenRecording))
        #expect(state.observe(screen: false, accessibility: true) == nil)
        #expect(state.observe(screen: true, accessibility: false) == .restart)
        var restarted = PermissionGuideState()
        #expect(restarted.request(screen: true, accessibility: false, screenFirst: true) == .guide(.accessibility))
        #expect(restarted.observe(screen: true, accessibility: true) == .dismiss)
        #expect(restarted.request(screen: true, accessibility: true, screenFirst: true) == nil)
    }

    @Test("Passive permission checks never show the guide and restart only once after a missing screen grant")
    func passivePermissions() {
        var state = PermissionGuideState()
        #expect(state.observe(screen: false, accessibility: false) == nil)
        #expect(state.observe(screen: false, accessibility: true) == nil)
        #expect(state.pending == nil)
        #expect(state.observe(screen: true, accessibility: true) == .restart)
        #expect(state.observe(screen: true, accessibility: true) == nil)

        var granted = PermissionGuideState()
        #expect(granted.observe(screen: true, accessibility: false) == nil)
        #expect(granted.observe(screen: true, accessibility: true) == nil)
    }

    @Test("Only an observed Screen Recording grant schedules one restart")
    func permissionTransitions() {
        var state = PermissionGuideState()
        #expect(state.request(screen: false, accessibility: false) == .guide(.accessibility))
        #expect(state.observe(screen: false, accessibility: false) == nil)
        #expect(state.observe(screen: false, accessibility: true) == .guide(.screenRecording))
        #expect(state.request(screen: false, accessibility: true) == .guide(.screenRecording))
        #expect(state.observe(screen: false, accessibility: true) == nil)
        #expect(state.observe(screen: true, accessibility: true) == .restart)
        #expect(state.observe(screen: true, accessibility: true) == nil)
        #expect(state.request(screen: true, accessibility: true) == nil)

        var granted = PermissionGuideState()
        #expect(granted.request(screen: true, accessibility: true) == nil)
        #expect(granted.request(screen: true, accessibility: false) == .guide(.accessibility))
        #expect(granted.observe(screen: true, accessibility: true) == .dismiss)
        #expect(granted.observe(screen: true, accessibility: true) == nil)

        var dismissed = PermissionGuideState()
        _ = dismissed.request(screen: false, accessibility: false)
        dismissed.dismiss()
        #expect(dismissed.observe(screen: false, accessibility: true) == nil)
        #expect(dismissed.observe(screen: true, accessibility: true) == .restart)
    }

    @Test("Silent relaunch waits for the original process and passes the path as an argument")
    func restart() throws {
        let script = PermissionGuideController.restartScript
        let wait = try #require(script.range(of: "kill -0"))
        let launch = try #require(script.range(of: #"/usr/bin/open -g -a "$APP_BUNDLE" --args --after-tcc-restart"#))
        #expect(wait.upperBound < launch.lowerBound)
        #expect(!script.contains(" -n "))
        #expect(!SkyPilotAppDelegate.showsLauncherOnStartup(arguments: ["--after-tcc-restart"]))
        #expect(SkyPilotAppDelegate.showsLauncherOnStartup(arguments: []))
    }

    @Test("A companion hands a new screen grant to its host exactly once")
    func companionRestart() {
        let guide = PermissionGuideController()
        var restarts = 0
        guide.onRestart = { restarts += 1 }
        guide.observePermissions(screen: false, accessibility: true)
        #expect(restarts == 0)
        guide.observePermissions(screen: true, accessibility: true)
        guide.observePermissions(screen: true, accessibility: true)
        #expect(restarts == 1)
    }

    @Test("practiceWithoutReset follows a grant across restart, can be skipped and reopens locally")
    func practiceWithoutReset() throws {
        let suite = "skypilot.practice.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("kept", forKey: "model")
        defaults.set("fixture", forKey: "key")
        let first = PermissionGuideController(userDefaults: defaults)
        defer { first.shutdown() }
        first.offerPractice(after: .guide(.screenRecording), screen: false, accessibility: false)
        first.offerPractice(after: .restart, screen: true, accessibility: true)
        #expect(!first.practice.isVisible)

        let guide = PermissionGuideController(userDefaults: defaults)
        defer { guide.shutdown() }
        let card = guide.practice
        guide.offerPractice(after: .guide(.accessibility), screen: true, accessibility: false)
        #expect(!card.isVisible)
        guide.observePermissions(screen: true, accessibility: true)
        #expect(card.isVisible && !card.canBecomeKey)
        #expect(card.heading.stringValue.contains("1/3"))
        func click(_ button: NSButton) { _ = button.sendAction(button.action, to: button.target) }
        click(card.skip)
        #expect(!card.isVisible)
        guide.observePermissions(screen: true, accessibility: true, requested: true)
        #expect(!card.isVisible)
        let before = defaults.persistentDomain(forName: suite) as NSDictionary?
        for triangle in [false, true] {
            guide.requestPractice(screen: true, accessibility: true)
            #expect(card.isVisible && card.heading.stringValue.contains("1/3"))
            click(card.primary)
            #expect(card.heading.stringValue.contains("2/3") && !card.alternate.isHidden)
            click(triangle ? card.alternate : card.primary)
            #expect(card.heading.stringValue.contains("3/3") && card.alternate.isHidden)
            #expect(card.instruction.stringValue.contains(triangle ? "▲" : "●"))
            click(card.primary)
            #expect(!card.isVisible)
        }
        #expect(defaults.persistentDomain(forName: suite) as NSDictionary? == before)
        #expect(defaults.string(forKey: "model") == "kept" && defaults.string(forKey: "key") == "fixture")
    }

    @Test("practiceWithoutReset leaves existing authorized users alone and offers a menu entry")
    func practiceWithoutResetExisting() async throws {
        let suite = "skypilot.existing.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let coordinator = SessionCoordinator(voiceEngine: MockVoiceAudioController(), userDefaults: defaults, installHardwareEventTap: false)
        let guide = coordinator.permissionGuide
        guide.observePermissions(screen: true, accessibility: true, requested: true)
        #expect(!guide.practice.isVisible)
        let menu = SkyPilotAppDelegate().buildStatusMenu(for: coordinator)
        #expect(menu.item(withTitle: LauncherPresentation.label("入门练习…", "Practice using SkyPilot…")) != nil)
        await coordinator.shutdown()
    }

    @Test("Standalone gateway selection remains available")
    func standaloneEndpoint() async {
        let coordinator = SessionCoordinator(voiceEngine: MockVoiceAudioController(), installHardwareEventTap: false)
        let gateway = URL(string: "ws://localhost:9000/v1/session")!
        coordinator.configureGatewayURL(gateway)
        #expect(coordinator.gatewayURL == gateway)
        let menu = SkyPilotAppDelegate().buildStatusMenu(for: coordinator)
        #expect(menu.item(withTitle: "Configure Gateway URL…") != nil)
        await coordinator.shutdown()
    }

    @Test("The application menu offers Command-Q to quit SkyPilot")
    func mainMenuQuit() throws {
        let menu = SkyPilotAppDelegate().buildMainMenu()
        let quit = try #require(menu.items.first?.submenu?.item(withTitle: "Quit SkyPilot"))
        #expect(quit.action == #selector(NSApplication.terminate(_:)))
        #expect(quit.keyEquivalent == "q")
        #expect(quit.keyEquivalentModifierMask == .command)
    }

    @Test("The actual guide, drag row and independent Metal surface are capture exclusions")
    func companionWindows() async throws {
        let coordinator = SessionCoordinator(voiceEngine: MockVoiceAudioController(), installHardwareEventTap: false)
        let card = coordinator.permissionGuide.accessory
        let arrow = coordinator.permissionGuide.arrow
        let overlay = coordinator.composerFlight.overlay
        let ids = coordinator.currentExcludedWindowIDs()
        for panel in [card, arrow, overlay, coordinator.permissionGuide.practice] as [NSPanel] {
            #expect(panel.styleMask.contains(.nonactivatingPanel))
            #expect(panel.sharingType == .none)
            #expect(!panel.canBecomeKey)
            #expect(ids.contains(CGWindowID(panel.windowNumber)))
        }
        #expect(arrow.ignoresMouseEvents && overlay.ignoresMouseEvents)
        #expect(overlay.contentView?.layer is CAMetalLayer)
        #expect(card.row.applicationBundleURL == Bundle.main.bundleURL)
        #expect(card.row.draggingItem.item is NSURL)
        await coordinator.shutdown()
    }

    @Test("flightAndFocus lands on the current application tile away from the center of the Dock")
    func flightAndFocus() throws {
        let screen = CGRect(x: -1440, y: 200, width: 1440, height: 900)
        let visible = CGRect(x: -1440, y: 260, width: 1440, height: 816)
        let launcher = CGRect(x: -980, y: 992, width: 556, height: 68)
        let icon = CGPoint(x: -1032, y: 231)
        let app = URL(fileURLWithPath: "/Applications/SkyPilot.app")
        var origin = CGPoint(x: -1053, y: 648), size = CGSize(width: 42, height: 42)
        let role = kAXApplicationDockItemSubrole as NSString
        let position = try #require(AXValueCreate(.cgPoint, &origin))
        let dimensions = try #require(AXValueCreate(.cgSize, &size))
        let values = [role, app as NSURL, position, dimensions] as CFArray
        let tile = try #require(DockIcon.tile(values as [AnyObject]))
        #expect(DockIcon.tile([kAXMinimizedWindowDockItemSubrole as NSString, app as NSURL, position, dimensions]) == nil)
        #expect(DockIcon.tile([role, app as NSURL, NSNull(), dimensions]) == nil)
        let path = FlightPath(launcher: launcher, screen: screen, visible: visible) {
            DockIcon.center(for: app, primaryHeight: 900, trusted: true) {
                [(URL(fileURLWithPath: "/Other/SkyPilot.app"), CGRect(x: -800, y: 648, width: 42, height: 42)),
                 tile]
            }
        }
        #expect(path.frame(at: 0).midX == icon.x)
        #expect(path.frame(at: 0).midY == icon.y)
        #expect(path.frame(at: 1) == launcher)
    }

    @Test("flightAndFocus keeps the existing edge fallback for hidden, inaccessible or ambiguous tiles")
    func flightAndFocusFallback() {
        let screen = CGRect(x: 0, y: -900, width: 1440, height: 900)
        let launcher = CGRect(x: 360, y: -200, width: 556, height: 68)
        let app = URL(fileURLWithPath: "/Applications/SkyPilot.app")
        for edge in ["left", "right", "bottom", "hidden"] {
            let side = edge == "left" || edge == "right"
            let visible = CGRect(x: edge == "left" ? 60 : 0, y: edge == "bottom" ? -840 : -900,
                                 width: side ? 1380 : 1440, height: edge == "bottom" ? 816 : 876)
            let fallback = FlightPath(launcher: launcher, screen: screen, visible: visible)
            let point = CGPoint(x: side ? (edge == "left" ? 30 : 1410) : 1100, y: side ? -584 : -870)
            let tile = CGRect(x: point.x - 21, y: 900 - point.y - 21, width: 42, height: 42)
            for mode in ["exact", "denied", "absent", "duplicate", "other screen", "same name", "outside dock"] {
                var requests = 0
                let path = FlightPath(launcher: launcher, screen: screen, visible: visible) {
                    DockIcon.center(for: app, primaryHeight: 900, trusted: mode != "denied") {
                        requests += 1
                        switch mode {
                        case "absent": return []
                        case "duplicate": return [(app, tile), (app, tile.offsetBy(dx: 3, dy: 3))]
                        case "other screen": return [(app, tile.offsetBy(dx: -1440, dy: 0))]
                        case "same name": return [(URL(fileURLWithPath: "/Other/SkyPilot.app"), tile)]
                        case "outside dock": return [(app, CGRect(x: 200, y: 1200, width: 42, height: 42))]
                        default: return [(app, tile)]
                        }
                    }
                }
                #expect(requests == (mode == "denied" || edge == "hidden" ? 0 : 1))
                let origin = path.frame(at: 0)
                if mode == "exact" && edge != "hidden" {
                    #expect(CGPoint(x: origin.midX, y: origin.midY) == point)
                } else {
                    #expect(origin == fallback.frame(at: 0))
                }
                #expect(path.frame(at: 1) == launcher)
            }
        }
    }

    @Test("A critically damped flight reverses in place, without escaping the trajectory panel")
    func flightGeometry() {
        let screen = CGRect(x: -1440, y: 200, width: 1440, height: 900)
        let launcher = CGRect(x: -980, y: 992, width: 556, height: 68)
        for (left, right, bottom) in [(60.0, 0.0, 0.0), (0.0, 60.0, 0.0), (0.0, 0.0, 60.0), (0.0, 0.0, 0.0)] {
            let usable = CGRect(x: screen.minX + left, y: screen.minY + bottom,
                                width: screen.width - left - right, height: screen.height - bottom - 24)
            let path = FlightPath(launcher: launcher, screen: screen, visible: usable)
            let dock = path.frame(at: 0)
            #expect(path.frame(at: 1) == launcher)
            #expect(path.bounds.height > launcher.height * 2)
            if left > 0 { #expect(dock.midX < usable.minX) }
            if right > 0 { #expect(dock.midX > usable.maxX) }
            if left + right == 0 { #expect(dock.midY <= usable.minY + dock.height / 2) }
            var motion = FlightSpring(show: true)
            for frame in 0..<90 {
                #expect(path.bounds.contains(path.frame(at: motion.progress)))
                if frame == 6 || frame == 13 {
                    let position = motion.progress
                    motion.show.toggle()
                    #expect(motion.progress == position)
                }
                motion.advance(by: 1.0 / 120)
            }
            #expect(motion.progress == 1)
            motion.show = false
            motion.advance(by: 1)
            #expect(motion.progress == 0)
        }
    }

    @Test func reversedFlightNeverStealsFocus() {
        let panel = LauncherPanel()
        defer { panel.close() }
        let controller = ComposerFlightController(launcher: panel)
        let visible = CGRect(x: -1400, y: 80, width: 1200, height: 810)
        panel.screenAreas = { [.init(displayID: 42, frame: visible, visibleFrame: visible)] }
        panel.makeFirstResponder(panel.replyTextView)
        var motion = FlightSpring(show: true)
        motion.advance(by: 0.055)
        for show in [false, true] {
            let previous = motion.progress
            motion.show = show
            #expect(previous == motion.progress)
            motion.advance(by: 0.001)
            #expect(motion.progress > previous)
        }
        panel.alphaValue = 0
        panel.ignoresMouseEvents = true
        controller.interruptMotion(NSApplication.didChangeScreenParametersNotification)
        #expect(visible.contains(panel.frame))
        #expect(panel.alphaValue == 1 && !panel.ignoresMouseEvents)
        #expect(panel.firstResponder === panel.replyTextView)
        #expect(!panel.isKeyWindow && !panel.isVisible)
        #expect(controller.overlay.ignoresMouseEvents)
    }

    @Test func emergencyStopAndDisplayChangeInterruptOnlyVisualReturn() async throws {
        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:8787")!,
            voiceEngine: MockVoiceAudioController(), actionExecutor: MockDesktopActionExecutor(),
            screenCapturer: MockScreenCapturer(), userDefaults: UserDefaults(suiteName: UUID().uuidString)!,
            installHardwareEventTap: false
        )
        let panel = coordinator.cursorPanel
        let point = CGPoint(x: 210, y: 230)
        for stop in [true, false] {
            panel.updateCursor(cgPoint: point, angleDegrees: 12, isPressed: false, primaryScreenHeight: 900)
            panel.returnCursor(to: CGPoint(x: 390, y: 700), in: CGRect(x: 0, y: 0, width: 1440, height: 900), reduceMotion: false)
            let layers = try #require(panel.contentView?.layer?.sublayers)
            #expect(layers.contains { $0.animation(forKey: "cursorReturn") != nil })
            if stop {
                coordinator.emergencyStop()
            } else {
                coordinator.composerFlight.interruptMotion(NSApplication.didChangeScreenParametersNotification)
            }
            #expect(layers.allSatisfy { $0.animation(forKey: "cursorReturn") == nil })
            #expect(panel.currentCursorCGPoint == point)
            #expect(!panel.isVisible && panel.ignoresMouseEvents)
        }
        await coordinator.shutdown()
    }

    @Test("The flight image retains the Metal blossom even when the live launcher is hidden")
    func capturedBlossom() throws {
        guard let device = MTLCreateSystemDefaultDevice() else { return }
        let renderer = try DockFlightRenderer(device: device)
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.hideLauncher()
        for size in [LauncherPanel.defaultPanelSize, CGSize(width: 820, height: 148)] {
            panel.setFrame(CGRect(origin: .zero, size: size), display: false)
            let image = try #require(renderer.snapshot(panel))
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(
                pixelFormat: .bgra8Unorm, width: image.width, height: image.height, mipmapped: false
            )
            descriptor.storageMode = .shared
            descriptor.usage = .renderTarget
            let output = try #require(device.makeTexture(descriptor: descriptor))
            let rect = SIMD4<Float>(0, 0, Float(image.width), Float(image.height))
            let command = try #require(renderer.draw(image: image, into: output, current: rect, previous: rect))
            command.commit()
            command.waitUntilCompleted()
            let orb = panel.orbView.convert(panel.orbView.bounds, to: panel.glassView)
            let x = Int(orb.midX * CGFloat(image.width) / size.width)
            let y = Int((size.height - orb.midY) * CGFloat(image.height) / size.height)
            var pixel: [UInt8] = [0, 0, 0, 0]
            output.getBytes(&pixel, bytesPerRow: 4, from: MTLRegionMake2D(x, y, 1, 1), mipmapLevel: 0)
            #expect(pixel[0] > 150)
            #expect(pixel[1] > 80)
            output.getBytes(&pixel, bytesPerRow: 4, from: MTLRegionMake2D(image.width / 2, 6, 1, 1), mipmapLevel: 0)
            #expect(pixel[3] > 180)
            #expect(pixel[2] < 90)
            #expect(panel.orbView.isDisplayLinkPaused)
        }
    }

    @Test("The actual Metal shutter integrates 21 quadratic samples and preserves 12.5% of the center")
    func dockShutter() throws {
        guard let device = MTLCreateSystemDefaultDevice() else { return }
        let renderer = try DockFlightRenderer(device: device)
        func texture(width: Int) throws -> any MTLTexture {
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(
                pixelFormat: .bgra8Unorm, width: width, height: 1, mipmapped: false
            )
            descriptor.storageMode = .shared
            descriptor.usage = [.shaderRead, .renderTarget]
            return try #require(device.makeTexture(descriptor: descriptor))
        }
        let source = try texture(width: 1)
        var pixel = UInt32.max
        source.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &pixel, bytesPerRow: 4)
        let output = try texture(width: 21)
        let command = try #require(renderer.draw(
            image: source, into: output, current: [20, 0, 1, 1], previous: [0, 0, 1, 1]
        ))
        command.commit()
        command.waitUntilCompleted()
        #expect(command.status == .completed)
        var pixels = [UInt8](repeating: 0, count: 84)
        output.getBytes(&pixels, bytesPerRow: 84, from: MTLRegionMake2D(0, 0, 21, 1), mipmapLevel: 0)
        let total = Double((0...20).map { $0 * $0 }.reduce(0, +))
        for i in 0...20 {
            let expected = 0.875 * Double(i * i) / total + (i == 20 ? 0.125 : 0)
            #expect(abs(Double(pixels[4 * i + 3]) / 255 - expected) <= 1.0 / 255)
        }
    }
}

@Suite("SkyPilotHelper packaging")
struct HelperPackagingTests {
    @Test("Bound, own-app LaunchAgent, LSUIElement helper and sandbox entitlement")
    func helperResources() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appending(path: "Resources")
        func load(_ filename: String) throws -> [String: Any] {
            let data = try Data(contentsOf: root.appending(path: filename))
            return try #require(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        }

        let app = try load("Info.plist")
        #expect(app["LSMultipleInstancesProhibited"] as? Bool == true)
        #expect(app["LSUIElement"] as? Bool != true)
        let icon = try #require(app["CFBundleIconFile"] as? String)
        #expect(NSImage(contentsOf: root.appending(path: icon))?.isValid == true)
        let agent = try load("SkyPilotHelper.plist")
        #expect(agent["Label"] as? String == "dev.skypilot.helper")
        #expect(agent["BundleProgram"] as? String == "Contents/SharedSupport/SkyPilotHelper.app/Contents/MacOS/SkyPilotHelper")
        #expect((agent["MachServices"] as? [String: Bool])?["dev.skypilot.helper"] == true)
        let info = try load("SkyPilotHelper-Info.plist")
        #expect(info["CFBundleIdentifier"] as? String == "dev.skypilot.helper")
        #expect(info["LSUIElement"] as? Bool == true)
        let entitlements = try load("SkyPilotHelper.entitlements")
        #expect(entitlements["com.apple.security.app-sandbox"] as? Bool == true)
    }
}

@Suite("Hotkey ownership")
@MainActor
struct HotKeyOwnershipTests {
    @Test("flightAndFocus hides immediately with reduced motion and releases both companion shortcuts on exit")
    func flightAndFocusReducedMotion() {
        let panel = LauncherPanel()
        defer { panel.close() }
        panel.reduceMotion = { true }
        panel.promptText = "保留草稿"
        panel.setFrameOrigin(CGPoint(x: -12000, y: -12000))
        panel.showLauncher(focusPrompt: false, reposition: false)
        let controller = ComposerFlightController(launcher: panel)
        let monitor = GlobalHotKeyMonitor(register: { _, _ in {} })
        var stops = 0
        monitor.start(onToggleLauncher: { controller.toggle() }, onEmergencyStop: { stops += 1 }, helperOwnsToggle: true)
        let connection = ShortcutConnection(hotKeys: monitor, notifications: NotificationCenter())
        connection.updateCompanionToggle([SkyPilotMain.companionBundleID])
        let signature = GlobalHotKeyMonitor.hotKeySignature
        #expect(panel.isVisible && !panel.isKeyWindow)
        #expect(monitor.dispatchHotKey(signature: signature, id: 1))
        #expect(!panel.isVisible && !controller.overlay.isVisible)
        #expect(panel.alphaValue == 1 && !panel.ignoresMouseEvents)
        #expect(monitor.dispatchHotKey(signature: signature, id: 2))
        #expect(stops == 1 && panel.promptText == "保留草稿")
        connection.stop()
        #expect(!monitor.dispatchHotKey(signature: signature, id: 1))
        #expect(!monitor.dispatchHotKey(signature: signature, id: 2))
        #expect(!panel.isVisible && stops == 1)
    }

    @Test("A standalone launch racing the companion release recovers Option+Space without disturbing emergency stop")
    func delayedCompanionRelease() {
        let notifications = NotificationCenter()
        var owner: String?
        var stops = 0
        func monitor(_ name: String) -> GlobalHotKeyMonitor {
            let monitor = GlobalHotKeyMonitor(register: { id, _ in
                if id == GlobalHotKeyMonitor.emergencyStopHotKeyID { return {} }
                guard owner == nil else { return nil }
                owner = name
                return { owner = nil }
            })
            monitor.start(onToggleLauncher: {}, onEmergencyStop: { stops += 1 }, helperOwnsToggle: true)
            return monitor
        }
        let first = monitor("companion")
        let second = monitor("standalone")
        let companion = ShortcutConnection(hotKeys: first, notifications: notifications)
        let standalone = ShortcutConnection(hotKeys: second, notifications: notifications)
        companion.updateCompanionToggle([])
        standalone.setHelperOwnsToggle(false)
        #expect(owner == "companion")
        companion.updateCompanionToggle([SkyPilotMain.expectedBundleID])
        #expect(owner == "standalone")
        for monitor in [first, second] {
            #expect(monitor.dispatchHotKey(signature: GlobalHotKeyMonitor.hotKeySignature, id: 2))
        }
        #expect(stops == 2)
        standalone.setHelperOwnsToggle(true)
        companion.updateCompanionToggle([])
        companion.updateCompanionToggle([SkyPilotShortcut.serviceName])
        #expect(owner == nil)
        companion.updateCompanionToggle([])
        standalone.setHelperOwnsToggle(false)
        companion.stop()
        #expect(owner == "standalone")
        standalone.stop()
        #expect(owner == nil)
    }

    @Test("A companion yields Option+Space to either standalone process and reclaims it after both exit")
    func companionHotKey() {
        let companion = "com.agnesai.skypilot.companion"
        var registered = Set<UInt32>()
        let monitor = GlobalHotKeyMonitor(register: { id, _ in
            registered.insert(id)
            return { registered.remove(id) }
        })
        monitor.start(onToggleLauncher: {}, onEmergencyStop: {}, helperOwnsToggle: true)
        let connection = ShortcutConnection(hotKeys: monitor, notifications: NotificationCenter())
        for peer in ["dev.skypilot.mac", "dev.skypilot.helper"] {
            connection.updateCompanionToggle([peer, companion])
            #expect(registered == [2])
            connection.updateCompanionToggle([companion])
            #expect(registered == [1, 2])
        }
        connection.stop()
        #expect(registered.isEmpty)
    }

    @Test("Main yields only Option+Space and can take it back after helper loss")
    func ownership() {
        var registered = Set<UInt32>()
        let monitor = GlobalHotKeyMonitor(register: { id, _ in
            registered.insert(id)
            return { registered.remove(id) }
        })
        var toggles = 0
        var stops = 0
        monitor.start(onToggleLauncher: { toggles += 1 }, onEmergencyStop: { stops += 1 }, helperOwnsToggle: true)
        let signature = GlobalHotKeyMonitor.hotKeySignature
        #expect(registered == [2])
        #expect(!monitor.dispatchHotKey(signature: signature, id: 1))
        #expect(monitor.dispatchHotKey(signature: signature, id: 2))
        monitor.setHelperOwnsToggle(false)
        #expect(registered == [1, 2])
        #expect(monitor.dispatchHotKey(signature: signature, id: 1))
        monitor.setHelperOwnsToggle(true)
        #expect(registered == [2])
        #expect(!monitor.dispatchHotKey(signature: signature, id: 1))
        #expect(monitor.dispatchHotKey(signature: signature, id: 2))
        #expect(toggles == 1 && stops == 2)
        monitor.stop()
        #expect(registered.isEmpty)
    }

    @Test("Startup registers a missing or unregistered helper and respects pending approval")
    func helperRegistration() {
        #expect(ShortcutConnection.shouldRegister(.notFound))
        #expect(ShortcutConnection.shouldRegister(.notRegistered))
        #expect(!ShortcutConnection.shouldRegister(.requiresApproval))
        #expect(!ShortcutConnection.shouldRegister(.enabled))
    }

    @Test("Helper approval and KeepAlive replacement reconnect once in either event order")
    func helperPIDChanges() {
        var helper = HelperProcessWatch()
        #expect(helper.shouldReconnect(activePID: nil, connected: false) == false)
        #expect(helper.shouldReconnect(activePID: 19, connected: false) == true)
        #expect(helper.shouldReconnect(activePID: 19, connected: true) == false)
        #expect(helper.shouldReconnect(activePID: 21, connected: true) == false)
        #expect(helper.shouldReconnect(activePID: 21, connected: false) == true)
        #expect(helper.shouldReconnect(activePID: 21, connected: false) == false)
        #expect(helper.shouldReconnect(activePID: nil, connected: false) == false)
        #expect(helper.shouldReconnect(activePID: 22, connected: false) == true)
    }

    @Test("A successfully opened process can exit before attaching without swallowing the next cold press")
    func retiredLaunch() {
        var relay = ShortcutRelay()
        #expect(relay.press(connected: false) == .launch)
        relay.opened(pid: 43)
        #expect(relay.press(connected: false, isRunning: { $0 == 43 }) == .wait)
        #expect(relay.press(connected: false, isRunning: { _ in false }) == .launch)
        relay.opened(pid: 51)
        #expect(relay.attach() == 1)
        #expect(relay.press(connected: false) == .launch)
        relay.opened(pid: nil)
        #expect(relay.press(connected: false) == .launch)
    }

    @Test("Cold launch, repeat while starting and warm press each produce one toggle")
    func relay() {
        var relay = ShortcutRelay()
        #expect(relay.press(connected: false) == .launch)
        #expect(relay.press(connected: false) == .wait)
        #expect(relay.attach() == 2)
        #expect(relay.attach() == 0)
        #expect(relay.press(connected: true) == .toggle)
        #expect(relay.press(connected: false) == .launch)
        #expect(relay.attach() == 1)
        let coldLaunch = SkyPilotAppDelegate.showsLauncherOnStartup(arguments: [])
        let silent = SkyPilotAppDelegate.showsLauncherOnStartup(arguments: ["--after-tcc-restart"])
        #expect(ShortcutConnection.remainingToggles(0, launcherShownOnStartup: coldLaunch) == 0)
        #expect(ShortcutConnection.remainingToggles(1, launcherShownOnStartup: coldLaunch) == 0)
        #expect(ShortcutConnection.remainingToggles(2, launcherShownOnStartup: coldLaunch) == 1)
        #expect(ShortcutConnection.remainingToggles(1, launcherShownOnStartup: silent) == 1)
        #expect(ShortcutConnection.remainingToggles(2, launcherShownOnStartup: false) == 2)
    }
}
