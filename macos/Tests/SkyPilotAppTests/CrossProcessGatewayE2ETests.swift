import AppKit
import Foundation
import os
import SkyPilotCapture
import SkyPilotControl
import SkyPilotOverlay
import SkyPilotProtocol
import Testing
@testable import SkyPilotApp

// MARK: - Live Cross-Process Node.js Gateway <-> Swift SessionCoordinator E2E Test

private final class E2EScreenCapturer: ScreenCapturing, Sendable {
    private let handler = OSAllocatedUnfairLock<(@Sendable (CapturedScreenFrame) -> Void)?>(initialState: nil)

    func start(
        excludedWindowIDs: Set<CGWindowID>,
        maxWidthPx: Int,
        fps: Double,
        jpegQuality: Double,
        onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void
    ) async throws {
        handler.withLock { $0 = onFrame }
    }

    func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async {}

    func captureNow() async -> CapturedScreenFrame? { nil }

    func stop() async {
        handler.withLock { $0 = nil }
    }

    func emitFrame(frameId: Int, displayGeneration: Int, geometry: DisplayGeometry) {
        let cb = handler.withLock { $0 }
        // Minimal valid JPEG SOI/EOI bytes
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xD9])
        cb?(
            CapturedScreenFrame(
                frameId: frameId,
                captureNtpMs: Int64(Date().timeIntervalSince1970 * 1000),
                displayGeneration: displayGeneration,
                geometry: geometry,
                widthPx: 1440,
                heightPx: 900,
                jpegData: jpeg
            )
        )
    }
}

private final class E2EActionExecutor: DesktopActionExecuting, @unchecked Sendable {
    let executed = OSAllocatedUnfairLock<[DesktopAction]>(initialState: [])

    func execute(
        _ action: DesktopAction,
        in display: DisplayGeometry,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        executed.withLock { $0.append(action) }
        await cursorUpdater(CGPoint(x: 420, y: 300), 0.0, false)
    }

    func emergencyReleaseAllHeldInputs() {}
}

private final class E2EVoiceEngine: VoiceAudioControlling, @unchecked Sendable {
    func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws {}
    func stopCapture() {}
    func enqueuePlaybackPCM24(_ pcm24Data: Data) {}
    func flushPlaybackImmediately() {}
    func shutdown() {}
}

private func findNodeExecutable() -> String? {
    let candidates = [
        ProcessInfo.processInfo.environment["NODE_BINARY"],
        "/Users/kerinol/.local/share/mise/installs/node/24.20.0/bin/node",
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ].compactMap { $0 }

    for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
        return path
    }
    return nil
}

