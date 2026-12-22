import AppKit
import Darwin
@preconcurrency import ScreenCaptureKit
import SkyPilotProtocol

public enum CaptureScope: Sendable, Equatable {
    case desktop
    case awaitingSelection
    case singleApp(SingleAppTarget)

    package var target: SingleAppTarget? {
        if case let .singleApp(target) = self { return target }
        return nil
    }
}

public protocol SingleAppCapturing: AnyObject, Sendable {
    func setCaptureScope(_ scope: CaptureScope, onInvalidated: @escaping @Sendable () -> Void)
}

public struct SingleAppTarget: Sendable, Equatable {
    public let pid: pid_t
    public let startTime: Int64
    public let windowID: CGWindowID
    public let bundleIdentifier: String?

    package init(pid: pid_t, startTime: Int64, windowID: CGWindowID, bundleIdentifier: String?) {
        self.pid = pid
        self.startTime = startTime
        self.windowID = windowID
        self.bundleIdentifier = bundleIdentifier
    }

    @MainActor
    public static func current() -> SingleAppTarget? {
        guard let app = NSWorkspace.shared.frontmostApplication, app.activationPolicy == .regular,
              AXWindowInspector.isValidTargetProcess(pid: app.processIdentifier),
              CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(),
              let start = processStartTime(app.processIdentifier),
              let main = AXWindowInspector.mainWindowBounds(pid: app.processIdentifier),
              let windows = CGWindowListCopyWindowInfo(
                [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
              ) as? [[String: Any]],
              let id = mainWindowID(pid: app.processIdentifier, bounds: main, windows: windows),
              !app.isTerminated, app == NSWorkspace.shared.frontmostApplication else { return nil }
        return SingleAppTarget(pid: app.processIdentifier, startTime: start, windowID: id,
                               bundleIdentifier: app.bundleIdentifier)
    }

    static func mainWindowID(pid: pid_t, bounds: CGRect, windows: [[String: Any]]) -> CGWindowID? {
        let matches = windows.filter { Self.bounds($0, pid: pid)?.integral == bounds.integral }
        guard matches.count == 1 else { return nil }
        return (matches[0][kCGWindowNumber as String] as? NSNumber)?.uint32Value
    }

    private static func processStartTime(_ pid: pid_t) -> Int64? {
        var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.size
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size,
              info.kp_proc.p_pid == pid else { return nil }
        let start = info.kp_proc.p_un.__p_starttime
        return Int64(start.tv_sec) * 1_000_000 + Int64(start.tv_usec)
    }

    private static func bounds(_ item: [String: Any], pid: pid_t) -> CGRect? {
        guard (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              item[kCGWindowLayer as String] as? Int == 0,
              item[kCGWindowIsOnscreen as String] as? Bool == true,
              AXWindowInspector.isVisibleApplicationWindow(item),
              let raw = item[kCGWindowBounds as String] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: raw)
    }

    func filter(in shareable: SCShareableContent, displayID: CGDirectDisplayID) throws -> SCContentFilter {
        guard let display = shareable.displays.first(where: { $0.displayID == displayID }),
              let app = shareable.applications.first(where: { $0.processID == pid }),
              shareable.windows.contains(where: {
                  $0.windowID == windowID && $0.owningApplication?.processID == pid && $0.isOnScreen
              }), Self.processStartTime(pid) == startTime else {
            throw ScreenStreamCaptureError.singleAppUnavailable
        }
        return SCContentFilter(display: display, including: [app], exceptingWindows: [])
    }

    public func currentGeometry() -> DisplayGeometry? {
        currentCrop()?.geometry
    }

    func currentCrop() -> SingleAppCrop? {
        guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(),
              let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
              let window = windows.first else { return nil }
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success else { return nil }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return nil }
        let displays = ids.prefix(Int(count)).compactMap { id -> DisplayGeometry? in
            let bounds = CGDisplayBounds(id)
            guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return nil }
            return DisplayGeometry(id: id, originX: bounds.minX, originY: bounds.minY,
                                   widthPoints: bounds.width, heightPoints: bounds.height,
                                   scaleFactor: Double(mode.pixelWidth) / Double(mode.width))
        }
        return crop(window: window, startTime: Self.processStartTime(pid), displays: displays)
    }

    func crop(window: [String: Any], startTime: Int64?, displays: [DisplayGeometry]) -> SingleAppCrop? {
        guard startTime == self.startTime, (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID,
              let frame = Self.bounds(window, pid: pid),
              let id = MultiDisplayCompositor.primaryDisplayID(for: frame, in: displays),
              let display = displays.first(where: { $0.id == id }) else { return nil }
        let clipped = frame.intersection(CGRect(x: display.originX, y: display.originY,
                                                width: display.widthPoints, height: display.heightPoints))
        let geometry = DisplayGeometry(id: id, originX: clipped.minX, originY: clipped.minY, widthPoints: clipped.width,
                                       heightPoints: clipped.height, scaleFactor: display.scaleFactor)
        return SingleAppCrop(window: frame, geometry: geometry,
                             sourceRect: clipped.offsetBy(dx: -display.originX, dy: -display.originY))
    }
}

struct SingleAppCrop: Sendable, Equatable {
    private static let background = CGColor(gray: 0, alpha: 1)
    let window: CGRect
    let geometry: DisplayGeometry
    let sourceRect: CGRect

    func configuration(maxWidthPx: Int, fps: Double) -> SCStreamConfiguration {
        let config = ScreenStreamCapturer.makeStreamConfiguration(
            geometry: geometry, maxWidthPx: maxWidthPx, fps: fps, capturesSystemAudio: false
        )
        config.sourceRect = sourceRect
        config.ignoreShadowsDisplay = true
        config.backgroundColor = Self.background
        return config
    }
}
