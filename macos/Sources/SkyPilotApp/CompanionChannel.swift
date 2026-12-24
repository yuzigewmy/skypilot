import AppKit
import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

@MainActor
final class CompanionChannel {
    typealias VerifyDesktop = (_ peer: Peer, _ host: URL) throws -> Bool

    struct Peer {
        let pid: pid_t
        let audit: Data

        init?(_ fd: Int32) {
            var pid: pid_t = 0
            var pidSize = socklen_t(MemoryLayout.size(ofValue: pid))
            var audit = audit_token_t()
            var auditSize = socklen_t(MemoryLayout.size(ofValue: audit))
            guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &pidSize) == 0,
                  getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &audit, &auditSize) == 0 else { return nil }
            self.pid = pid
            self.audit = withUnsafeBytes(of: audit) { Data($0) }
        }
    }

    private enum Failure: Error { case parent, busy, ticket, closed }
    private struct Launch: Decodable {
        let type: String
        let id: String
        let endpoint: String
        let token: String
        let hostGrant: String
        let afterRestart: Bool
        let parentPid: pid_t
        let expiresAt: Int64
    }
    private struct Command: Decodable {
        enum Kind: String, Decodable { case focus, stop }
        let type: Kind
        let id: String
    }

    let endpoint: URL
    let token: String
    let afterRestart: Bool
    private let launchActive: @MainActor () -> Bool
    private let id: String
    private let socket: FileHandle
    private let desktop: FileHandle
    private let lock: FileHandle
    private let parentPID: pid_t
    private var lines = Lines()
    private var reader: DispatchSourceRead?
    private var desktopReader: DispatchSourceRead?
    private var parent: DispatchSourceProcess?
    private var onStop: (@MainActor () -> Void)?
    private var pendingOwner: (host: URL, hash: String)?

    private init(
        launch: Launch, endpoint: URL, socket: FileHandle, desktop: FileHandle, lock: FileHandle,
        canStart: @escaping @MainActor () -> Bool
    ) {
        self.endpoint = endpoint
        token = launch.token
        afterRestart = launch.afterRestart
        id = launch.id
        self.socket = socket
        self.desktop = desktop
        self.lock = lock
        parentPID = launch.parentPid
        launchActive = canStart
    }

    static func open() throws -> CompanionChannel {
        var owner: (URL, String)?
        let channel = try open { peer, host in
            guard isTrustedDesktop(peer, host) else { return false }
            if ownerPolicy {
                guard let hash = desktopHash(host) else { return false }
                owner = (host, hash)
            }
            return true
        }
        channel.pendingOwner = owner
        return channel
    }

    static func open(verifyDesktop: VerifyDesktop) throws -> CompanionChannel {
        // A direct child of Node inherits AGH's privacy identity. Hand the original
        // control socket to the same signed app launched by LaunchServices.
        guard let rendezvous = ProcessInfo.processInfo.environment[handoffKey] else {
            guard let peer = Peer(3), peer.pid == getppid(), trustedHost(peer.audit) != nil else {
                throw Failure.parent
            }
            try handOffToApplication()
            exit(0)
        }
        guard let id = UUID(uuidString: rendezvous), getppid() == 1 else { throw Failure.parent }
        let socket = try receiveControlSocket(id)
        guard let worker = Peer(socket.fileDescriptor) else { throw Failure.parent }
        let caches = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return try open(
            socket: socket, parent: { kill(worker.pid, 0) == 0 ? worker.pid : 0 },
            lockURL: caches.appending(path: "com.agnesai.skypilot.companion.lock"),
            timeoutMS: 5_000, verifyParent: trustedHost, verifyDesktop: verifyDesktop
        )
    }

    static func open(
        socket: FileHandle, parent: @escaping () -> pid_t, lockURL: URL, timeoutMS: Int32,
        verifyParent: (Data) -> URL?, verifyDesktop: VerifyDesktop
    ) throws -> CompanionChannel {
        let parentPID = parent()
        let fd = socket.fileDescriptor
        var type: Int32 = 0
        var typeSize = socklen_t(MemoryLayout.size(ofValue: type))
        guard parentPID > 1,
              getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &typeSize) == 0, type == SOCK_STREAM,
              let peer = Peer(fd), peer.pid == parentPID, fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              let host = verifyParent(peer.audit)
        else { throw Failure.parent }

        // All profiles contend for the same kernel lock. The file contains no session data.
        let lockFD = Darwin.open(lockURL.path, O_CREAT | O_RDWR | O_EXLOCK | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lockFD >= 0 else { throw Failure.busy }
        let lock = FileHandle(fileDescriptor: lockFD, closeOnDealloc: true)

        let deadline = DispatchTime.now() + .milliseconds(Int(timeoutMS))
        var lines = Lines()
        while !lines.hasLine {
            try waitForRead(fd, until: deadline)
            try lines.receive(fd)
        }
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        guard let launch = lines.next(Launch.self), lines.isEmpty, launch.type == "launch", launch.parentPid == parentPID,
              UUID(uuidString: launch.id) != nil, launch.token.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil,
              launch.hostGrant.wholeMatch(of: /[0-9a-f]{64}/) != nil,
              launch.expiresAt > now, launch.expiresAt <= now + 30_000,
              let endpoint = URL(string: launch.endpoint), let port = endpoint.port, (1...65535).contains(port),
              launch.endpoint == "ws://127.0.0.1:\(port)/v1/session"
        else { throw Failure.ticket }
        // The host sends no commands before ready except to cancel the pending launch.
        let expires = ContinuousClock.now + .milliseconds(min(25_000, launch.expiresAt - now))
        let canStart: @MainActor () -> Bool = {
            var pending = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            return ContinuousClock.now < expires && parent() == parentPID && poll(&pending, 1, 0) == 0
        }
        guard canStart() else { throw Failure.ticket }
        let desktop = try checkDesktop(
            grant: launch.hostGrant, host: host, timeoutMS: min(timeoutMS, 2_000), verifyDesktop: verifyDesktop
        )
        guard canStart() else { throw Failure.ticket }
        return CompanionChannel(
            launch: launch, endpoint: endpoint, socket: socket, desktop: desktop, lock: lock, canStart: canStart
        )
    }

    func canStart() -> Bool {
        pendingOwner == nil && connected()
    }

    private func connected() -> Bool {
        var pending = pollfd(fd: desktop.fileDescriptor, events: Int16(POLLIN), revents: 0)
        return launchActive() && poll(&pending, 1, 0) == 0
    }

    func authorizeDevice() async throws {
        guard let (host, hash) = pendingOwner else { return }
        guard connected() else { throw Failure.closed }
        let context = LAContext()
        let monitor = Task { @MainActor in
            while connected() && !Task.isCancelled { try await Task.sleep(for: .milliseconds(150)) }
            context.invalidate()
        }
        defer {
            monitor.cancel()
            context.invalidate()
        }
        let cached = await Task.detached { DeviceApproval.approved(hash) }.value
        let receipt = cached ? nil : try await DeviceApproval.request(hash, host: host, context: context)
        guard connected(), let peer = Peer(desktop.fileDescriptor), Self.desktopHash(host) == hash,
              Self.isTrustedDesktop(peer, host), connected() else { throw Failure.parent }
        if let receipt { DeviceApproval.remember(receipt, hash: hash) }
        pendingOwner = nil
    }

    private static func waitForRead(_ fd: Int32, until deadline: DispatchTime) throws {
        var pollFD = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let remaining = Int64(deadline.uptimeNanoseconds) - Int64(DispatchTime.now().uptimeNanoseconds)
        guard remaining > 0, poll(&pollFD, 1, Int32(remaining / 1_000_000)) == 1 else { throw Failure.ticket }
    }

    private static func checkDesktop(
        grant: String, host: URL, timeoutMS: Int32, verifyDesktop: VerifyDesktop
    ) throws -> FileHandle {
        let deadline = DispatchTime.now() + .milliseconds(Int(timeoutMS))
        let digest = SHA256.hash(data: Data(grant.utf8)).map { String(format: "%02x", $0) }.joined()
        let path = "/tmp/agh-sp-\(digest).sock"
        let desktop = try localSocket(path, Darwin.connect)
        let fd = desktop.fileDescriptor
        guard let peer = Peer(fd), try verifyDesktop(peer, host) else { throw Failure.parent }

        let expected = Data((digest + "\n").utf8)
        var bytes = [UInt8](repeating: 0, count: expected.count + 1)
        var reply = Data()
        while reply.count < expected.count {
            try waitForRead(fd, until: deadline)
            let count = recv(fd, &bytes, bytes.count, MSG_DONTWAIT)
            guard count > 0, reply.count + count <= expected.count else { throw Failure.ticket }
            reply.append(contentsOf: bytes.prefix(count))
        }
        guard reply == expected else { throw Failure.ticket }
        return desktop
    }

    func start(onFocus: @escaping @MainActor () -> Void, onStop: @escaping @MainActor () -> Void) {
        guard canStart() else { return onStop() }
        self.onStop = onStop
        let parent = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .main)
        parent.setEventHandler { [weak self] in self?.stop() }
        self.parent = parent
        parent.activate()

        // After the grant the desktop keeps this socket silent until it revokes the session.
        let desktopReader = DispatchSource.makeReadSource(fileDescriptor: desktop.fileDescriptor, queue: .main)
        desktopReader.setCancelHandler { [desktop] in try? desktop.close() }
        desktopReader.setEventHandler { [weak self] in self?.stop() }
        self.desktopReader = desktopReader
        desktopReader.activate()

        let reader = DispatchSource.makeReadSource(fileDescriptor: socket.fileDescriptor, queue: .main)
        reader.setCancelHandler { [socket] in try? socket.close() }
        reader.setEventHandler { [weak self] in
            guard let self else { return }
            do {
                try self.lines.receive(self.socket.fileDescriptor)
                self.handleCommands(onFocus)
            } catch {
                self.stop()
            }
        }
        self.reader = reader
        reader.activate()
        reply("ready")
    }

    private func handleCommands(_ onFocus: @MainActor () -> Void) {
        while lines.hasLine && onStop != nil {
            guard let command = lines.next(Command.self), command.id == id, command.type == .focus else {
                stop()
                return
            }
            onFocus()
            reply("focused")
        }
    }

    func requestRestart() {
        reply("restart")
    }

    private func reply(_ type: String) {
        let message = "{\"type\":\"\(type)\",\"id\":\"\(id)\"}\n"
        let sent = message.withCString { send(socket.fileDescriptor, $0, message.utf8.count, MSG_NOSIGNAL | MSG_DONTWAIT) }
        if sent != message.utf8.count { stop() }
    }

    private func stop() {
        let callback = onStop
        disconnect()
        // AppKit's terminateLater spins a nested loop. Leave the dispatch source
        // first so the main-actor shutdown task can run and reply to AppKit.
        RunLoop.main.perform {
            MainActor.assumeIsolated { callback?() }
        }
    }

    private func disconnect() {
        onStop = nil
        parent?.cancel()
        reader?.cancel()
        desktopReader?.cancel()
        if desktopReader == nil { try? desktop.close() }
        if reader == nil { try? socket.close() }
    }

    func close() {
        disconnect()
        try? lock.close()
    }

    private struct Lines {
        private var data = Data()
        var isEmpty: Bool { data.isEmpty }
        var hasLine: Bool { data.contains(10) }

        mutating func receive(_ fd: Int32) throws {
            var bytes = [UInt8](repeating: 0, count: 4096 - data.count)
            let count = recv(fd, &bytes, bytes.count, MSG_DONTWAIT)
            guard count > 0 else { throw Failure.closed }
            data.append(contentsOf: bytes.prefix(count))
            if data.count == 4096 && !hasLine { throw Failure.closed }
        }

        mutating func next<T: Decodable>(_ type: T.Type) -> T? {
            guard let end = data.firstIndex(of: 10) else { return nil }
            defer { data.removeSubrange(...end) }
            return try? JSONDecoder().decode(type, from: data[..<end])
        }
    }

    private static func signedPath(_ audit: Data, matching requirement: SecRequirement) -> URL? {
        var code: SecCode?
        var binary: SecStaticCode?
        var path: CFURL?
        let attributes = [kSecGuestAttributeAudit: audit] as CFDictionary
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code,
              SecCodeCheckValidity(code, [], requirement) == errSecSuccess,
              SecCodeCopyStaticCode(code, [], &binary) == errSecSuccess, let binary,
              SecCodeCopyPath(binary, [], &path) == errSecSuccess, let path
        else { return nil }
        return (path as URL).resolvingSymlinksInPath()
    }

    private static func trustedHost(_ audit: Data) -> URL? {
        let suffix = "/Contents/Resources/node/node"
        guard let node = developerID(identifier: "node", teamID: "HX7739G8FX"),
              let executable = signedPath(audit, matching: node)?.path, executable.hasSuffix(".app" + suffix)
        else { return nil }
        let host = URL(fileURLWithPath: String(executable.dropLast(suffix.count)))
        var app: SecStaticCode?
        guard let requirement = hostRequirement(for: host),
              SecStaticCodeCreateWithPath(host as CFURL, [], &app) == errSecSuccess, let app,
              SecStaticCodeCheckValidity(app, [], requirement) == errSecSuccess else { return nil }
        return host
    }

    static func isTrustedDesktop(_ peer: Peer, _ host: URL) -> Bool {
        guard let requirement = hostRequirement(for: host),
              signedPath(peer.audit, matching: requirement)?.path == host.path,
              let app = NSRunningApplication(processIdentifier: peer.pid), let executable = app.executableURL
        else { return false }
        return matchesDesktop(executable, in: host, policy: app.activationPolicy)
    }

    static func matchesDesktop(_ executable: URL, in host: URL, policy: NSApplication.ActivationPolicy) -> Bool {
        policy == .regular && executable.resolvingSymlinksInPath().path == Bundle(url: host)?.executableURL?.resolvingSymlinksInPath().path
    }

    static func approvedHostHash(_ proof: Data, key: String, version: String) -> String? {
        guard proof.count == 104, let hash = String(data: proof.prefix(40), encoding: .utf8),
              hash.wholeMatch(of: /[a-f0-9]{40}/) != nil,
              let bytes = Data(base64Encoded: key),
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: bytes),
              publicKey.isValidSignature(proof.suffix(64), for: Data("skypilot-agh-host-v1:\(version):\(hash)".utf8))
        else { return nil }
        return hash
    }

    private static var ownerPolicy: Bool {
        Bundle.main.infoDictionary?["SkyPilotAGHHostPolicy"] as? String == "device-owner-v1"
    }

    private static func desktopHash(_ host: URL) -> String? {
        var app: SecStaticCode?
        var details: CFDictionary?
        guard SecStaticCodeCreateWithPath(host as CFURL, [], &app) == errSecSuccess, let app,
              SecCodeCopySigningInformation(app, [], &details) == errSecSuccess,
              let hash = (details as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
              hash.count == 20 else { return nil }
        return hash.map { String(format: "%02x", $0) }.joined()
    }

    private static func hostRequirement(for host: URL) -> SecRequirement? {
        let info = Bundle.main.infoDictionary
        let team = info?["SkyPilotAGHHostTeamID"] as? String
        let hash = info?["SkyPilotAGHHostCDHash"] as? String
        if info?["SkyPilotAGHHostPolicy"] != nil {
            guard ownerPolicy, team == nil, hash == nil, info?["SkyPilotAGHApprovalKey"] == nil else { return nil }
            return hostRequirement(teamID: nil, cdHash: desktopHash(host))
        }
        if let key = info?["SkyPilotAGHApprovalKey"] as? String {
            let url = Bundle.main.bundleURL.deletingLastPathComponent().appending(path: "agh-host.proof")
            guard team == nil, hash == nil, let version = info?["CFBundleShortVersionString"] as? String,
                  let proof = try? Data(contentsOf: url),
                  let approved = approvedHostHash(proof, key: key, version: version) else { return nil }
            return hostRequirement(teamID: nil, cdHash: approved)
        }
        return hostRequirement(teamID: team, cdHash: hash)
    }

    static func hostRequirement(teamID: String?, cdHash: String?) -> SecRequirement? {
        let identifier = "com.agnesai.harness.desktop"
        switch (teamID, cdHash) {
        case (let team?, nil) where team.wholeMatch(of: /[A-Z0-9]{10}/) != nil:
            return developerID(identifier: identifier, teamID: team)
        case (nil, let hash?) where hash.wholeMatch(of: /[0-9a-fA-F]{40}/) != nil:
            return requirement("identifier \"\(identifier)\" and cdhash H\"\(hash)\"")
        default:
            return nil
        }
    }

    private static func developerID(identifier: String, teamID: String) -> SecRequirement? {
        requirement("""
            identifier "\(identifier)" and anchor apple generic
            and certificate 1[field.1.2.840.113635.100.6.2.6] exists
            and certificate leaf[field.1.2.840.113635.100.6.1.13] exists
            and certificate leaf[subject.OU] = "\(teamID)"
            """)
    }

    private static func requirement(_ expression: String) -> SecRequirement? {
        var result: SecRequirement?
        guard SecRequirementCreateWithString(expression as CFString, [], &result) == errSecSuccess else { return nil }
        return result
    }
}

