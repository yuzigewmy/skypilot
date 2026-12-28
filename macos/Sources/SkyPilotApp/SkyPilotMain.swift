import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Metal
import SkyPilotCapture
import SkyPilotControl
import SkyPilotOverlay
import SkyPilotProtocol
import SkyPilotShortcut

@MainActor
final class SkyPilotAppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private static let startupRetryBackoffsMs: [Int] = [500, 1_500, 3_000]

    private var statusItem: NSStatusItem?
    private var coordinator: SessionCoordinator?
    private let companion: CompanionChannel?
    private let shortcut = ShortcutConnection()

    private var connectMenuItem: NSMenuItem?
    private var micMenuItem: NSMenuItem?
    private var systemAudioMenuItem: NSMenuItem?
    private var showInRecordingMenuItem: NSMenuItem?
    private var startupConnectTask: Task<Void, Never>?
    private var isTerminating = false

    init(companion: CompanionChannel? = nil) {
        self.companion = companion
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let companion else { return startSession() }
        startupConnectTask = Task { @MainActor in
            do {
                try await companion.authorizeDevice()
                try Task.checkCancellation()
                startSession()
            } catch {
                NSApp.terminate(nil)
            }
        }
    }

    private func startSession() {
        if let companion, !companion.canStart() {
            NSApp.terminate(nil)
            return
        }
        DesktopTextLayout.startObservingOnMain()
        _ = AXWindowInspector.refreshFrontmostAppSnapshotOnMain()

        let isWarmRestart = (companion?.afterRestart == true) || CommandLine.arguments.contains("--after-tcc-restart")
        if !isWarmRestart {
            // Keep screen-recording visibility strictly temporary across fresh app launches.
            UserDefaults.standard.removeObject(forKey: SessionCoordinator.showInScreenRecordingsDefaultsKey)
        }

        let sessionCoordinator: SessionCoordinator
        if let companion {
            sessionCoordinator = SessionCoordinator(companion: (companion.endpoint, companion.token))
            let restartCompanion: @MainActor () -> Void = {
                companion.requestRestart()
                NSApp.terminate(nil)
            }
            sessionCoordinator.permissionGuide.onRestart = restartCompanion
            sessionCoordinator.onRelaunchForWindowSharingRequired = restartCompanion
        } else {
            let localGateway = try? LocalGateway()
            sessionCoordinator = SessionCoordinator(
                gatewayURL: SessionCoordinator.resolveConfiguredGatewayURL(localURL: localGateway?.sessionURL)
            )
            sessionCoordinator.localGateway = localGateway
            sessionCoordinator.onRelaunchForWindowSharingRequired = {
                let app = Bundle.main.bundleURL
                guard app.pathExtension == "app" else { return }
                _ = try? Process.run(
                    URL(fileURLWithPath: "/bin/sh"),
                    arguments: ["-c", PermissionGuideController.restartScript, "SkyPilot", String(getpid()), app.path]
                )
                NSApp.terminate(nil)
            }
        }
        self.coordinator = sessionCoordinator

        setupStatusBarMenu()

        let visibleInRecordings = sessionCoordinator.isVisibleInScreenRecordings
        let showLauncher = visibleInRecordings
            || (companion.map { !$0.afterRestart } ?? Self.showsLauncherOnStartup(arguments: CommandLine.arguments))
        shortcut.start(coordinator: sessionCoordinator, launcherShownOnStartup: showLauncher)
        companion?.start(
            onFocus: { [weak sessionCoordinator] in
                NSApp.activate()
                sessionCoordinator?.showLauncher()
            },
            onStop: { NSApp.terminate(nil) }
        )
        guard !isTerminating else { return }
        if showLauncher { sessionCoordinator.showLauncher() }
        if showLauncher || (companion != nil && CGPreflightScreenCaptureAccess() && !AXIsProcessTrusted()) {
            sessionCoordinator.permissionGuide.request()
        } else if isWarmRestart {
            sessionCoordinator.permissionGuide.offerPractice(
                after: nil, screen: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted()
            )
        }

        if companion != nil || ProcessInfo.processInfo.environment["SKYPILOT_AUTO_CONNECT"] != "0" {
            startupConnectTask = Task { @MainActor [weak self, weak sessionCoordinator] in
                guard let self, let sessionCoordinator else { return }
                await self.connectWithStartupBackoff(coordinator: sessionCoordinator)
            }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        startupConnectTask?.cancel()
        startupConnectTask = nil
        shortcut.stop()
        coordinator?.permissionGuide.shutdown()
        guard !isTerminating else {
            return .terminateLater
        }
        guard let activeCoordinator = coordinator else {
            return .terminateNow
        }
        isTerminating = true
        self.coordinator = nil
        activeCoordinator.localGateway?.stop()

        var didReply = false
        let finishTermination: @MainActor () -> Void = {
            guard !didReply else { return }
            didReply = true
            sender.reply(toApplicationShouldTerminate: true)
        }

        Task { @MainActor in
            await activeCoordinator.shutdown()
            await activeCoordinator.localGateway?.waitForExit()
            finishTermination()
        }

        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(500), clock: .continuous)
            activeCoordinator.localGateway?.stop(force: true)
            finishTermination()
        }

        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        companion?.close()
        coordinator?.localGateway?.stop()
    }

    func buildMainMenu() -> NSMenu {
        let menu = NSMenu()
        let appMenu = NSMenu(title: "SkyPilot")
        appMenu.addItem(withTitle: "Quit SkyPilot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "SkyPilot", action: nil, keyEquivalent: "").submenu = appMenu

        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        menu.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = editMenu
        return menu
    }

    // MARK: - Menu Bar Status Item

    private func setupStatusBarMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.image = Self.makeAgnesMenuBarIcon()
            button.toolTip = "Agnes SkyPilot Co-Pilot"
        }

        if let coordinator {
            item.menu = buildStatusMenu(for: coordinator)
        } else {
            item.menu = buildStatusMenu()
        }
        self.statusItem = item
    }

    private static func makeAgnesMenuBarIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            let scale = min(rect.width, rect.height) / 64.0
            ctx.saveGState()
            ctx.scaleBy(x: scale, y: scale)
            NSColor.black.setFill()
            NSColor.black.setStroke()

            // 1. Top "i" intelligence beacon dot
            let dotRect = CGRect(x: 48.85 - 4.5, y: 10.15 - 4.5, width: 9.0, height: 9.0)
            ctx.fillEllipse(in: dotRect)

            // 2. Calligraphic sweeping diagonal stroke + bottom-left crescent swoosh
            let sweep = CGMutablePath()
            sweep.move(to: CGPoint(x: 46.2, y: 20.6))
            sweep.addQuadCurve(to: CGPoint(x: 20.2, y: 45.8), control: CGPoint(x: 35.6, y: 34.0))
            sweep.addQuadCurve(to: CGPoint(x: 7.4, y: 41.6), control: CGPoint(x: 12.2, y: 48.8))
            sweep.addQuadCurve(to: CGPoint(x: 22.8, y: 54.6), control: CGPoint(x: 9.2, y: 55.6))
            sweep.addQuadCurve(to: CGPoint(x: 51.0, y: 22.8), control: CGPoint(x: 39.8, y: 42.4))
            sweep.closeSubpath()
            ctx.addPath(sweep)
            ctx.fillPath()

            // 3. Anchored right stem
            ctx.setLineCap(.round)
            ctx.setLineWidth(4.0)
            ctx.move(to: CGPoint(x: 50.0, y: 22.2))
            ctx.addLine(to: CGPoint(x: 46.7, y: 53.6))
            ctx.strokePath()

            // 4. 4-point astral crossbar flare
            let bar = CGMutablePath()
            bar.move(to: CGPoint(x: 40.0, y: 43.1))
            bar.addQuadCurve(to: CGPoint(x: 56.2, y: 41.0), control: CGPoint(x: 47.6, y: 41.6))
            bar.addQuadCurve(to: CGPoint(x: 40.0, y: 43.1), control: CGPoint(x: 47.8, y: 47.2))
            bar.closeSubpath()
            ctx.addPath(bar)
            ctx.fillPath()

            ctx.restoreGState()
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Agnes SkyPilot"
        return image
    }

    func buildStatusMenu(for targetCoordinator: SessionCoordinator? = nil) -> NSMenu {
        if let targetCoordinator {
            self.coordinator = targetCoordinator
        }

        let menu = NSMenu(title: "SkyPilot")
        menu.delegate = self

        let toggleLauncherItem = NSMenuItem(
            title: "Toggle Launcher",
            action: #selector(handleToggleLauncher),
            keyEquivalent: coordinator?.isCompanion == true ? "" : " "
        )
        toggleLauncherItem.keyEquivalentModifierMask = [.option]
        toggleLauncherItem.target = self
        menu.addItem(toggleLauncherItem)

        let connectItem = NSMenuItem(
            title: "Connect to Gateway",
            action: #selector(handleToggleConnection),
            keyEquivalent: ""
        )
        connectItem.target = self
        menu.addItem(connectItem)
        self.connectMenuItem = connectItem

        let micItem = NSMenuItem(
            title: "Start Microphone",
            action: #selector(handleToggleMicrophone),
            keyEquivalent: ""
        )
        micItem.target = self
        menu.addItem(micItem)
        self.micMenuItem = micItem

        let systemAudioItem = NSMenuItem(
            title: "Include Computer Audio",
            action: #selector(handleToggleSystemAudio),
            keyEquivalent: ""
        )
        systemAudioItem.target = self
        systemAudioItem.state = (coordinator?.isSystemAudioEnabled == true) ? .on : .off
        menu.addItem(systemAudioItem)
        self.systemAudioMenuItem = systemAudioItem

        let showInRecordingItem = NSMenuItem(
            title: "Show in Screen Recordings",
            action: #selector(handleToggleScreenRecordingVisibility),
            keyEquivalent: ""
        )
        showInRecordingItem.target = self
        showInRecordingItem.state = (coordinator?.isVisibleInScreenRecordings == true) ? .on : .off
        menu.addItem(showInRecordingItem)
        self.showInRecordingMenuItem = showInRecordingItem

        menu.addItem(.separator())

        let clearItem = NSMenuItem(
            title: "Clear Screen Annotations",
            action: #selector(handleClearAnnotations),
            keyEquivalent: ""
        )
        clearItem.target = self
        menu.addItem(clearItem)

        let stopItem = NSMenuItem(
            title: "Emergency Stop",
            action: #selector(handleEmergencyStop),
            keyEquivalent: "."
        )
        stopItem.keyEquivalentModifierMask = [.command, .shift]
        stopItem.target = self
        menu.addItem(stopItem)

        if coordinator?.isCompanion != true {
            let gatewayURLItem = NSMenuItem(
                title: "Configure Gateway URL…",
                action: #selector(handleConfigureGatewayURL),
                keyEquivalent: ","
            )
            gatewayURLItem.keyEquivalentModifierMask = [.command]
            gatewayURLItem.target = self
            menu.addItem(gatewayURLItem)
        }

        let permissionsItem = NSMenuItem(
            title: "Request macOS Permissions…",
            action: #selector(handleRequestPermissions),
            keyEquivalent: ""
        )
        permissionsItem.target = self
        menu.addItem(permissionsItem)

        let practice = NSMenuItem(
            title: LauncherPresentation.label("入门练习…", "Practice using SkyPilot…"),
            action: #selector(handlePractice), keyEquivalent: ""
        )
        practice.target = self
        menu.addItem(practice)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "Quit SkyPilot",
            action: #selector(handleQuit),
            keyEquivalent: "q"
        )
        quitItem.keyEquivalentModifierMask = [.command]
        quitItem.target = self
        menu.addItem(quitItem)

        refreshMenuTitles()
        return menu
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        refreshMenuTitles()
    }

    private func refreshMenuTitles() {
        guard let coordinator else { return }
        let activeOrConnected = coordinator.isConnected || coordinator.hasActiveSession
        connectMenuItem?.title = activeOrConnected ? "Disconnect Gateway" : "Connect to Gateway"
        micMenuItem?.title = coordinator.isMicrophoneActive ? "Mute Microphone" : "Start Microphone"
        systemAudioMenuItem?.state = coordinator.isSystemAudioEnabled ? .on : .off
        showInRecordingMenuItem?.state = coordinator.isVisibleInScreenRecordings ? .on : .off
    }

    private func connectWithStartupBackoff(coordinator: SessionCoordinator) async {
        for attempt in 0...Self.startupRetryBackoffsMs.count {
            guard !Task.isCancelled, !isTerminating else { return }
            do {
                try await coordinator.startSession()
                refreshMenuTitles()
                return
            } catch {
                refreshMenuTitles()
                guard attempt < Self.startupRetryBackoffsMs.count,
                      Self.isTransientGatewayBootError(error)
                else {
                    return
                }
                let delayMs = Self.startupRetryBackoffsMs[attempt]
                try? await Task.sleep(for: .milliseconds(delayMs), clock: .continuous)
            }
        }
    }

    private static func isTransientGatewayBootError(_ error: any Error) -> Bool {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            switch nsError.code {
            case NSURLErrorCannotConnectToHost,
                 NSURLErrorNetworkConnectionLost,
                 NSURLErrorTimedOut:
                return true
            default:
                break
            }
        }
        if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ECONNREFUSED) {
            return true
        }
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError,
           underlying.domain == NSPOSIXErrorDomain && underlying.code == Int(ECONNREFUSED) {
            return true
        }
        return false
    }

    @objc private func handleToggleLauncher() {
        coordinator?.toggleLauncher()
    }

    @objc private func handleToggleConnection() {
        guard let coordinator else { return }
        let disconnect = coordinator.isConnected || coordinator.hasActiveSession
        startupConnectTask?.cancel()
        startupConnectTask = nil
        Task { @MainActor [weak self] in
            if disconnect {
                await coordinator.stopSession()
            } else {
                try? await coordinator.startSession()
            }
            self?.refreshMenuTitles()
        }
    }

    @objc private func handleToggleMicrophone() {
        coordinator?.toggleMicrophone()
        refreshMenuTitles()
    }

    @objc private func handleToggleSystemAudio() {
        coordinator?.toggleSystemAudio()
        refreshMenuTitles()
    }

    func performToggleSystemAudioForTesting() {
        handleToggleSystemAudio()
    }

    @objc private func handleToggleScreenRecordingVisibility() {
        coordinator?.toggleScreenRecordingVisibility()
        refreshMenuTitles()
    }

    func performToggleScreenRecordingVisibilityForTesting() {
        handleToggleScreenRecordingVisibility()
    }

    @objc private func handleClearAnnotations() {
        guard let coordinator else { return }
        coordinator.annotationOverlay.apply(
            .clearAnnotations(targetId: nil),
            in: coordinator.currentDisplayGeometry
        )
    }

    @objc private func handleEmergencyStop() {
        coordinator?.emergencyStop()
        refreshMenuTitles()
    }

    @objc private func handleConfigureGatewayURL() {
        guard let coordinator, !coordinator.isCompanion else { return }
        let alert = NSAlert()
        alert.messageText = "SkyPilot Gateway URL"
        alert.informativeText = "Enter the WebSocket session endpoint (e.g. ws://127.0.0.1:8787/v1/session):"
        alert.addButton(withTitle: "Save & Reconnect")
        alert.addButton(withTitle: "Cancel")

        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
        input.stringValue = coordinator.gatewayURL.absoluteString
        alert.accessoryView = input

        if alert.runModal() == .alertFirstButtonReturn {
            let candidate = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: candidate), url.scheme != nil {
                startupConnectTask?.cancel()
                coordinator.configureGatewayURL(url)
                Task { @MainActor [weak self] in
                    try? await coordinator.startSession()
                    self?.refreshMenuTitles()
                }
            }
        }
    }

    @objc private func handleRequestPermissions() {
        coordinator?.permissionGuide.request()
    }

    @objc private func handlePractice() {
        coordinator?.permissionGuide.requestPractice()
    }

    static func showsLauncherOnStartup(arguments: [String]) -> Bool {
        !arguments.contains("--after-tcc-restart")
    }

    @objc private func handleQuit() {
        NSApplication.shared.terminate(nil)
    }
}