@Suite("Live Cross-Process Node Gateway <-> Swift URLSessionWebSocketTransport E2E")
struct CrossProcessGatewayE2ETests {
    @Test("A companion reconnects to its original managed gateway with the same in-memory credential")
    @MainActor
    func companionSession() async throws {
        let gateway = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appending(path: "gateway")
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: try #require(findNodeExecutable()))
        proc.currentDirectoryURL = gateway
        proc.arguments = ["--input-type=module", "--eval", """
        import { randomBytes } from 'node:crypto';
        import { createGatewayServer } from './dist/server.js';
        const token = randomBytes(32).toString('base64url');
        const server = createGatewayServer({
          port: 0, dbPath: ':memory:', managed: { token, assertCurrent() {} },
          liveFactory: () => ({
            modelName: 'test', isOpen: () => true,
            async connect({ callbacks }) { callbacks.onReady(); }, close() {}
          }),
          cuaFactory: () => ({ modelName: 'test-executor' })
        });
        server.server.once('upgrade', (_, socket) => process.stdin.once('data', () => socket.destroy()));
        process.stdout.write(JSON.stringify({ port: await server.ready, token }));
        process.stdin.resume();
        process.stdin.on('end', () => server.close());
        """]
        let output = Pipe()
        let input = Pipe()
        proc.standardOutput = output
        proc.standardInput = input
        try proc.run()
        defer {
            try? input.fileHandleForWriting.close()
            if proc.isRunning { proc.terminate() }
        }
        struct Ticket: Decodable { let port: Int, token: String }
        let ticket = try JSONDecoder().decode(Ticket.self, from: output.fileHandleForReading.availableData)
        let endpoint = URL(string: "ws://127.0.0.1:\(ticket.port)/v1/session")!
        let coordinator = SessionCoordinator(
            gatewayURL: SessionCoordinator.defaultGatewayURL, companion: (endpoint, ticket.token),
            voiceEngine: E2EVoiceEngine(), actionExecutor: E2EActionExecutor(),
            screenCapturer: E2EScreenCapturer(), installHardwareEventTap: false
        )
        coordinator.configureGatewayURL(URL(string: "wss://example.com/v1/session")!)
        try #require(coordinator.gatewayURL == endpoint)
        #expect(coordinator.localGateway == nil)
        let menu = SkyPilotAppDelegate().buildStatusMenu(for: coordinator)
        #expect(menu.item(withTitle: "Configure Gateway URL…") == nil)
        #expect(menu.item(withTitle: "Emergency Stop") != nil)
        #expect(menu.item(withTitle: "Quit SkyPilot") != nil)
        for attempt in 0..<2 {
            try await coordinator.startSession()
            for _ in 0..<40 where !coordinator.isConnected {
                try await Task.sleep(for: .milliseconds(25))
            }
            try #require(coordinator.isConnected)
            if attempt == 0 {
                try input.fileHandleForWriting.write(contentsOf: Data([1]))
                for _ in 0..<40 where coordinator.isConnected {
                    try await Task.sleep(for: .milliseconds(25))
                }
                try #require(!coordinator.isConnected && !coordinator.hasActiveSession)
            }
        }
        await coordinator.shutdown()
    }

    @Test("Real TCP WebSocket handshake, MISSING_API_KEY error preservation, co-pilot platter/circle rendering, and userConfirmed high-risk triple-click without double ConfirmPill")
    @MainActor
    func liveCrossProcessRoundTrip() async throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // SkyPilotAppTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
        let repoRoot = packageRoot.deletingLastPathComponent()
        let gatewayDistServer = repoRoot.appendingPathComponent("gateway/dist/server.js")

        guard let nodePath = findNodeExecutable(),
              FileManager.default.fileExists(atPath: gatewayDistServer.path)
        else {
            Issue.record("Node executable or built gateway/dist/server.js missing at \(gatewayDistServer.path)")
            return
        }