// The rendezvous identifies a socket only. No ticket or credential is passed
// through LaunchServices, and the worker remains the peer of the transferred FD.
private extension CompanionChannel {
    static let handoffKey = "SKYPILOT_AGH_HANDOFF"

    static func localSocket(
        _ path: String, _ operation: (Int32, UnsafePointer<sockaddr>, socklen_t) -> Int32
    ) throws -> FileHandle {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure.parent }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        guard fcntl(fd, F_SETFL, O_NONBLOCK) == 0, fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else { throw Failure.parent }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                operation(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard result == 0 else { throw Failure.parent }
        return handle
    }

    static func sameApplication(_ peer: Peer) -> Bool {
        var code: SecCode?
        var binary: SecStaticCode?
        var requirement: SecRequirement?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
              SecCodeCopyStaticCode(code, [], &binary) == errSecSuccess, let binary,
              SecCodeCopyDesignatedRequirement(binary, [], &requirement) == errSecSuccess, let requirement
        else { return false }
        return signedPath(peer.audit, matching: requirement)?.path == Bundle.main.bundleURL.resolvingSymlinksInPath().path
    }

    static func handOffToApplication() throws {
        let id = UUID().uuidString
        let path = "/tmp/agh-sp-\(id).sock"
        let listener = try localSocket(path, Darwin.bind)
        defer { unlink(path); try? listener.close() }
        guard chmod(path, 0o600) == 0, listen(listener.fileDescriptor, 1) == 0 else { throw Failure.parent }
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = false
        config.addsToRecentItems = false
        config.promptsUserIfNeeded = false
        config.environment = [handoffKey: id]
        // The completion handler waits for AppKit, which starts only after authentication.
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config, completionHandler: nil)
        try waitForRead(listener.fileDescriptor, until: .now() + .seconds(12))
        let fd = accept(listener.fileDescriptor, nil, nil)
        guard fd >= 0 else { throw Failure.parent }
        defer { Darwin.close(fd) }
        guard let peer = Peer(fd), sameApplication(peer) else { throw Failure.parent }
        _ = try transferFD(on: fd, sending: 3)
        // Remain available for the reciprocal code-signature check until the app closes the link.
        try waitForRead(fd, until: .now() + .seconds(5))
    }

    static func receiveControlSocket(_ id: UUID) throws -> FileHandle {
        let link = try localSocket("/tmp/agh-sp-\(id.uuidString).sock", Darwin.connect)
        defer { try? link.close() }
        let fd = link.fileDescriptor
        guard let peer = Peer(fd), sameApplication(peer) else { throw Failure.parent }
        try waitForRead(fd, until: .now() + .seconds(5))
        return FileHandle(fileDescriptor: try transferFD(on: fd, sending: nil), closeOnDealloc: true)
    }

    // Darwin aligns SCM_RIGHTS payloads to 32 bits. Send exactly one descriptor.
    static func transferFD(on fd: Int32, sending: Int32?) throws -> Int32 {
        let size = socklen_t(MemoryLayout<cmsghdr>.size + MemoryLayout<Int32>.size)
        var control = (cmsghdr(cmsg_len: size, cmsg_level: SOL_SOCKET, cmsg_type: SCM_RIGHTS), sending ?? -1)
        var byte: UInt8 = 1
        let count = withUnsafeMutableBytes(of: &control) { bytes in
            withUnsafeMutablePointer(to: &byte) { payload in
                var vector = iovec(iov_base: payload, iov_len: 1)
                return withUnsafeMutablePointer(to: &vector) { pointer in
                    var message = msghdr(msg_name: nil, msg_namelen: 0, msg_iov: pointer, msg_iovlen: 1,
                                         msg_control: bytes.baseAddress, msg_controllen: size, msg_flags: 0)
                    if sending != nil { return sendmsg(fd, &message, MSG_NOSIGNAL) }
                    let result = recvmsg(fd, &message, 0)
                    return message.msg_controllen == size && message.msg_flags & MSG_CTRUNC == 0 ? result : -1
                }
            }
        }
        guard count == 1, control.0.cmsg_level == SOL_SOCKET, control.0.cmsg_type == SCM_RIGHTS,
              control.0.cmsg_len == size, control.1 >= 0 else { throw Failure.parent }
        return control.1
    }
}
