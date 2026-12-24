import AppKit
import CryptoKit
import Darwin
import Foundation
import Testing
@testable import SkyPilotApp

@MainActor
@Suite("CompanionChannel")
struct CompanionChannelTests {
    private final class Pair {
        let host: FileHandle
        let app: FileHandle
        var desktop: FileHandle?

        init(type: Int32 = SOCK_STREAM) throws {
            var sockets: [Int32] = [-1, -1]
            try #require(socketpair(AF_UNIX, type, 0, &sockets) == 0)
            host = FileHandle(fileDescriptor: sockets[0], closeOnDealloc: true)
            app = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
        }

        func send(_ text: String) throws {
            try host.write(contentsOf: Data(text.utf8))
        }

        func reply() throws -> [String: String] {
            var fd = pollfd(fd: host.fileDescriptor, events: Int16(POLLIN), revents: 0)
            try #require(poll(&fd, 1, 500) == 1)
            let data = host.availableData
            try #require(data.last == 10)
            return try JSONDecoder().decode([String: String].self, from: data)
        }
    }

    private let lock = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private let id = UUID().uuidString.lowercased()
    private let grant = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
    private let token = String(repeating: "A", count: 41) + "_-"
    private let endpoint = "ws://127.0.0.1:53031/v1/session"

    private func launch(_ changes: [String: Any] = [:]) throws -> String {
        var fields: [String: Any] = [
            "type": "launch", "id": id, "endpoint": endpoint, "token": token,
            "afterRestart": true, "parentPid": getpid(), "hostGrant": grant,
            "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 25_000
        ]
        fields.merge(changes) { _, new in new }
        return String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self) + "\n"
    }

    private func open(
        _ pair: Pair, parent: @escaping () -> pid_t = getpid, trusted: Bool = true,
        reply: (String) -> String? = { $0 + "\n" },
        verifyDesktop: CompanionChannel.VerifyDesktop = { _, _ in true }
    ) throws -> CompanionChannel {
        let digest = SHA256.hash(data: Data(grant.utf8)).map { String(format: "%02x", $0) }.joined()
        let path = "/tmp/agh-sp-\(digest).sock"
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let server = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        defer { Darwin.close(server) }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        try #require(result == 0)
        defer { unlink(path) }
        try #require(listen(server, 1) == 0)
        let host = URL(fileURLWithPath: "/fixture/Agnes Harness.app")
        return try CompanionChannel.open(
            socket: pair.app, parent: parent, lockURL: lock, timeoutMS: 100,
            verifyParent: { _ in trusted ? host : nil },
            verifyDesktop: { peer, bundle in
                #expect(peer.pid == getpid())
                #expect(peer.audit.count == MemoryLayout<audit_token_t>.size)
                #expect(bundle == host)
                let client = accept(server, nil, nil)
                try #require(client >= 0)
                let desktop = FileHandle(fileDescriptor: client, closeOnDealloc: true)
                pair.desktop = desktop
                if let message = reply(digest) {
                    try desktop.write(contentsOf: Data(message.utf8))
                }
                return try verifyDesktop(peer, bundle)
            }
        )
    }

    @Test func deviceApprovalBindsTheDesktopBuildAndDeviceKey() throws {
        let key = P256.Signing.PrivateKey()
        let hash = String(repeating: "b", count: 40)
        let signature = try key.signature(for: DeviceApproval.message(hash)).rawRepresentation
        #expect(DeviceApproval.verify(signature, hash: hash, key: key.publicKey))
        #expect(!DeviceApproval.verify(signature, hash: String(repeating: "a", count: 40), key: key.publicKey))
        #expect(!DeviceApproval.verify(signature, hash: hash, key: P256.Signing.PrivateKey().publicKey))
        #expect(!DeviceApproval.verify(signature.dropLast(), hash: hash, key: key.publicKey))
    }

    @Test func marketApprovalPinsOnlyTheSignedDesktopForThisVersion() throws {
        let key = Curve25519.Signing.PrivateKey()
        let publicKey = key.publicKey.rawRepresentation.base64EncodedString()
        let hash = String(repeating: "a", count: 40)
        let signature = try key.signature(for: Data("skypilot-agh-host-v1:0.1.0:\(hash)".utf8))
        let proof = Data(hash.utf8) + signature
        #expect(CompanionChannel.approvedHostHash(proof, key: publicKey, version: "0.1.0") == hash)
        #expect(CompanionChannel.approvedHostHash(proof, key: publicKey, version: "0.1.1") == nil)
        #expect(CompanionChannel.approvedHostHash(proof.dropLast(), key: publicKey, version: "0.1.0") == nil)
        #expect(CompanionChannel.approvedHostHash(proof, key: "invalid", version: "0.1.0") == nil)
        let other = Data(String(repeating: "b", count: 40).utf8) + signature
        #expect(CompanionChannel.approvedHostHash(other, key: publicKey, version: "0.1.0") == nil)
    }

    @Test func desktopConnectionRemainsOpenThroughRestartRequestUntilClose() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        let channel = try open(pair)
        let desktop = try #require(pair.desktop)
        defer { try? desktop.close() }
        var fd = pollfd(fd: desktop.fileDescriptor, events: Int16(POLLIN), revents: 0)
        #expect(poll(&fd, 1, 0) == 0)
        channel.requestRestart()
        #expect(try pair.reply() == ["type": "restart", "id": id])
        #expect(poll(&fd, 1, 0) == 0)
        channel.close()
        try #require(poll(&fd, 1, 500) == 1)
        #expect(desktop.availableData.isEmpty)
    }

    @Test func desktopExitOrUnexpectedDataStopsEvenWhenParentRemainsAlive() async throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        for message in [nil, "unexpected"] {
            let pair = try Pair()
            try pair.send(launch())
            let channel = try open(pair)
            defer { channel.close() }
            let desktop = try #require(pair.desktop)
            var stops = 0
            channel.start(onFocus: { Issue.record("unexpected focus") }, onStop: { stops += 1 })
            #expect(try pair.reply() == ["type": "ready", "id": id])
            if let message {
                try desktop.write(contentsOf: Data(message.utf8))
            } else {
                try desktop.close()
            }
            for _ in 0..<100 where stops == 0 { try await Task.sleep(for: .milliseconds(5)) }
            #expect(stops == 1)
        }
    }

    @Test func hostStopLetsAppKitFinishDeferredTermination() async throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        let channel = try open(pair)
        defer { channel.close() }
        var stopped = false
        var repliedBeforeReturn = false
        channel.start(onFocus: { Issue.record("unexpected focus") }, onStop: {
            // AppKit waits in a nested run loop for our main-actor shutdown task.
            var replied = false
            Task { @MainActor in replied = true }
            let deadline = Date(timeIntervalSinceNow: 0.2)
            while !replied && Date() < deadline {
                _ = RunLoop.main.run(mode: .default, before: deadline)
            }
            repliedBeforeReturn = replied
            stopped = true
        })
        #expect(try pair.reply() == ["type": "ready", "id": id])
        try pair.send("{\"type\":\"stop\",\"id\":\"\(id)\"}\n")
        for _ in 0..<100 where !stopped { try await Task.sleep(for: .milliseconds(5)) }
        #expect(stopped)
        #expect(repliedBeforeReturn)
    }

    @Test func desktopExitBeforeReadyPreventsStartup() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        let channel = try open(pair)
        defer { channel.close() }
        try #require(pair.desktop).close()
        #expect(!channel.canStart())
    }

    @Test func grantsLaunchAndRestartOnlyFromVerifiedDesktop() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        for restart in [false, true] {
            let forged = try Pair()
            try forged.send(launch(["afterRestart": restart]))
            var verified = false
            #expect(throws: (any Error).self) {
                try open(forged, verifyDesktop: { peer, host in
                    verified = true
                    return CompanionChannel.isTrustedDesktop(peer, host)
                })
            }
            #expect(verified)
            var fd = pollfd(fd: forged.host.fileDescriptor, events: Int16(POLLIN), revents: 0)
            #expect(poll(&fd, 1, 0) == 0)

            let pair = try Pair()
            try pair.send(launch(["afterRestart": restart]))
            let channel = try open(pair)
            #expect(channel.afterRestart == restart)
            channel.close()
        }
    }

    @Test func desktopMustBeTheRegularMainExecutableOfTheSameBundle() throws {
        let host = FileManager.default.temporaryDirectory.appending(path: "\(UUID()).app")
        let main = host.appending(path: "Contents/MacOS/Agnes Harness")
        try FileManager.default.createDirectory(at: main.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: host) }
        try Data().write(to: main)
        let plist = ["CFBundleExecutable": "Agnes Harness", "CFBundleIdentifier": "com.agnesai.harness.desktop"]
        try PropertyListEncoder().encode(plist).write(to: host.appending(path: "Contents/Info.plist"))
        #expect(CompanionChannel.matchesDesktop(main, in: host, policy: .regular))
        #expect(!CompanionChannel.matchesDesktop(main, in: host, policy: .prohibited))
        #expect(!CompanionChannel.matchesDesktop(main, in: host, policy: .accessory))
        #expect(!CompanionChannel.matchesDesktop(host.appending(path: "Contents/Resources/node/node"), in: host, policy: .regular))
        #expect(!CompanionChannel.matchesDesktop(URL(fileURLWithPath: "/other.app/Contents/MacOS/Agnes Harness"), in: host, policy: .regular))
    }

    @Test func invalidGrantOrQueuedStopNeverReachesDesktop() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let invalid: [Any] = [NSNull(), 123456, "", String(grant.dropLast()), grant + "a", grant.uppercased(), String(repeating: "x", count: 64)]
        let messages = try invalid.map { try launch(["hostGrant": $0]) }
        for message in messages + [try launch() + "{\"type\":\"stop\",\"id\":\"\(id)\"}\n"] {
            let pair = try Pair()
            try pair.send(message)
            #expect(throws: (any Error).self) {
                try open(pair, verifyDesktop: { _, _ in
                    Issue.record("invalid launch reached desktop")
                    return true
                })
            }
        }
    }

    @Test func wrongMissingOrStalledDesktopReplyDeniesLaunch() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let replies: [(String) -> String?] = [
            { _ in nil }, { _ in "" }, { _ in grant + "\n" }, { $0 }, { $0 + "\nextra" }, { $0.uppercased() + "\n" }
        ]
        for reply in replies {
            let pair = try Pair()
            try pair.send(launch())
            let start = ContinuousClock.now
            #expect(throws: (any Error).self) { try open(pair, reply: reply) }
            #expect(start.duration(to: .now) < .seconds(1))
        }
        let other = try Pair()
        try other.send(launch(["hostGrant": String(repeating: "b", count: 64)]))
        #expect(throws: (any Error).self) { try open(other) }
    }

    @Test func expiryStopOrLostParentInvalidatesDesktopGrant() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        for reason in ["expiry", "stop", "eof", "parent"] {
            let pair = try Pair()
            var parent = getpid()
            let expiry = Int64(Date().timeIntervalSince1970 * 1000) + (reason == "expiry" ? 100 : 25_000)
            try pair.send(launch(["expiresAt": expiry]))
            var verified = false
            #expect(throws: (any Error).self) {
                try open(pair, parent: { parent }, verifyDesktop: { _, _ in
                    verified = true
                    switch reason {
                    case "expiry": usleep(120_000)
                    case "stop": try pair.send("{\"type\":\"stop\",\"id\":\"\(id)\"}\n")
                    case "eof": try pair.host.close()
                    default: parent = 1
                    }
                    return true
                })
            }
            #expect(verified)
        }
    }

    @Test func stopAfterGrantBeforeApplicationLaunchPreventsReady() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        let channel = try open(pair)
        defer { channel.close() }
        #expect(channel.canStart())
        try pair.send("{\"type\":\"stop\",\"id\":\"\(id)\"}\n")
        #expect(!channel.canStart())
        var stopped = false
        channel.start(onFocus: { Issue.record("unexpected focus") }, onStop: { stopped = true })
        #expect(stopped)
        var fd = pollfd(fd: pair.host.fileDescriptor, events: Int16(POLLIN), revents: 0)
        #expect(poll(&fd, 1, 0) == 0)
    }

    @Test func ticketFocusRestartAndStop() async throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        let channel = try open(pair)
        defer { channel.close() }
        #expect(channel.endpoint.absoluteString == endpoint)
        #expect(channel.token == token)
        #expect(channel.afterRestart)
        #expect(fcntl(pair.app.fileDescriptor, F_GETFD) & FD_CLOEXEC != 0)

        var events: [String] = []
        channel.start(onFocus: { events.append("focus") }, onStop: { events.append("stop") })
        #expect(try pair.reply() == ["type": "ready", "id": id])
        try pair.send("{\"type\":\"fo")
        try await Task.sleep(for: .milliseconds(10))
        try pair.send("cus\",\"id\":\"\(id)\"}\n")
        for _ in 0..<100 where events.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        #expect(events == ["focus"])
        #expect(try pair.reply() == ["type": "focused", "id": id])
        channel.requestRestart()
        #expect(try pair.reply() == ["type": "restart", "id": id])

        try pair.send("{\"type\":\"stop\",\"id\":\"\(id)\"}\n")
        for _ in 0..<100 where events.count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(events == ["focus", "stop"])
    }

    @Test func rejectsUntrustedOrMismatchedPeersAndStalledTickets() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let pair = try Pair()
        try pair.send(launch())
        #expect(throws: (any Error).self) { try open(pair, trusted: false) }
        #expect(throws: (any Error).self) { try open(pair, parent: getppid) }
        let datagram = try Pair(type: SOCK_DGRAM)
        try datagram.send(launch())
        #expect(throws: (any Error).self) { try open(datagram) }
        let stalled = try Pair()
        try stalled.send("{")
        #expect(throws: (any Error).self) { try open(stalled) }
        let pipe = Pipe()
        #expect(throws: (any Error).self) {
            try CompanionChannel.open(
                socket: pipe.fileHandleForReading, parent: getpid, lockURL: lock,
                timeoutMS: 50, verifyParent: { _ in lock }, verifyDesktop: { _, _ in true }
            )
        }
    }

    @Test func rejectsInvalidTickets() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let cases: [[String: Any]] = [
            ["type": "focus"], ["id": "not-an-instance"], ["parentPid": getppid()],
            ["expiresAt": 0], ["expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 60_000],
            ["token": String(token.dropLast())], ["token": String(token.dropLast()) + "="],
            ["afterRestart": 1], ["endpoint": "ws://localhost:53031/v1/session"],
            ["endpoint": "ws://remote.example:53031/v1/session"],
            ["endpoint": "ws://127.0.0.1@remote.example:53031/v1/session"],
            ["endpoint": "ws://127.0.0.1:65536/v1/session"], ["endpoint": "ws://127.0.0.1:0/v1/session"],
            ["endpoint": endpoint + "?override=1"], ["endpoint": endpoint + "#fragment"]
        ]
        for changes in cases {
            let pair = try Pair()
            try pair.send(launch(changes))
            #expect(throws: (any Error).self) { try open(pair) }
        }
        let oversized = try Pair()
        try oversized.send(String(repeating: " ", count: 4096) + launch())
        #expect(throws: (any Error).self) { try open(oversized) }
    }

    @Test func endsOnEOFReplayAndWrongInstance() async throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        for input in ["", try launch(), "{\"type\":\"focus\",\"id\":\"\(UUID())\"}\n"] {
            let pair = try Pair()
            try pair.send(launch())
            let channel = try open(pair)
            defer { channel.close() }
            var stops = 0
            channel.start(onFocus: { Issue.record("unexpected focus") }, onStop: { stops += 1 })
            _ = try pair.reply()
            if input.isEmpty {
                try pair.host.close()
            } else {
                try pair.send(input)
            }
            for _ in 0..<100 where stops == 0 { try await Task.sleep(for: .milliseconds(5)) }
            #expect(stops == 1)
            let contender = try Pair()
            try contender.send(launch())
            #expect(throws: (any Error).self) { try open(contender) }
        }
    }

    @Test func onlyOneProfileCanOwnCompanionUntilClose() throws {
        defer { try? FileManager.default.removeItem(at: lock) }
        let a = try Pair()
        let b = try Pair()
        try a.send(launch())
        try b.send(launch())
        let first = try open(a)
        #expect(throws: (any Error).self) { try open(b) }
        first.close()
        let c = try Pair()
        try c.send(launch())
        let next = try open(c)
        next.close()
    }

    @Test func requiresExactlyOneValidHostPin() {
        let hash = String(repeating: "ab", count: 20)
        #expect(CompanionChannel.hostRequirement(teamID: nil, cdHash: nil) == nil)
        #expect(CompanionChannel.hostRequirement(teamID: "AB12345678", cdHash: hash) == nil)
        #expect(CompanionChannel.hostRequirement(teamID: "A\" or true", cdHash: nil) == nil)
        #expect(CompanionChannel.hostRequirement(teamID: nil, cdHash: "ab") == nil)
        #expect(CompanionChannel.hostRequirement(teamID: "AB12345678", cdHash: nil) != nil)
        #expect(CompanionChannel.hostRequirement(teamID: nil, cdHash: hash) != nil)
    }
}