@main
struct SkyPilotMain {
    static let appVersion = "0.1.0"
    static let expectedBundleID = "dev.skypilot.mac"
    static let companionBundleID = "com.agnesai.skypilot.companion"

    static func main() {
        let args = CommandLine.arguments.dropFirst()
        let companion: CompanionChannel?
        if Bundle.main.bundleIdentifier == companionBundleID, args != ["--self-check"] {
            guard args.isEmpty, let channel = try? CompanionChannel.open() else {
                fputs("SkyPilot requires a valid launch from Agnes Harness.\n", stderr)
                exit(1)
            }
            companion = channel
        } else {
            companion = nil
        }

        if args.contains("--unregister-helper") {
            do {
                try ShortcutConnection.unregister()
            } catch {
                NSLog("SkyPilot could not unregister its helper: \(error)")
            }
            return
        }

        if args.contains("--version") {
            let bundleID = Bundle.main.bundleIdentifier ?? expectedBundleID
            let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
                ?? appVersion
            print("SkyPilot \(version) (\(bundleID))")
            fflush(stdout)
            exit(0)
        }

        if args.contains("--self-check") {
            let code = runSelfCheck()
            fflush(stdout)
            fflush(stderr)
            exit(code)
        }

        if args.contains("--check-permissions") {
            let screen = CGPreflightScreenCaptureAccess()
            let ax = AXIsProcessTrusted()
            print("SkyPilot permissions: screen=\(screen) accessibility=\(ax)")
            fflush(stdout)
            exit((screen && ax) ? 0 : 2)
        }

        MainActor.assumeIsolated {
            let app = NSApplication.shared
            let delegate = SkyPilotAppDelegate(companion: companion)
            app.delegate = delegate
            app.setActivationPolicy(.regular)
            app.mainMenu = delegate.buildMainMenu()
            withExtendedLifetime(delegate) {
                app.run()
            }
        }
    }

