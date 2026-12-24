// Non-graphical test entry. This uses the production channel and never opens a capture session.
import Foundation

@main
struct ChannelProbe {
    @MainActor
    static func main() throws {
        // LaunchServices chooses the working directory. Keep the lock inside the probe fixture.
        setenv("CFFIXED_USER_HOME", Bundle.main.bundleURL.deletingLastPathComponent().path, 1)
        #if TEST_DESKTOP_PEER
        let opened = try? CompanionChannel.open(verifyDesktop: { _, _ in true })
        #else
        let opened = try? CompanionChannel.open()
        #endif
        guard let channel = opened else { exit(1) }
        // A direct child of the Node worker inherits the desktop's privacy identity.
        guard getppid() == 1 else { exit(2) }
        if Bundle.main.infoDictionary?["SkyPilotAGHHostPolicy"] as? String == "device-owner-v1" {
            // Stop before touching LocalAuthentication or the user's keychain.
            guard !channel.canStart() else { exit(3) }
            try Data().write(to: Bundle.main.bundleURL.deletingLastPathComponent().appending(path: "pending-owner"))
            channel.close()
            exit(0)
        }
        channel.start(onFocus: {
            if channel.afterRestart {
                DispatchQueue.main.async {
                    channel.requestRestart()
                    channel.close()
                    exit(0)
                }
            }
        }, onStop: {
            channel.close()
            exit(0)
        })
        RunLoop.main.run()
    }
}
