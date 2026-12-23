// Non-graphical test entry. This uses the production channel and never opens a capture session.
import Foundation

@main
struct ChannelProbe {
    @MainActor
    static func main() throws {
        #if TEST_DESKTOP_PEER
        let opened = try? CompanionChannel.open(verifyDesktop: { _, _ in true })
        #else
        let opened = try? CompanionChannel.open()
        #endif
        guard let channel = opened else { exit(1) }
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
