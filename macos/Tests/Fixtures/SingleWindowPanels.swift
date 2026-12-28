import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let area = NSScreen.screens[0].visibleFrame
let origin = NSPoint(x: area.minX + 40, y: area.minY + 40)
func panel(_ color: NSColor, side: CGFloat) -> NSPanel {
    let frame = NSRect(x: origin.x - side / 2 + 80, y: origin.y - side / 2 + 80, width: side, height: side)
    let w = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    w.hidesOnDeactivate = false
    w.isOpaque = true
    w.ignoresMouseEvents = true
    w.hasShadow = false
    w.backgroundColor = color
    w.animationBehavior = .none
    return w
}
let a = panel(.red, side: 160)
let b = panel(.blue, side: 88)
a.orderBack(nil)
b.order(.above, relativeTo: a.windowNumber)
a.displayIfNeeded()
b.displayIfNeeded()
FileHandle.standardInput.readabilityHandler = { input in
    let command = input.availableData.first
    DispatchQueue.main.async {
        if command == 1 {
            a.setFrame(a.frame.insetBy(dx: -12, dy: -12).offsetBy(dx: 16, dy: 16), display: true)
        } else {
            a.orderOut(nil)
        }
    }
}
print(getpid(), a.windowNumber, b.windowNumber)
fflush(stdout)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 14))
