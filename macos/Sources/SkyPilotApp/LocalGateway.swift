import Foundation

@MainActor
final class LocalGateway {
    private struct Manifest: Decodable {
        let node: String
        let directory: String
        let port: UInt16
    }

    private let manifest: Manifest
    private let environment: [String: String]
    private let bundledEnvFile: URL?
    private(set) var process: Process?
    private var stopping = false

    var sessionURL: URL { URL(string: "ws://127.0.0.1:\(manifest.port)/v1/session")! }

    init(
        manifestURL: URL = URL.applicationSupportDirectory.appending(path: "SkyPilot/gateway.json"),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        bundleURL: URL = Bundle.main.bundleURL
    ) throws {
        let node = bundleURL.appending(path: "Contents/MacOS/node")
        if FileManager.default.isExecutableFile(atPath: node.path) {
            let gateway = bundleURL.appending(path: "Contents/Resources/gateway")
            manifest = Manifest(node: node.path, directory: gateway.path, port: 8787)
            bundledEnvFile = manifestURL.deletingLastPathComponent().appending(path: "gateway.env")
        } else {
            manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: manifestURL))
            bundledEnvFile = nil
        }
        self.environment = environment
    }

    func ownsBundledSession(at url: URL) -> Bool {
        bundledEnvFile != nil && manages(url) && process?.isRunning == true
    }

    func manages(_ url: URL) -> Bool {
        url == sessionURL || url.absoluteString == "ws://localhost:\(manifest.port)/v1/session"
    }

    func ensureReady(for url: URL) async throws {
        guard manages(url) else { return }

        let deadline = ContinuousClock.now + .seconds(5)
        var started = false
        while true {
            let ready = try await isHealthy()
            try Task.checkCancellation()
            guard !stopping else { throw CancellationError() }
            if ready { return }

            if process?.isRunning != true {
                guard !started else { throw URLError(.cannotConnectToHost) }
                let child = Process()
                child.executableURL = URL(fileURLWithPath: manifest.node)
                child.currentDirectoryURL = URL(fileURLWithPath: manifest.directory)
                child.arguments = ["--env-file-if-exists=\(bundledEnvFile?.path ?? ".env")", "dist/server.js", "--app-managed"]
                child.environment = environment
                child.environment?["PORT"] = String(manifest.port)
                child.standardInput = Pipe()
                try child.run()
                process = child
                started = true
            }
            guard .now < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func isHealthy() async throws -> Bool {
        let url = URL(string: "http://127.0.0.1:\(manifest.port)/healthz")!
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  try JSONDecoder().decode([String: Bool].self, from: data)["ok"] == true else {
                throw URLError(.badServerResponse)
            }
            return true
        } catch let error as URLError where error.code == .cannotConnectToHost {
            return false
        }
    }

    func stop(force: Bool = false) {
        stopping = true
        guard let process, process.isRunning else { return }
        if force {
            kill(process.processIdentifier, SIGKILL)
        } else {
            process.terminate()
        }
    }

    func waitForExit() async {
        if let process {
            await Task.detached { process.waitUntilExit() }.value
        }
    }
}