        let harnessScript = """
        import { createGatewayServer } from \(String(reflecting: gatewayDistServer.path));

        // 1. Keyless server to test MISSING_API_KEY over real TCP WS
        delete process.env.GEMINI_API_KEY;
        delete process.env.GOOGLE_API_KEY;
        const noKeyServer = createGatewayServer({ host: "127.0.0.1", port: 0 });
        const noKeyPort = await noKeyServer.ready;

        // 2. Scripted dual-engine server exercising Live co-pilot tools + CUA high-risk confirm + triple_click
        const e2eServer = createGatewayServer({
          host: "127.0.0.1",
          port: 0,
          cuaPostActionFrameWaitMs: 30,
          liveFactory: () => {
            let open = false;
            let cbs = {};
            return {
              modelName: "gemini-4-live",
              isOpen: () => open,
              async connect(opts) {
                open = true;
                cbs = opts.callbacks ?? {};
                cbs.onReady?.();
              },
              sendAudio() {},
              sendAudioEnd() {},
              sendVideoFrame() {},
              sendText(text) {
                if (text.includes("Guide")) {
                  cbs.onInteractionStatus?.("IN_PROGRESS");
                  cbs.onToolCall?.([
                    {
                      id: "call_platter_1",
                      name: "show_glass_platter",
                      args: {
                        id: "e2e_platter",
                        rect: { x1: 520, y1: 180, x2: 860, y2: 310 },
                        title: "Export Ready [[sf:sparkles]]",
                        body: "Click Export CSV in the toolbar."
                      }
                    },
                    {
                      id: "call_circle_1",
                      name: "draw_screen_annotation",
                      args: {
                        id: "e2e_circle",
                        kind: "circle",
                        rect: { x1: 420, y1: 180, x2: 500, y2: 240 },
                        colorHex: "#0A84FF"
                      }
                    }
                  ]);
                } else if (text.includes("Delete")) {
                  cbs.onInteractionStatus?.("IN_PROGRESS");
                  cbs.onToolCall?.([
                    {
                      id: "call_cua_1",
                      name: "run_desktop_automation",
                      args: { goal: "Delete archived draft", maxSteps: 3 }
                    }
                  ]);
                }
              },
              sendToolResponse(responses) {
                for (const item of responses) {
                  if (item.name === "run_desktop_automation") {
                    cbs.onTranscript?.({ role: "assistant", text: "Archived draft ", final: false });
                    cbs.onTranscript?.({ role: "assistant", text: "Archived draft deleted.", final: true });
                    cbs.onInteractionStatus?.("IDLE");
                  }
                }
              },
              async close() {
                open = false;
              }
            };
          },
          cuaFactory: () => {
            let turn = 0;
            return {
              modelName: "gemini-4-hydrogen",
              async nextTurn() {
                turn += 1;
                if (turn === 1) {
                  return {
                    interactionId: "ix_e2e_1",
                    calls: [
                      {
                        id: "cua_step_1",
                        name: "triple_click",
                        args: {
                          x: 400,
                          y: 300,
                          intent: "Delete archived draft row",
                          safety_decision: {
                            decision: "require_confirmation",
                            explanation: "Delete archived draft?"
                          }
                        }
                      }
                    ]
                  };
                }
                return {
                  interactionId: "ix_e2e_2",
                  calls: [],
                  outputText: "Completed deletion."
                };
              }
            };
          }
        });
        const e2ePort = await e2eServer.ready;
        process.stdout.write(JSON.stringify({ noKeyPort, e2ePort }) + "\\n");

        process.stdin.resume();
        process.stdin.on("end", async () => {
          await Promise.allSettled([noKeyServer.close(), e2eServer.close()]);
          process.exit(0);
        });
        """