    @MainActor
    private static func runSelfCheck() -> Int32 {
        let bundleID = Bundle.main.bundleIdentifier ?? expectedBundleID
        let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
            ?? appVersion

        // 1. Verify SpeechEnvelopeFFT DSP pipeline.
        var fft = SpeechEnvelopeFFT()
        let silence = fft.processPCM16([Int16](repeating: 0, count: 1600))
        let toneSamples: [Int16] = (0..<1600).map { i in
            Int16((sin(2.0 * Double.pi * 440.0 * Double(i) / 16_000.0) * 12_000.0).rounded())
        }
        let speech = fft.processPCM16(toneSamples)
        guard silence == 0.0, speech.isFinite, speech > 0.35, speech <= 1.0 else {
            fputs("SkyPilot self-check FAILED: SpeechEnvelopeFFT out of bounds (silence=\(silence), speech=\(speech))\n", stderr)
            return 1
        }

        // 2. Verify Metal device & BlossomOrb shader compilation.
        var metalDeviceName = "unavailable"
        var shaderSourceKind = "none"
        if let device = MTLCreateSystemDefaultDevice() {
            metalDeviceName = device.name
            do {
                let compiled = try BlossomOrbView.compileShaderLibrary(device: device, bundle: .main)
                guard compiled.library.makeFunction(name: "blossomOrbVertex") != nil,
                      compiled.library.makeFunction(name: "blossomOrbFragment") != nil
                else {
                    fputs("SkyPilot self-check FAILED: Missing Metal entrypoints in BlossomOrb shader\n", stderr)
                    return 1
                }
                _ = try DockFlightRenderer(device: device)
                shaderSourceKind = compiled.usedBundleResource ? "bundle" : "embedded"
            } catch {
                fputs("SkyPilot self-check FAILED: Metal shader compilation error: \(error)\n", stderr)
                return 1
            }
        }

        if Bundle.main.bundleURL.pathExtension == "app" {
            let helper = Bundle.main.bundleURL.appending(path: SkyPilotShortcut.helperPath)
            let companion = bundleID == companionBundleID
            let validHelper = companion ? !FileManager.default.fileExists(atPath: helper.path)
                : SkyPilotShortcut.requirement(for: helper, identifier: SkyPilotShortcut.serviceName) != nil
            guard validHelper, SkyPilotShortcut.requirement(
                for: Bundle.main.bundleURL, identifier: companion ? companionBundleID : expectedBundleID
            ) != nil else {
                fputs("SkyPilot self-check FAILED: Invalid signed launcher or helper layout\n", stderr)
                return 1
            }
        }

        print(
            "SkyPilot self-check OK: version=\(version) bundle=\(bundleID) metal=\"\(metalDeviceName)\" shader=\(shaderSourceKind) fft=\(String(format: "%.3f", speech))"
        )
        return 0
    }
}
