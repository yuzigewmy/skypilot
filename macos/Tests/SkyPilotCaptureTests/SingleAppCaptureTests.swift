import CoreGraphics
import CoreImage
import Foundation
import os
import Testing
@testable import SkyPilotCapture
import SkyPilotProtocol

@Suite("Single-app privacy capture")
struct SingleAppCaptureTests {
    private let target = SingleAppTarget(pid: 22, startTime: 123456, windowID: 9, bundleIdentifier: "test.target")
    private let displays = [
        DisplayGeometry(id: 1, originX: 0, originY: 0, widthPoints: 1440, heightPoints: 900, scaleFactor: 1),
        DisplayGeometry(id: 2, originX: -800, originY: -80, widthPoints: 800, heightPoints: 600, scaleFactor: 2)
    ]

    private func window(_ frame: CGRect, pid: Int = 22, id: Int = 9, visible: Bool = true) -> [String: Any] {
        [
            kCGWindowOwnerPID as String: pid, kCGWindowNumber as String: id, kCGWindowLayer as String: 0,
            kCGWindowIsOnscreen as String: visible, kCGWindowBounds as String: frame.dictionaryRepresentation
        ]
    }

    // Build Tests/Fixtures/SingleWindowPanels.swift with swiftc. Only the fixture process is shared.
    @Test("Overlapping panels from the same process stay out of every capture path",
          .enabled(if: ProcessInfo.processInfo.environment["SKYPILOT_TEST_WINDOW_HELPER"] != nil))
    func selectedWindowPixels() async throws {
        let panels = Process()
        panels.executableURL = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["SKYPILOT_TEST_WINDOW_HELPER"]))
        let input = Pipe(), output = Pipe()
        panels.standardInput = input
        panels.standardOutput = output
        try panels.run()
        defer { if panels.isRunning { panels.terminate() } }
        let ids = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
            .split(whereSeparator: \.isWhitespace).compactMap { Int($0) }
        try #require(ids.count == 3 && ids[0] == panels.processIdentifier && ids[1] != ids[2])
        let pid = panels.processIdentifier
        let start = try #require(SingleAppTarget.processStartTime(pid))
        let target = SingleAppTarget(pid: pid, startTime: start, windowID: CGWindowID(ids[1]), bundleIdentifier: nil)
        let capture = ScreenStreamCapturer()
        let channels = OSAllocatedUnfairLock(initialState: [[Bool]]())
        capture.setSharingHandler { screen, audio in channels.withLock { $0.append([screen, audio]) } }
        let samples = OSAllocatedUnfairLock(initialState: [CapturedScreenFrame]())
        let lost = OSAllocatedUnfairLock(initialState: false)
        capture.setCaptureScope(.singleApp(target)) { lost.withLock { $0 = true } }
        try await capture.start(excludedWindowIDs: [], fps: 3) { frame in samples.withLock { $0.append(frame) } }
        func waitFor(_ condition: () -> Bool) async throws {
            for _ in 0..<150 {
                if condition() { return }
                try await Task.sleep(for: .milliseconds(20))
            }
            Issue.record("Window capture did not reach the expected state")
        }
        try await waitFor { samples.withLock { !$0.isEmpty } }
        let still = await capture.captureNow()
        let zoom = if let still {
            await capture.captureReticle(at: .init(x: 500, y: 500), in: still.geometry, generation: still.displayGeneration)
        } else { nil as Data? }
        try input.fileHandleForWriting.write(contentsOf: Data([1]))
        try await waitFor { samples.withLock { $0.last?.geometry.widthPoints == 184 } }
        try input.fileHandleForWriting.write(contentsOf: Data([2]))
        try await waitFor { lost.withLock { $0 } }
        #expect(channels.withLock { $0.first } == [true, false])
        #expect(channels.withLock { $0.last } == [false, false])
        #expect(await capture.captureNow() == nil)
        await capture.stop()
        let frames = samples.withLock { $0 }
        let initial = try #require(frames.first)
        let moved = try #require(frames.last)
        #expect(initial.geometry.widthPoints == 160 && moved.displayGeneration > initial.displayGeneration)
        #expect(moved.geometry.originX == initial.geometry.originX + 4)
        #expect(still?.frameId != initial.frameId)
        let images = frames.map(\.jpegData) + [try #require(still?.jpegData), try #require(zoom)]
        let context = CIContext(options: [.useSoftwareRenderer: true])
        for (path, data) in images.enumerated() {
            let image = try #require(CIImage(data: data))
            let stride = Int(image.extent.width) * 4
            var rgba = [UInt8](repeating: 0, count: stride * Int(image.extent.height))
            context.render(image, toBitmap: &rgba, rowBytes: stride, bounds: image.extent,
                           format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
            let pixels = Swift.stride(from: 0, to: rgba.count, by: 4)
            let pixelsFromB = pixels.filter { rgba[$0 + 2] > 150 && rgba[$0] < 80 }.count
            let pixelsFromA = pixels.filter { rgba[$0] > 150 && rgba[$0 + 2] < 80 }.count
            print("selectedWindowPixels", path, "A", pixelsFromA, "B", pixelsFromB)
            #expect(pixelsFromA > 1000, "missing selected panel in sample \(path)")
            #expect(pixelsFromB == 0, "covered panel leaked into sample \(path)")
        }
    }

    @Test("Only the foreground application's unambiguous main window can be selected")
    func selection() {
        let main = CGRect(x: 40, y: 80, width: 900, height: 640)
        let unrelated = [window(main, pid: 11), window(main, visible: false), window(main.offsetBy(dx: 80, dy: 0))]
        #expect(SingleAppTarget.mainWindowID(pid: 22, bounds: main, windows: unrelated) == nil)
        let match = unrelated + [window(main)]
        #expect(SingleAppTarget.mainWindowID(pid: 22, bounds: main, windows: match) == 9)
        #expect(SingleAppTarget.mainWindowID(pid: 22, bounds: main, windows: match + [window(main, id: 12)]) == nil)
    }

    @Test("The main-window crop follows moves, clips to the largest overlap and uses display-local source points")
    func movingWindow() throws {
        let left = window(CGRect(x: -350, y: 30, width: 420, height: 500))
        let crop = try #require(target.crop(window: left, startTime: 123456, displays: displays))
        #expect(crop.geometry == DisplayGeometry(id: 2, originX: -350, originY: 30, widthPoints: 350,
                                                 heightPoints: 490, scaleFactor: 2))
        let config = crop.configuration(maxWidthPx: 1152, fps: 3)
        #expect(config.sourceRect == CGRect(x: 450, y: 110, width: 350, height: 490))
        #expect(config.width == 700 && config.height == 980)
        #expect(!config.capturesAudio && !config.showsCursor)
        #expect(CoordinateMapper.toScreenPoint(.init(x: 0, y: 0), in: crop.geometry) == CGPoint(x: -350, y: 30))

        let right = window(CGRect(x: -70, y: -80, width: 490, height: 340))
        let moved = try #require(target.crop(window: right, startTime: 123456, displays: displays))
        #expect(moved.geometry.id == 1 && moved.geometry.scaleFactor == 1)
        #expect(moved.configuration(maxWidthPx: 1152, fps: 3).sourceRect == CGRect(x: 0, y: 0, width: 420, height: 260))
        let capture = ScreenStreamCapturer(preflightScreenCapture: { false })
        let initial = capture.allocateFrameMetadata(for: crop.geometry)
        #expect(capture.allocateFrameMetadata(for: moved.geometry).displayGeneration > initial.displayGeneration)
    }

    @Test("A new process at the same PID, a different owner, another window or a hidden target cannot supply pixels")
    func identity() {
        let bounds = CGRect(x: 10, y: 10, width: 300, height: 200)
        for start in [Int64(123457), nil] {
            #expect(target.crop(window: window(bounds), startTime: start, displays: displays) == nil)
        }
        for info in [window(bounds, pid: 23), window(bounds, id: 8), window(bounds, visible: false),
                     window(bounds.offsetBy(dx: 2000, dy: 0)), [:]] {
            #expect(target.crop(window: info, startTime: 123456, displays: displays) == nil)
        }
    }

    @Test("An opaque foreign window cannot hide a target password field from the scoped scan")
    func redaction() {
        let bounds = CGRect(x: 10, y: 10, width: 300, height: 200)
        let field = CGRect(x: 10, y: 24, width: 150, height: 28)
        let rects = AXWindowInspector.visibleSecureFieldRects(
            windows: [(11, bounds, true), (22, bounds, true)], targetPID: 22
        ) { pid, _ in
            #expect(pid == 22)
            return [field]
        }
        #expect(rects == [field])
    }

    @Test("Stop, peek, reticle and immediate refresh cannot regain desktop or computer audio")
    func stopped() async {
        let capture = ScreenStreamCapturer(preflightScreenCapture: {
            Issue.record("Unexpected attempt to start desktop capture")
            return false
        })
        for scope in [CaptureScope.singleApp(target), .awaitingSelection] {
            capture.setCaptureScope(scope) { Issue.record("Ordinary shutdown should not invalidate the target") }
            await capture.setSystemAudioEnabled(true)
            #expect(!capture.systemAudioEnabledForTesting)
            await capture.stop()
            #expect(await capture.captureNow() == nil)
            #expect(await capture.switchActiveDisplay(displayID: 1, isPeeking: true) == nil)
            #expect(await capture.captureReticle(at: .init(x: 500, y: 500), in: displays[0], generation: 1) == nil)
        }
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) {
            try await capture.start(excludedWindowIDs: []) { _ in Issue.record("Unexpected frame") }
        }
        capture.setCaptureScope(.desktop) {}
        await capture.setSystemAudioEnabled(true)
        #expect(capture.systemAudioEnabledForTesting)
    }

    @Test("Stale loss callbacks cannot revoke a new selection, even after selecting the same app again")
    func loss() async {
        let capture = ScreenStreamCapturer(preflightScreenCapture: { false })
        let callbacks = OSAllocatedUnfairLock(initialState: 0)
        capture.setCaptureScope(.singleApp(target)) { Issue.record("Stale invalidation") }
        let old = capture.streamGeneration
        let initial = capture.allocateFrameMetadata(for: displays[0])
        capture.setCaptureScope(.desktop) {}
        capture.setCaptureScope(.singleApp(target)) { callbacks.withLock { $0 += 1 } }
        let current = capture.streamGeneration
        #expect(current != old)
        #expect(capture.allocateFrameMetadata(for: displays[0]).displayGeneration > initial.displayGeneration)
        capture.handleStreamDidStop(streamGeneration: old)
        #expect(callbacks.withLock { $0 } == 0)
        capture.handleStreamDidStop(streamGeneration: current)
        capture.handleStreamDidStop(streamGeneration: current)
        #expect(callbacks.withLock { $0 } == 1)
        await capture.stop()
        await #expect(throws: ScreenStreamCaptureError.singleAppUnavailable) {
            try await capture.start(excludedWindowIDs: []) { _ in Issue.record("Unexpected frame") }
        }
        #expect(await capture.captureNow() == nil)
    }

    @Test("A denied start cannot silently enable ordinary desktop retries")
    func permission() async {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        let capture = ScreenStreamCapturer(preflightScreenCapture: {
            attempts.withLock { $0 += 1 }
            return false
        })
        capture.setCaptureScope(.singleApp(target)) {}
        await #expect(throws: ScreenStreamCaptureError.screenRecordingPermissionRequired) {
            try await capture.start(excludedWindowIDs: []) { _ in Issue.record("Unexpected frame") }
        }
        await capture.updateExcludedWindows([2, 3])
        #expect(await capture.captureNow() == nil)
        #expect(attempts.withLock { $0 } == 1)
    }

    @Test("A reticle captured before an interruption or crop change is stale even without a new video frame")
    func delayedReticle() {
        var order = ScreenStreamCapturer.FrameOrder<Int>()
        let captured = ContinuousClock.now
        #expect(order.isFresh(captured))
        order.invalidate(at: captured + .milliseconds(1))
        #expect(!order.isFresh(captured))
        let next = captured + .milliseconds(2)
        #expect(order.isFresh(next))
        #expect(order.commit(next) == true)
    }
}