        let tempScript = FileManager.default.temporaryDirectory
            .appendingPathComponent("skypilot_e2e_\(UUID().uuidString).mjs")
        try harnessScript.write(to: tempScript, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: tempScript) }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodePath)
        proc.arguments = [tempScript.path]
        proc.currentDirectoryURL = repoRoot.appendingPathComponent("gateway")

        let stdoutPipe = Pipe()
        let stdinPipe = Pipe()
        proc.standardOutput = stdoutPipe
        proc.standardInput = stdinPipe
        proc.standardError = FileHandle.standardError

        try proc.run()
        defer {
            try? stdinPipe.fileHandleForWriting.close()
            if proc.isRunning { proc.terminate() }
        }

        // Read single JSON line with { noKeyPort, e2ePort }
        let portsData = await Task.detached { () -> Data in
            var buf = Data()
            while true {
                let chunk = stdoutPipe.fileHandleForReading.availableData
                if chunk.isEmpty { break }
                buf.append(chunk)
                if buf.contains(0x0A) { break }
            }
            return buf
        }.value

        struct PortsPayload: Decodable {
            let noKeyPort: Int
            let e2ePort: Int
        }
        let lineData = portsData.split(separator: 0x0A).first.map { Data($0) } ?? portsData
        let ports = try JSONDecoder().decode(PortsPayload.self, from: lineData)

        let display = DisplayGeometry(
            id: 1,
            originX: 0,
            originY: 0,
            widthPoints: 1440,
            heightPoints: 900,
            scaleFactor: 2.0
        )

        // --- Part A: Real TCP WS -> MISSING_API_KEY error preserved cleanly ---
        let keylessCapturer = E2EScreenCapturer()
        let keylessExec = E2EActionExecutor()
        let keylessCoordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:\(ports.noKeyPort)/v1/session")!,
            initialDisplayGeometry: display,
            voiceEngine: E2EVoiceEngine(),
            actionExecutor: keylessExec,
            screenCapturer: keylessCapturer,
            safetyEvaluator: ClosureSafetyEvaluator { _, _ in .allow },
            installHardwareEventTap: false
        )
        try await keylessCoordinator.startSession()
        for _ in 0..<40 {
            if keylessCoordinator.lastSessionErrorMessage != nil { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(keylessCoordinator.lastSessionErrorMessage?.contains("MISSING_API_KEY") == true)
        #expect(keylessCoordinator.statusMessage.contains("MISSING_API_KEY") == true)
        #expect(keylessCoordinator.isConnected == false)
        await keylessCoordinator.shutdown()

        // --- Part B: Real TCP WS -> Co-pilot Platter/Circle + High-Risk Confirm + userConfirmed Triple-Click ---
        let capturer = E2EScreenCapturer()
        let executor = E2EActionExecutor()
        // Notice: SafetyEvaluator returns .requireConfirm on .click so we ALSO prove `userConfirmed: true` prevents a second local ConfirmPill!
        let coordinator = SessionCoordinator(
            gatewayURL: URL(string: "ws://127.0.0.1:\(ports.e2ePort)/v1/session")!,
            initialDisplayGeometry: display,
            voiceEngine: E2EVoiceEngine(),
            actionExecutor: executor,
            screenCapturer: capturer,
            safetyEvaluator: ClosureSafetyEvaluator { action, _ in
                if case .click = action {
                    return .requireConfirm(reason: "Local confirm check")
                }
                return .allow
            },
            installHardwareEventTap: false
        )

        try await coordinator.startSession()
        for _ in 0..<40 {
            if coordinator.isConnected { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(coordinator.isConnected == true)

        // Emit initial captured frame (frameId = 1, displayGeneration = 1)
        capturer.emitFrame(frameId: 1, displayGeneration: 1, geometry: display)
        try await Task.sleep(for: .milliseconds(60))

        // 1. Trigger Co-Pilot visual guidance (platter + circle)
        coordinator.submitTextPrompt("Guide me to Export CSV")
        for _ in 0..<60 {
            if coordinator.annotationOverlay.activeAnnotationCount == 2 { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(coordinator.annotationOverlay.activeAnnotationCount == 2)
        #expect(Set(coordinator.annotationOverlay.activeAnnotationIDs) == Set(["e2e_platter", "e2e_circle"]))

        // 2. Trigger CUA automation with `safety_decision: require_confirmation` + `triple_click`
        coordinator.submitTextPrompt("Delete archived draft")
        for _ in 0..<60 {
            if coordinator.cursorPanel.activeConfirmationID != nil { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(coordinator.cursorPanel.activeConfirmationID != nil)

        // User approves via unmodified Tab shortcut (keyCode 48)
        let handledTab = coordinator.cursorPanel.handleConfirmationShortcut(keyCode: 48, modifierFlags: [])
        #expect(handledTab == true)

        // Wait for triple-click (clickCount == 3) to execute WITHOUT a second ConfirmPill, then emit frame 2 so CUA turn 2 finishes
        for step in 0..<80 {
            let actions = executor.executed.withLock { $0 }
            if !actions.isEmpty && step == 5 {
                capturer.emitFrame(frameId: 2, displayGeneration: 1, geometry: display)
            }
            if !actions.isEmpty && coordinator.latestTranscript.contains("Archived draft deleted.") {
                break
            }
            if !actions.isEmpty {
                capturer.emitFrame(frameId: 2, displayGeneration: 1, geometry: display)
            }
            try await Task.sleep(for: .milliseconds(25))
        }

        let recordedActions = executor.executed.withLock { $0 }
        #expect(recordedActions.count == 1)
        if case .click(let point, let button, let clickCount) = recordedActions.first {
            #expect(point == NormalizedPoint(x: 400, y: 300))
            #expect(button == .left)
            #expect(clickCount == 3)
        } else {
            Issue.record("Expected .click(clickCount: 3), got \(String(describing: recordedActions.first))")
        }
        #expect(coordinator.cursorPanel.activeConfirmationID == nil)
        #expect(coordinator.latestTranscript == "Archived draft deleted.")

        await coordinator.shutdown()
    }
}

@Suite("Local gateway lifetime")
@MainActor
struct LocalGatewayTests {
    @Test("A relocated portable app owns its node process and reads only the recipient's gateway.env",
          .enabled(if: ProcessInfo.processInfo.environment["SKYPILOT_TEST_PORTABLE_APP"] != nil))
    func portable() async throws {
        let app = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["SKYPILOT_TEST_PORTABLE_APP"]))
        let home = FileManager.default.temporaryDirectory.appending(path: "Recipient \(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: home) }
        let support = home.appending(path: "Library/Application Support/SkyPilot")
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        func makeGateway() throws -> LocalGateway {
            try LocalGateway(
                manifestURL: support.appending(path: "gateway.json"),
                environment: ["HOME": home.path, "PATH": "/usr/bin:/bin"],
                bundleURL: app
            )
        }

        let gateway = try makeGateway()
        defer { gateway.stop() }
        #expect(gateway.sessionURL.absoluteString == "ws://127.0.0.1:8787/v1/session")
        try await gateway.ensureReady(for: URL(string: "wss://example.com/v1/session")!)
        #expect(gateway.process == nil)
        try await gateway.ensureReady(for: gateway.sessionURL)
        let child = try #require(gateway.process)
        #expect(child.executableURL?.path == app.appending(path: "Contents/MacOS/node").path)
        let coordinator = SessionCoordinator(
            gatewayURL: gateway.sessionURL,
            initialDisplayGeometry: DisplayGeometry(id: 1, widthPoints: 800, heightPoints: 600, scaleFactor: 1),
            voiceEngine: E2EVoiceEngine(), actionExecutor: E2EActionExecutor(),
            screenCapturer: E2EScreenCapturer(), installHardwareEventTap: false
        )
        coordinator.localGateway = gateway
        try await coordinator.startSession()
        for _ in 0..<40 where coordinator.lastSessionErrorMessage == nil {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(coordinator.statusMessage.contains("~/Library/Application Support/SkyPilot/gateway.env"))
        await coordinator.shutdown()
        let other = try makeGateway()
        try await other.ensureReady(for: URL(string: "ws://localhost:8787/v1/session")!)
        #expect(other.process == nil)
        other.stop()
        #expect(child.isRunning)
        gateway.stop()
        await gateway.waitForExit()
        #expect(!child.isRunning)

        let db = support.appending(path: "configured.sqlite3")
        try "PORT=0\nSKYPILOT_DB_PATH=\"\(db.path)\"\n".write(
            to: support.appending(path: "gateway.env"), atomically: true, encoding: .utf8
        )
        try "invalid stale manifest".write(to: support.appending(path: "gateway.json"), atomically: true, encoding: .utf8)
        let configured = try makeGateway()
        defer { configured.stop() }
        try await configured.ensureReady(for: configured.sessionURL)
        #expect(FileManager.default.fileExists(atPath: db.path))
        let input = try #require(configured.process?.standardInput as? Pipe)
        try input.fileHandleForWriting.close()
        for _ in 0..<50 where configured.process?.isRunning == true {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(configured.process?.isRunning == false)
    }

    private var gatewayDirectory: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "gateway")
    }

    @Test("Only the app-managed gateway exits when its parent pipe closes")
    func parentExit() async throws {
        let node = try #require(findNodeExecutable())
        for managed in [true, false] {
            let child = Process()
            child.executableURL = URL(fileURLWithPath: node)
            child.arguments = [gatewayDirectory.appending(path: "dist/server.js").path] + (managed ? ["--app-managed"] : [])
            child.environment = ["PORT": "0", "SKYPILOT_DB_PATH": ":memory:"]
            let input = Pipe()
            let output = Pipe()
            child.standardInput = input
            child.standardOutput = output
            try child.run()
            defer { if child.isRunning { child.terminate() } }
            let message = await Task.detached { output.fileHandleForReading.availableData }.value
            #expect(String(decoding: message, as: UTF8.self).contains("SkyPilot Gateway listening"))
            try input.fileHandleForWriting.close()
            for _ in 0..<50 where child.isRunning {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(child.isRunning != managed)
        }
    }

    private func makeManifest(in directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(
            at: directory.appending(path: "dist"), withDestinationURL: gatewayDirectory.appending(path: "dist")
        )
        let node = Process()
        node.executableURL = URL(fileURLWithPath: try #require(findNodeExecutable()))
        node.environment = ["HOME": directory.path]
        node.currentDirectoryURL = directory
        node.arguments = ["-e", """
            const server = require("node:net").createServer().listen(0, "127.0.0.1", () => {
              require("node:fs").writeFileSync("gateway.json", JSON.stringify({
                node: process.execPath, directory: process.cwd(), port: server.address().port
              }));
              server.close();
            });
            """]
        try node.run()
        node.waitUntilExit()
        return directory.appending(path: "gateway.json")
    }

    @Test("Local sessions wait for readiness, reuse a healthy gateway, and restart a lost child")
    func lifetime() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let manifest = try makeManifest(in: directory)
        let environment = ["SKYPILOT_DB_PATH": ":memory:", "HOME": directory.path]
        let gateway = try LocalGateway(manifestURL: manifest, environment: environment)
        defer { gateway.stop() }
        try await gateway.ensureReady(for: URL(string: "wss://example.com/v1/session")!)
        #expect(gateway.process == nil)

        let url = gateway.sessionURL
        let pending = Task { try await gateway.ensureReady(for: url) }
        try await gateway.ensureReady(for: url)
        try await pending.value
        let child = try #require(gateway.process)
        #expect(child.isRunning)
        let status = URL(string: "http://127.0.0.1:\(try #require(url.port))/v1/session/status")!
        let (_, response) = try await URLSession.shared.data(from: status)
        #expect((response as? HTTPURLResponse)?.statusCode == 200)

        let second = try LocalGateway(manifestURL: manifest, environment: environment)
        try await second.ensureReady(for: url)
        #expect(second.process == nil)
        second.stop()
        #expect(child.isRunning)

        child.terminate()
        await gateway.waitForExit()
        try await gateway.ensureReady(for: url)
        let restarted = try #require(gateway.process)
        #expect(restarted !== child)
        gateway.stop()
        await gateway.waitForExit()
        #expect(!restarted.isRunning)
    }

    @Test("Quitting during startup cannot leave a running gateway or resume a pending connection")
    func earlyQuit() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let gateway = try LocalGateway(
            manifestURL: makeManifest(in: directory),
            environment: ["SKYPILOT_DB_PATH": ":memory:", "HOME": directory.path]
        )
        let pending = Task { try await gateway.ensureReady(for: gateway.sessionURL) }
        let deadline = ContinuousClock.now + .seconds(3)
        while gateway.process == nil && .now < deadline { await Task.yield() }
        gateway.stop()
        await gateway.waitForExit()
        await #expect(throws: CancellationError.self) { try await pending.value }
        #expect(gateway.process?.isRunning == false)
    }

    @Test("An input during cold startup joins the pending session, while a later reconnect starts a new one")
    func coldStart() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let gateway = try LocalGateway(
            manifestURL: makeManifest(in: directory),
            environment: ["SKYPILOT_DB_PATH": ":memory:", "HOME": directory.path]
        )
        defer { gateway.stop() }
        let transport = MockWebSocketTransport()
        let coordinator = SessionCoordinator(
            gatewayURL: gateway.sessionURL,
            initialDisplayGeometry: DisplayGeometry(id: 1, originX: 16000, widthPoints: 800, heightPoints: 600, scaleFactor: 1),
            transportFactory: { transport }, voiceEngine: E2EVoiceEngine(), actionExecutor: E2EActionExecutor(),
            screenCapturer: E2EScreenCapturer(), installHardwareEventTap: false
        )
        coordinator.localGateway = gateway
        let pending = Task { try await coordinator.startSession() }
        let deadline = ContinuousClock.now + .seconds(3)
        while gateway.process == nil && .now < deadline { await Task.yield() }
        #expect(coordinator.statusMessage == "Connecting…")
        try await coordinator.startSession()
        try await pending.value
        #expect(transport.sentEnvelopes.count == 1)
        try await coordinator.startSession()
        #expect(transport.sentEnvelopes.count == 2)
        await coordinator.shutdown()
    }
}
