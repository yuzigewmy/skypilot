import Testing
import Foundation
import CoreGraphics
@testable import SkyPilotProtocol

@Suite("SkyPilotProtocol Wire, CoordinateMapper & ClientFrameFence Tests")
struct ProtocolAndFenceTests {
    private var encoder: JSONEncoder {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        return enc
    }

    private var decoder: JSONDecoder {
        JSONDecoder()
    }

    // MARK: - ClientEnvelope Wire Tests

    @Test("Document navigation retains its dispatch mode and current bundle on the wire")
    func returnToSourceWire() throws {
        let input = Data(#"{"type":"command.dispatch","commandId":"return","basisFrameId":1,"basisCaptureNtpMs":10,"displayGeneration":1,"op":"ready","requiredBundleId":"test.app","targetMode":"documentNavigation","action":{"kind":"hotkey","keys":["Command","Tab"]}}"#.utf8)
        let data = try encoder.encode(decoder.decode(ServerEnvelope.self, from: input))
        let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(json["targetMode"] as? String == "documentNavigation")
        #expect(json["requiredBundleId"] as? String == "test.app")
    }

    @Test("Routine clicks bind to their app while ordinary clicks omit the bundle")
    func routineClickWire() throws {
        for bundle in [nil, "test.editor"] as [String?] {
            let click = CommandDispatchPayload(
                commandId: "step", basisFrameId: 2, basisCaptureNtpMs: 10, displayGeneration: 1,
                op: .ready, requiredBundleId: bundle,
                action: .click(point: .init(x: 40, y: 60), button: .left, clickCount: 1)
            )
            let data = try encoder.encode(ServerEnvelope.commandDispatch(click))
            let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(json["requiredBundleId"] as? String == bundle)
            #expect(try decoder.decode(ServerEnvelope.self, from: data) == .commandDispatch(click))
        }
    }

    @Test("A launch notice identifies one application or a default HTTP(S) handler")
    func applicationOpenedWire() throws {
        let frame = MediaFramePayload(
            frameId: 1, captureNtpMs: 1, displayGeneration: 1, widthPx: 2, heightPx: 2,
            jpegBase64: "YQ==", activeBrowser: "com.google.Chrome", supportsApplicationOpened: true
        )
        let data = try encoder.encode(ClientEnvelope.mediaFrame(frame))
        #expect(try decoder.decode(ClientEnvelope.self, from: data).mediaFrameValue == frame)
        for fields in [#""appName":"Google Chrome""#, #""urlScheme":"http""#, #""urlScheme":"https""#] {
            let json = Data("{\"type\":\"application.opened\",\(fields)}".utf8)
            let notice = try decoder.decode(ServerEnvelope.self, from: json)
            #expect(try decoder.decode(ServerEnvelope.self, from: encoder.encode(notice)) == notice)
        }
        let tooLong = String(repeating: "a", count: 81)
        for fields in [#""appName":"""#, "\"appName\":\"\(tooLong)\"", #""urlScheme":"file""#,
                       #""appName":"Safari","urlScheme":"http""#] {
            let json = Data("{\"type\":\"application.opened\",\(fields)}".utf8)
            #expect(throws: DecodingError.self) { try decoder.decode(ServerEnvelope.self, from: json) }
        }
    }

    @Test("Inspect preserves optional composite coordinates, client timestamps and reticle JPEG data")
    func reticleWire() throws {
        for json in [
            #"{"kind":"inspect"}"#,
            #"{"includeUserReference":true,"kind":"inspect"}"#,
            #"{"kind":"inspect","localOnly":true}"#,
            #"{"kind":"inspect","point":{"x":62,"y":800}}"#
        ] {
            let action = try decoder.decode(DesktopAction.self, from: Data(json.utf8))
            #expect(try String(decoding: encoder.encode(action), as: UTF8.self) == json)
        }
        for json in [
            #"{"type":"media.frame","frameId":7,"captureNtpMs":45,"displayGeneration":3,"widthPx":2,"heightPx":2,"jpegBase64":"YQ==","sentAtNtpMs":91}"#,
            #"{"type":"command.result","commandId":"cmd","status":"ok","actionCompletedAtNtpMs":72}"#,
            #"{"type":"command.result","commandId":"inspect","status":"ok","userPoint":{"x":123,"y":456}}"#,
            #"{"type":"command.result","commandId":"inspect","status":"ok","reticleJpegBase64":"YQ=="}"#
        ] {
            let data = Data(json.utf8)
            let message = try decoder.decode(ClientEnvelope.self, from: data)
            let encoded = try encoder.encode(message)
            #expect(try JSONSerialization.jsonObject(with: encoded) as? NSDictionary == JSONSerialization.jsonObject(with: data) as? NSDictionary)
        }
    }

    @Test("Instant actions and the foreground bundle survive wire round trips")
    func instantActionWire() throws {
        let frame = MediaFramePayload(
            frameId: 1, captureNtpMs: 43, displayGeneration: 1, widthPx: 123, heightPx: 45,
            jpegBase64: "YWJj", frontmostBundleId: "com.apple.Safari"
        )
        let data = try encoder.encode(ClientEnvelope.mediaFrame(frame))
        #expect(try decoder.decode(ClientEnvelope.self, from: data).mediaFrameValue == frame)
        let cases: [(String, DesktopAction)] = [
            (#"{"kind":"hotkey","keys":["Command","r"],"requiredBrowserBundleId":"com.apple.Safari"}"#,
             .hotkey(keys: ["Command", "r"], requiredBrowserBundleId: "com.apple.Safari")),
            (#"{"kind":"authorize_open","appName":"Safari"}"#, .authorizeOpen(appName: "Safari"))
        ]
        for (json, action) in cases {
            #expect(try decoder.decode(DesktopAction.self, from: Data(json.utf8)) == action)
            #expect(try decoder.decode(DesktopAction.self, from: encoder.encode(action)) == action)
        }
    }

    @Test("Single-display visual hints round-trip, while unannotated frames retain their original wire shape")
    func visualHints() throws {
        let rect = NormalizedRect(x1: 25, y1: 0, x2: 933, y2: 800)
        for (box, busy) in [(nil, nil), (rect, nil), (nil, true), (rect, true)] as [(NormalizedRect?, Bool?)] {
            let payload = MediaFramePayload(
                frameId: 1, captureNtpMs: 43, displayGeneration: 1, widthPx: 123, heightPx: 45,
                jpegBase64: "YWJj", changedRect: box, busyAnimation: busy
            )
            let data = try encoder.encode(ClientEnvelope.mediaFrame(payload))
            let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect((json["changedRect"] != nil) == (box != nil))
            #expect(json["busyAnimation"] as? Bool == busy)
            #expect(try decoder.decode(ClientEnvelope.self, from: data).mediaFrameValue == payload)
        }
    }

    @Test("ClientEnvelope round-trips each message type and rejects invalid decoded display dimensions")
    func clientEnvelopeRoundTripsAllCasesAndExactJSONShape() throws {
        let display = DisplayGeometry(
            id: 69733382,
            originX: 0,
            originY: 0,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 2.0
        )

        let envelopes: [(ClientEnvelope, String)] = [
            (
                .sessionStart(
                    sessionId: "sess_01",
                    display: display,
                    customInstructions: "Guide smoothly",
                    voiceName: "Aoede",
                    singleWindow: true
                ),
                "session.start"
            ),
            (
                .sessionStart(
                    sessionId: "sess_02",
                    display: display,
                    customInstructions: nil,
                    voiceName: nil
                ),
                "session.start"
            ),
            (
                .mediaAudio(pcm16Base64: "AAAA//8=", sampleRate: 16000),
                "media.audio"
            ),
            (
                .mediaAudioEnd,
                "media.audio_end"
            ),
            (
                .mediaPlayed(playbackId: "chunk-1"),
                "media.played"
            ),
            (
                .mediaFrame(
                    frameId: 42,
                    captureNtpMs: 1_797_916_161_000,
                    displayGeneration: 1,
                    widthPx: 1440,
                    heightPx: 935,
                    jpegBase64: "/9j/4AAQSkZJRg=="
                ),
                "media.frame"
            ),
            (
                .inputText(text: "Open Export dialog", inputId: UUID()),
                "input.text"
            ),
            (
                .inputText(text: "Open Export dialog"),
                "input.text"
            ),
            (
                .inputNack(
                    revision: 3,
                    scope: .pointer,
                    observedAtNtpMs: 1_797_916_162_500,
                    latestValidFrameId: 43
                ),
                "input.nack"
            ),
            (
                .inputNack(
                    revision: 4,
                    scope: .escape,
                    observedAtNtpMs: 1_797_916_163_000,
                    latestValidFrameId: 44
                ),
                "input.nack"
            ),
            (
                .commandResult(
                    commandId: "cmd_01",
                    status: .skippedStale,
                    detail: "Frame older than NACK revision 3",
                    axSnapshot: nil
                ),
                "command.result"
            ),
            (
                .commandResult(
                    commandId: "cmd_02",
                    status: .blockedSafety,
                    detail: "macOS Secure Input is active",
                    axSnapshot: nil
                ),
                "command.result"
            ),
            (
                .commandResult(
                    commandId: "cmd_03",
                    status: .cancelledByUser,
                    detail: nil,
                    axSnapshot: "AXWindow \"Finder\""
                ),
                "command.result"
            ),
            (
                .confirmDecision(confirmId: "cfm_99", approved: true),
                "confirm.decision"
            )
        ]

        for (envelope, expectedType) in envelopes {
            let data = try encoder.encode(envelope)
            let raw = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(raw["type"] as? String == expectedType)

            let decoded = try decoder.decode(ClientEnvelope.self, from: data)
            #expect(decoded == envelope)
        }

        // Verify raw wire values for CommandResultStatus and InterruptionScope
        #expect(CommandResultStatus.ok.rawValue == "ok")
        #expect(CommandResultStatus.skippedStale.rawValue == "skipped_stale")
        #expect(CommandResultStatus.blockedSafety.rawValue == "blocked_safety")
        #expect(CommandResultStatus.cancelledByUser.rawValue == "cancelled_by_user")
        #expect(CommandResultStatus.error.rawValue == "error")

        #expect(InterruptionScope.pointer.rawValue == "pointer")
        #expect(InterruptionScope.keyboard.rawValue == "keyboard")
        #expect(InterruptionScope.click.rawValue == "click")
        #expect(InterruptionScope.escape.rawValue == "escape")

        // Verify DisplayGeometry decodes even if originX/originY are omitted in gateway JSON
        let minimalSessionStart = Data("""
        {
          "type": "session.start",
          "sessionId": "sess_min",
          "display": {
            "id": 1,
            "widthPoints": 1440,
            "heightPoints": 900,
            "scaleFactor": 2
          }
        }
        """.utf8)
        let parsedMin = try decoder.decode(ClientEnvelope.self, from: minimalSessionStart)
        #expect(
            parsedMin == .sessionStart(
                sessionId: "sess_min",
                display: DisplayGeometry(
                    id: 1,
                    originX: 0,
                    originY: 0,
                    widthPoints: 1440,
                    heightPoints: 900,
                    scaleFactor: 2
                ),
                customInstructions: nil,
                voiceName: nil
            )
        )

        // Finding 4: Reject non-positive display geometry on JSON decode
        let invalidDisplayPayloads = [
            #"{"id":1,"originX":0,"originY":0,"widthPoints":0,"heightPoints":900,"scaleFactor":2}"#,
            #"{"id":1,"originX":0,"originY":0,"widthPoints":1440,"heightPoints":-10,"scaleFactor":2}"#,
            #"{"id":1,"originX":0,"originY":0,"widthPoints":1440,"heightPoints":900,"scaleFactor":0}"#
        ]
        for badDisplay in invalidDisplayPayloads {
            #expect(throws: DecodingError.self) {
                try decoder.decode(DisplayGeometry.self, from: Data(badDisplay.utf8))
            }
            let wrappedEnvelope = #"{"type":"session.start","sessionId":"s1","display":\#(badDisplay)}"#
            #expect(throws: DecodingError.self) {
                try decoder.decode(ClientEnvelope.self, from: Data(wrappedEnvelope.utf8))
            }
        }
    }

    // MARK: - DesktopAction (All 19 Kinds) Wire & Validation Tests

    @Test("DesktopAction round-trips all 19 kinds with exact gateway schema parity and decode validation")
    func desktopActionRoundTripsAllNineteenKindsAndExactCamelCaseKeys() throws {
        let p1 = NormalizedPoint(x: 120, y: 340)
        let p2 = NormalizedPoint(x: 680, y: 720)
        let p3 = NormalizedPoint(x: 400, y: 500)
        let rect = NormalizedRect(x1: 100, y1: 150, x2: 450, y2: 320)

        let cases: [(DesktopAction, String, Set<String>)] = [
            (
                .move(point: p1, preset: .balanced),
                "move",
                ["kind", "point", "preset"]
            ),
            (
                .click(point: p1, button: .left),
                "click",
                ["kind", "point", "button"]
            ),
            (
                .doubleClick(point: p1),
                "double_click",
                ["kind", "point"]
            ),
            (
                .rightClick(point: p2),
                "right_click",
                ["kind", "point"]
            ),
            (
                .drag(from: p1, to: p2, waypoints: [p3]),
                "drag",
                ["kind", "from", "to", "waypoints"]
            ),
            (
                .scroll(point: p1, deltaX: -15, deltaY: 240),
                "scroll",
                ["kind", "point", "deltaX", "deltaY"]
            ),
            (
                .type(text: "SkyPilot", point: p1, pressEnter: true, clearFirst: true),
                "type",
                ["kind", "point", "text", "pressEnter", "clearFirst"]
            ),
            (
                .hotkey(keys: ["cmd", "shift", "p"]),
                "hotkey",
                ["kind", "keys"]
            ),
            (
                .hold(point: p1, button: .right, keys: ["Shift"]),
                "hold",
                ["kind", "point", "button", "keys"]
            ),
            (.release, "release", ["kind"]),
            (.angle(degrees: -123.5), "angle", ["kind", "degrees"]),
            (
                .wait(milliseconds: 350),
                "wait",
                ["kind", "milliseconds"]
            ),
            (
                .inspect,
                "inspect",
                ["kind"]
            ),
            (
                .confirm(
                    confirmId: "cfm_01",
                    point: p1,
                    title: "Delete selected archive?",
                    timeoutMs: 12000
                ),
                "confirm",
                ["kind", "confirmId", "point", "title", "timeoutMs"]
            ),
            (
                .ink(
                    id: "ink_01",
                    tool: .highlighter,
                    points: [p1, p3, p2],
                    colorHex: "#FFD60A",
                    lineWidth: 14.0
                ),
                "ink",
                ["kind", "id", "tool", "points", "colorHex", "lineWidth"]
            ),
            (
                .shape(
                    id: "shape_01",
                    shape: .box,
                    rect: rect,
                    points: [p1, p2],
                    colorHex: "#0A84FF",
                    fillHex: "#0A84FF22",
                    lineWidth: 3.0
                ),
                "shape",
                ["kind", "id", "shape", "rect", "points", "colorHex", "fillHex", "lineWidth"]
            ),
            (
                .platter(
                    id: "plat_01",
                    rect: rect,
                    title: "Export Shortcut",
                    body: "Click [[sf:square.and.arrow.up]] in the toolbar",
                    tintHex: "#1C1C1E",
                    cornerRadius: 18.0
                ),
                "platter",
                ["kind", "id", "rect", "title", "body", "tintHex", "cornerRadius"]
            ),
            (
                .label(
                    id: "lbl_01",
                    point: p1,
                    text: "Press [[sf:command]] + K",
                    style: "callout",
                    colorHex: "#FFFFFF",
                    emphasized: true
                ),
                "label",
                ["kind", "id", "point", "text", "style", "colorHex", "emphasized"]
            ),
            (
                .clearAnnotations(targetId: "ink_01"),
                "clear_annotations",
                ["kind", "targetId"]
            )
        ]

        #expect(cases.count == 19)

        for (action, expectedKind, expectedKeys) in cases {
            let data = try encoder.encode(action)
            let raw = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(raw["kind"] as? String == expectedKind)
            #expect(Set(raw.keys) == expectedKeys)

            let decoded = try decoder.decode(DesktopAction.self, from: data)
            #expect(decoded == action)
        }

        // Verify minimal gateway payloads ( including polyline with points and no rect ) decode cleanly
        let minimalGatewayPayloads: [(String, DesktopAction)] = [
            (
                #"{"kind":"click","point":{"x":500,"y":500}}"#,
                .click(point: NormalizedPoint(x: 500, y: 500), button: .left)
            ),
            (
                #"{"kind":"type","text":"hello","pressEnter":false}"#,
                .type(text: "hello", point: nil, pressEnter: false, clearFirst: false)
            ),
            (
                #"{"kind":"shape","shape":"polyline","points":[{"x":10,"y":20},{"x":100,"y":200}]}"#,
                .shape(
                    id: nil,
                    shape: .polyline,
                    rect: nil,
                    points: [NormalizedPoint(x: 10, y: 20), NormalizedPoint(x: 100, y: 200)],
                    colorHex: nil,
                    fillHex: nil,
                    lineWidth: nil
                )
            ),
            (
                #"{"kind":"wait","milliseconds":0}"#,
                .wait(milliseconds: 0)
            ),
            (
                #"{"kind":"platter","rect":{"x1":0,"y1":0,"x2":100,"y2":100},"title":"T","body":"B","cornerRadius":0}"#,
                .platter(
                    id: nil,
                    rect: NormalizedRect(x1: 0, y1: 0, x2: 100, y2: 100),
                    title: "T",
                    body: "B",
                    tintHex: nil,
                    cornerRadius: 0
                )
            ),
            (
                #"{"kind":"clear_annotations"}"#,
                .clearAnnotations(targetId: nil)
            )
        ]

        for (json, expected) in minimalGatewayPayloads {
            let decoded = try decoder.decode(DesktopAction.self, from: Data(json.utf8))
            #expect(decoded == expected)
        }

        // Finding 2: Strict integer scroll deltaX/deltaY (no SIGILL on 1e30, reject fractional 12.5)
        let invalidScrollPayloads = [
            #"{"kind":"scroll","point":{"x":10,"y":10},"deltaX":1e30,"deltaY":0}"#,
            #"{"kind":"scroll","point":{"x":10,"y":10},"deltaX":0,"deltaY":-1e30}"#,
            #"{"kind":"scroll","point":{"x":10,"y":10},"deltaX":12.5,"deltaY":0}"#,
            #"{"kind":"scroll","point":{"x":10,"y":10},"deltaX":0,"deltaY":-0.25}"#
        ]
        for badScroll in invalidScrollPayloads {
            #expect(throws: DecodingError.self) {
                try decoder.decode(DesktopAction.self, from: Data(badScroll.utf8))
            }
        }

        // Finding 3: Strict schema parity validations on decode
        let invalidActionPayloads = [
            #"{"kind":"teleport"}"#,
            #"{"kind":"hotkey","keys":[]}"#,
            #"{"kind":"hold","keys":["Shift"]}"#,
            #"{"kind":"hold","point":{"x":1,"y":1}}"#,
            #"{"kind":"angle","degrees":-361}"#,
            #"{"kind":"angle","degrees":360.1}"#,
            #"{"kind":"ink","tool":"pen","points":[]}"#,
            #"{"kind":"ink","tool":"pen","points":[{"x":1,"y":2}],"lineWidth":0}"#,
            #"{"kind":"ink","tool":"pen","points":[{"x":1,"y":2}],"lineWidth":-3}"#,
            #"{"kind":"wait","milliseconds":-1}"#,
            #"{"kind":"confirm","confirmId":"","point":{"x":10,"y":10},"title":"T","timeoutMs":1000}"#,
            #"{"kind":"confirm","confirmId":"c1","title":"Missing point","timeoutMs":1000}"#,
            #"{"kind":"confirm","confirmId":"c1","point":{"x":10,"y":10},"title":"Missing timeout"}"#,
            #"{"kind":"confirm","confirmId":"c1","point":{"x":10,"y":10},"title":"Zero timeout","timeoutMs":0}"#,
            #"{"kind":"confirm","confirmId":"c1","point":{"x":10,"y":10},"title":"Negative timeout","timeoutMs":-5}"#,
            #"{"kind":"shape","shape":"box"}"#,
            #"{"kind":"shape","shape":"circle","points":[{"x":10,"y":10},{"x":20,"y":20}]}"#,
            #"{"kind":"shape","shape":"polyline"}"#,
            #"{"kind":"shape","shape":"polyline","points":[{"x":10,"y":10}]}"#,
            #"{"kind":"shape","shape":"box","rect":{"x1":0,"y1":0,"x2":10,"y2":10},"points":[{"x":10,"y":10}]}"#,
            #"{"kind":"shape","shape":"box","rect":{"x1":0,"y1":0,"x2":10,"y2":10},"lineWidth":0}"#,
            #"{"kind":"platter","rect":{"x1":0,"y1":0,"x2":10,"y2":10},"title":"T","body":"B","cornerRadius":-1}"#
        ]
        for badAction in invalidActionPayloads {
            #expect(throws: DecodingError.self) {
                try decoder.decode(DesktopAction.self, from: Data(badAction.utf8))
            }
        }
    }

    // MARK: - ServerEnvelope Wire Tests

    @Test("statusRoundTrip preserves legacy and versioned task messages on both clients")
    func statusRoundTrip() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../gateway/test/fixtures/task-status.json")
        let messages = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: root)) as? [NSDictionary])
        for message in messages {
            let data = try JSONSerialization.data(withJSONObject: message)
            let encoded = if (message["type"] as? String)?.hasSuffix(".control") == true {
                try encoder.encode(decoder.decode(ClientEnvelope.self, from: data))
            } else {
                try encoder.encode(decoder.decode(ServerEnvelope.self, from: data))
            }
            #expect(try JSONSerialization.jsonObject(with: encoded) as? NSDictionary == message)
        }
    }

    @Test("Session status preserves optional receipts independently of Live activity")
    func sessionStatusReceiptRoundTrip() throws {
        for json in [
            #"{"type":"session.status","interactionStatus":"IDLE"}"#,
            #"{"type":"session.status","interactionStatus":"IN_PROGRESS","activeTask":"Exporting PDF"}"#,
            #"{"type":"session.status","interactionStatus":"IDLE","receipt":{"kind":"success","text":"已填入","commandId":"cmd_45"}}"#,
            #"{"type":"session.status","interactionStatus":"IN_PROGRESS","receipt":{"kind":"info","text":"已点击"}}"#,
            #"{"type":"session.status","interactionStatus":"IDLE","receipt":{"kind":"paused","text":"已暂停"}}"#,
            #"{"type":"session.status","interactionStatus":"IDLE","receipt":{"kind":"error","text":"未能打开"}}"#
        ] {
            let data = Data(json.utf8)
            let decoded = try decoder.decode(ServerEnvelope.self, from: data)
            let encoded = try encoder.encode(decoded)
            let result = try #require(JSONSerialization.jsonObject(with: encoded) as? NSDictionary)
            #expect(result == (try JSONSerialization.jsonObject(with: data) as? NSDictionary))
        }
    }

    @Test("ServerEnvelope round-trips each message type with TranscriptRole and flattened command.dispatch")
    func serverEnvelopeRoundTripsAllCasesWithFlattenedCommandDispatch() throws {
        let dispatchPayload = CommandDispatchPayload(
            commandId: "cmd_42",
            basisFrameId: 19,
            basisCaptureNtpMs: 1_797_916_165_000,
            displayGeneration: 2,
            op: .ready,
            intent: "Click Export button",
            action: .click(point: NormalizedPoint(x: 820, y: 95), button: .left)
        )

        let envelopes: [(ServerEnvelope, String)] = [
            (
                .sessionReady(
                    sessionId: "sess_01",
                    modelLive: "gemini-4-live",
                    modelCua: "gemini-4-hydrogen"
                ),
                "session.ready"
            ),
            (
                .voiceAudio(pcm24Base64: "AQIDBA=="),
                "voice.audio"
            ),
            (
                .voiceAudio(pcm24Base64: "AQIDBA==", playbackId: "chunk-1"),
                "voice.audio"
            ),
            (
                .voiceTranscript(role: .user, text: "Help me export this file.", final: true),
                "voice.transcript"
            ),
            (
                .voiceTranscript(role: .assistant, text: "Click the blue Export button.", final: true),
                "voice.transcript"
            ),
            (
                .voiceInterrupted,
                "voice.interrupted"
            ),
            (
                .sessionStatus(interactionStatus: .inProgress, activeTask: "Exporting PDF"),
                "session.status"
            ),
            (
                .sessionStatus(interactionStatus: .idle, activeTask: nil),
                "session.status"
            ),
            (
                .commandDispatch(dispatchPayload),
                "command.dispatch"
            ),
            (
                .sessionError(code: "LIVE_TEXT_SEND_FAILED", message: "failed", inputId: UUID()),
                "session.error"
            ),
            (
                .sessionError(code: "UPSTREAM_CLOSED", message: "Live session ended"),
                "session.error"
            )
        ]

        for (envelope, expectedType) in envelopes {
            let data = try encoder.encode(envelope)
            let raw = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(raw["type"] as? String == expectedType)

            if case let .voiceAudio(_, id) = envelope {
                #expect(raw["playbackId"] as? String == id)
                #expect(raw.keys.contains("playbackId") == (id != nil))
            }

            if expectedType == "command.dispatch" {
                #expect(raw["commandId"] as? String == "cmd_42")
                #expect(raw["basisFrameId"] as? Int == 19)
                #expect((raw["basisCaptureNtpMs"] as? NSNumber)?.int64Value == 1_797_916_165_000)
                #expect(raw["displayGeneration"] as? Int == 2)
                #expect(raw["op"] as? String == "ready")
                #expect(raw["intent"] as? String == "Click Export button")
                #expect(raw["action"] as? [String: Any] != nil)
                #expect(raw["payload"] == nil)
            }

            let decoded = try decoder.decode(ServerEnvelope.self, from: data)
            #expect(decoded == envelope)
        }

        for invalid in ["", String(repeating: "x", count: 257)] {
            #expect(throws: DecodingError.self) {
                try decoder.decode(ServerEnvelope.self, from: encoder.encode(
                    ServerEnvelope.voiceAudio(pcm24Base64: "AQIDBA==", playbackId: invalid)
                ))
            }
            #expect(throws: DecodingError.self) {
                try decoder.decode(ClientEnvelope.self, from: encoder.encode(ClientEnvelope.mediaPlayed(playbackId: invalid)))
            }
        }

        #expect(TranscriptRole.user.rawValue == "user")
        #expect(TranscriptRole.assistant.rawValue == "assistant")
        #expect(InteractionStatus.inProgress.rawValue == "IN_PROGRESS")
        #expect(InteractionStatus.idle.rawValue == "IDLE")
        #expect(DispatchOperation.begin.rawValue == "begin")
        #expect(DispatchOperation.delta.rawValue == "delta")
        #expect(DispatchOperation.ready.rawValue == "ready")
        #expect(DispatchOperation.cancelled.rawValue == "cancelled")

        #expect(throws: DecodingError.self) {
            try decoder.decode(
                ServerEnvelope.self,
                from: Data(#"{"type":"voice.transcript","role":"system","text":"hi","final":true}"#.utf8)
            )
        }

        #expect(throws: DecodingError.self) {
            try decoder.decode(ServerEnvelope.self, from: Data(#"{"type":"unknown.event"}"#.utf8))
        }
    }

    // MARK: - CoordinateMapper Edge Case & Overflow Tests (Review Focus #1 & Finding 4)

    @Test("CoordinateMapper maps 0..1000 corners, clamps out-of-range inputs, and guards NaN/Inf/DBL_MAX overflow")
    func coordinateMapperMapsCornersClampsOutOfRangeAndHandlesDegenerateDisplays() {
        let primary = DisplayGeometry(
            id: 1,
            originX: 0,
            originY: 0,
            widthPoints: 1440,
            heightPoints: 900,
            scaleFactor: 2.0
        )

        #expect(
            CoordinateMapper.toScreenPoint(NormalizedPoint(x: 0, y: 0), in: primary) == CGPoint(x: 0, y: 0)
        )
        #expect(
            CoordinateMapper.toScreenPoint(NormalizedPoint(x: 1000, y: 1000), in: primary) == CGPoint(x: 1439, y: 899)
        )
        let center = CoordinateMapper.toScreenPoint(NormalizedPoint(x: 500, y: 500), in: primary)
        #expect(abs(center.x - 719.5) < 1e-6)
        #expect(abs(center.y - 449.5) < 1e-6)

        // Clamping negative and >1000 coordinates on secondary negative-origin display
        let secondary = DisplayGeometry(
            id: 2,
            originX: -1920,
            originY: -180,
            widthPoints: 1920,
            heightPoints: 1080,
            scaleFactor: 1.0
        )
        #expect(
            CoordinateMapper.toScreenPoint(NormalizedPoint(x: -250, y: 1800), in: secondary)
                == CGPoint(x: -1920, y: -180 + 1079)
        )
        #expect(
            CoordinateMapper.toScreenPoint(NormalizedPoint(x: 2000, y: -99), in: secondary)
                == CGPoint(x: -1, y: -180)
        )

        // Zero and negative dimensions return (originX, originY) without NaN or negative span
        let zeroWidth = DisplayGeometry(
            id: 3,
            originX: 120,
            originY: 45,
            widthPoints: 0,
            heightPoints: 900,
            scaleFactor: 2.0
        )
        let zeroHeight = DisplayGeometry(
            id: 4,
            originX: 120,
            originY: 45,
            widthPoints: 1440,
            heightPoints: -50,
            scaleFactor: 2.0
        )
        let pZeroW = CoordinateMapper.toScreenPoint(NormalizedPoint(x: 500, y: 500), in: zeroWidth)
        #expect(pZeroW.x.isFinite && pZeroW.y.isFinite)
        #expect(pZeroW == CGPoint(x: 120, y: 45))

        let pZeroH = CoordinateMapper.toScreenPoint(NormalizedPoint(x: 750, y: 250), in: zeroHeight)
        #expect(pZeroH.x.isFinite && pZeroH.y.isFinite)
        #expect(pZeroH == CGPoint(x: 120, y: 45))

        let rectZero = CoordinateMapper.toScreenRect(
            NormalizedRect(x1: 100, y1: 100, x2: 900, y2: 900),
            in: zeroWidth
        )
        #expect(rectZero == CGRect(x: 120, y: 45, width: 0, height: 0))

        // 1x1 display maps any normalized coordinate to (originX, originY)
        let unitDisplay = DisplayGeometry(
            id: 5,
            originX: 10,
            originY: 20,
            widthPoints: 1,
            heightPoints: 1,
            scaleFactor: 1.0
        )
        #expect(
            CoordinateMapper.toScreenPoint(NormalizedPoint(x: 1000, y: 1000), in: unitDisplay)
                == CGPoint(x: 10, y: 20)
        )

        // Inverted NormalizedRect (x2 < x1, y2 < y1) normalizes corners to non-negative CGRect
        let inverted = NormalizedRect(x1: 800, y1: 900, x2: 200, y2: 100)
        let normalizedRect = CoordinateMapper.toScreenRect(inverted, in: primary)
        #expect(normalizedRect.width >= 0)
        #expect(normalizedRect.height >= 0)
        #expect(abs(normalizedRect.minX - 0.2 * 1439.0) < 1e-6)
        #expect(abs(normalizedRect.minY - 0.1 * 899.0) < 1e-6)
        #expect(abs(normalizedRect.width - 0.6 * 1439.0) < 1e-6)
        #expect(abs(normalizedRect.height - 0.8 * 899.0) < 1e-6)

        // Finding 4: Pathological NaN, +/-infinity, and Double.greatestFiniteMagnitude overflow guards
        let maxDouble = Double.greatestFiniteMagnitude
        let pathologicalDisplays: [(DisplayGeometry, CGPoint)] = [
            (
                DisplayGeometry(id: 6, originX: .nan, originY: .infinity, widthPoints: 1440, heightPoints: 900, scaleFactor: 2),
                CGPoint(x: 719.5, y: 449.5)
            ),
            (
                DisplayGeometry(id: 7, originX: 25, originY: -40, widthPoints: .nan, heightPoints: .infinity, scaleFactor: 2),
                CGPoint(x: 25, y: -40)
            ),
            (
                DisplayGeometry(id: 8, originX: -.infinity, originY: 15, widthPoints: -.infinity, heightPoints: 500, scaleFactor: 1),
                CGPoint(x: 0, y: 15)
            ),
            (
                DisplayGeometry(id: 9, originX: maxDouble, originY: maxDouble, widthPoints: maxDouble, heightPoints: maxDouble, scaleFactor: 2),
                CGPoint(x: maxDouble, y: maxDouble)
            ),
            (
                DisplayGeometry(id: 10, originX: 0.7 * maxDouble, originY: 0.7 * maxDouble, widthPoints: 0.8 * maxDouble, heightPoints: 0.8 * maxDouble, scaleFactor: 2),
                CGPoint(x: 0.7 * maxDouble, y: 0.7 * maxDouble)
            )
        ]

        for (display, expectedPointAtMaxOrMid) in pathologicalDisplays {
            let probePoint = display.id == 6
                ? NormalizedPoint(x: 500, y: 500)
                : NormalizedPoint(x: 1000, y: 1000)
            let mappedPoint = CoordinateMapper.toScreenPoint(probePoint, in: display)
            #expect(mappedPoint.x.isFinite && mappedPoint.y.isFinite)
            #expect(mappedPoint == expectedPointAtMaxOrMid)

            let mappedRect = CoordinateMapper.toScreenRect(
                NormalizedRect(x1: 250, y1: 250, x2: 1000, y2: 1000),
                in: display
            )
            #expect(mappedRect.origin.x.isFinite && mappedRect.origin.y.isFinite)
            #expect(mappedRect.width.isFinite && mappedRect.height.isFinite)
            #expect(mappedRect.width >= 0 && mappedRect.height >= 0)
            if display.id >= 7 {
                let safeOriginX = display.originX.isFinite ? display.originX : 0.0
                let safeOriginY = display.originY.isFinite ? display.originY : 0.0
                #expect(mappedRect == CGRect(x: safeOriginX, y: safeOriginY, width: 0, height: 0))
            }
        }
    }

    // MARK: - ClientFrameFence Actor Tests (Review Focus #2 & Finding 1)

    @Test("ClientFrameFence enforces causal frame, NACK, escape, and cross-displayGeneration invariants")
    func clientFrameFenceEnforcesCausalFrameAndDisplayGenerationInvariants() async {
        let fence = ClientFrameFence()

        await fence.recordCapturedFrame(frameId: 10, displayGeneration: 1)
        await fence.recordCapturedFrame(frameId: 8, displayGeneration: 1)
        #expect(await fence.latestCapturedFrameId == 10)
        #expect(await fence.currentGenerationMinFrameId == 10)

        let nack1 = await fence.recordUserInterruption(scope: .pointer)
        #expect(nack1.revision == 1)
        #expect(nack1.minimumValidFrameId == 11)

        func makeDispatch(frameId: Int, displayGen: Int, action: DesktopAction) -> CommandDispatchPayload {
            CommandDispatchPayload(
                commandId: "cmd_\(frameId)",
                basisFrameId: frameId,
                basisCaptureNtpMs: 1_000,
                displayGeneration: displayGen,
                op: .ready,
                intent: nil,
                action: action
            )
        }

        let p = NormalizedPoint(x: 500, y: 500)
        let r = NormalizedRect(x1: 100, y1: 100, x2: 400, y2: 300)

        let mutatingActions: [DesktopAction] = [
            .move(point: p, preset: .balanced),
            .click(point: p, button: .left),
            .doubleClick(point: p),
            .rightClick(point: p),
            .drag(from: p, to: p, waypoints: nil),
            .scroll(point: p, deltaX: 0, deltaY: -120),
            .type(text: "abc", point: nil, pressEnter: false, clearFirst: false),
            .hotkey(keys: ["cmd", "c"]),
            .authorizeOpen(appName: "Safari"),
            .hold(point: p, button: .left),

            .confirm(confirmId: "c1", point: p, title: "Confirm?", timeoutMs: 5000)
        ]

        for action in mutatingActions {
            let decision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 10, displayGen: 1, action: action),
                currentDisplayGeneration: 1
            )
            #expect(decision == .rejectStale)
        }

        let visualActions: [DesktopAction] = [
            .angle(degrees: 360),
            .ink(id: "i1", tool: .pen, points: [p], colorHex: nil, lineWidth: nil),
            .shape(id: "s1", shape: .circle, rect: r, points: nil, colorHex: nil, fillHex: nil, lineWidth: nil),
            .platter(id: "p1", rect: r, title: "Tip", body: "Look here", tintHex: nil, cornerRadius: nil),
            .label(id: "l1", point: p, text: "Export", style: nil, colorHex: nil, emphasized: nil)
        ]

        for action in visualActions {
            let sameDisplayDecision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 10, displayGen: 1, action: action),
                currentDisplayGeneration: 1
            )
            #expect(sameDisplayDecision == .allow)

            let wrongDisplayDecision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 10, displayGen: 1, action: action),
                currentDisplayGeneration: 2
            )
            #expect(wrongDisplayDecision == .rejectStale)
        }

        await fence.recordCapturedFrame(frameId: 11, displayGeneration: 1)
        for action in mutatingActions {
            let freshDecision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 11, displayGen: 1, action: action),
                currentDisplayGeneration: 1
            )
            #expect(freshDecision == .allow)

            let mismatchGenDecision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 11, displayGen: 1, action: action),
                currentDisplayGeneration: 2
            )
            #expect(mismatchGenDecision == .rejectStale)
        }

        let nack2 = await fence.recordUserInterruption(scope: .escape)
        #expect(nack2.revision == 2)
        #expect(nack2.minimumValidFrameId == 12)
        #expect(await fence.lastEscapeMinimumFrameId == 12)

        await fence.recordCapturedFrame(frameId: 12, displayGeneration: 1)
        for action in visualActions {
            let preEscapeVisual = await fence.evaluate(
                dispatch: makeDispatch(frameId: 11, displayGen: 1, action: action),
                currentDisplayGeneration: 1
            )
            #expect(preEscapeVisual == .rejectStale)

            let postEscapeVisual = await fence.evaluate(
                dispatch: makeDispatch(frameId: 12, displayGen: 1, action: action),
                currentDisplayGeneration: 1
            )
            #expect(postEscapeVisual == .allow)
        }

        // Finding 1: Cross-displayGeneration frame-ID leak, backwards displayGeneration, and non-monotonic frameId across gen jump
        await fence.recordCapturedFrame(frameId: 20, displayGeneration: 1)
        await fence.recordCapturedFrame(frameId: 22, displayGeneration: 2)
        #expect(await fence.currentDisplayGeneration == 2)
        #expect(await fence.currentGenerationMinFrameId == 22)
        #expect(await fence.minimumValidFrameId == 22)
        #expect(await fence.latestCapturedFrameId == 22)

        // Frame 20 belonged to displayGeneration 1; claiming (basisFrameId: 20, displayGeneration: 2) MUST be rejected!
        for action in visualActions + mutatingActions {
            let leakedGenDecision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 20, displayGen: 2, action: action),
                currentDisplayGeneration: 2
            )
            #expect(leakedGenDecision == .rejectStale)

            let validGen2Decision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 22, displayGen: 2, action: action),
                currentDisplayGeneration: 2
            )
            #expect(validGen2Decision == .allow)
        }

        // Backwards displayGeneration (gen 2 -> gen 1) must be ignored even if frameId is higher
        await fence.recordCapturedFrame(frameId: 23, displayGeneration: 1)
        #expect(await fence.currentDisplayGeneration == 2)
        #expect(await fence.latestCapturedFrameId == 22)

        // Non-monotonic frameId across generation jump (frameId <= 22 with gen 3) and invalid <= 0 values must be ignored
        await fence.recordCapturedFrame(frameId: 15, displayGeneration: 3)
        await fence.recordCapturedFrame(frameId: 22, displayGeneration: 3)
        await fence.recordCapturedFrame(frameId: 0, displayGeneration: 3)
        await fence.recordCapturedFrame(frameId: 25, displayGeneration: 0)
        #expect(await fence.currentDisplayGeneration == 2)
        #expect(await fence.currentGenerationMinFrameId == 22)
        #expect(await fence.latestCapturedFrameId == 22)

        for exemptAction in [DesktopAction.clearAnnotations(targetId: nil), .inspect, .release, .wait(milliseconds: 100)] {
            let decision = await fence.evaluate(
                dispatch: makeDispatch(frameId: 0, displayGen: 1, action: exemptAction),
                currentDisplayGeneration: 99
            )
            #expect(decision == .allow)
        }
    }

    @Test("Decodes exact gateway Zod wire fixtures and rejects all pre-capture frame 0 non-exempt dispatches")
    func gatewayWireFixturesAndPreCaptureFenceGuard() async throws {
        let gatewayFixtures: [(String, ServerEnvelope)] = [
            (
                #"""
                {
                  "type": "command.dispatch",
                  "commandId": "cmd_confirm_1",
                  "basisFrameId": 7,
                  "basisCaptureNtpMs": 1797916170000,
                  "displayGeneration": 1,
                  "op": "ready",
                  "intent": "Empty Trash",
                  "action": {
                    "kind": "confirm",
                    "confirmId": "cfm_trash",
                    "point": { "x": 640, "y": 420 },
                    "title": "Permanently delete items?",
                    "timeoutMs": 15000
                  }
                }
                """#,
                .commandDispatch(
                    CommandDispatchPayload(
                        commandId: "cmd_confirm_1",
                        basisFrameId: 7,
                        basisCaptureNtpMs: 1_797_916_170_000,
                        displayGeneration: 1,
                        op: .ready,
                        intent: "Empty Trash",
                        action: .confirm(
                            confirmId: "cfm_trash",
                            point: NormalizedPoint(x: 640, y: 420),
                            title: "Permanently delete items?",
                            timeoutMs: 15_000
                        )
                    )
                )
            ),
            (
                #"""
                {
                  "type": "command.dispatch",
                  "commandId": "cmd_shape_line",
                  "basisFrameId": 1,
                  "basisCaptureNtpMs": 1797916171000,
                  "displayGeneration": 1,
                  "op": "begin",
                  "action": {
                    "kind": "shape",
                    "shape": "line",
                    "rect": { "x1": 100, "y1": 200, "x2": 500, "y2": 200 },
                    "colorHex": "#30D158"
                  }
                }
                """#,
                .commandDispatch(
                    CommandDispatchPayload(
                        commandId: "cmd_shape_line",
                        basisFrameId: 1,
                        basisCaptureNtpMs: 1_797_916_171_000,
                        displayGeneration: 1,
                        op: .begin,
                        intent: nil,
                        action: .shape(
                            id: nil,
                            shape: .line,
                            rect: NormalizedRect(x1: 100, y1: 200, x2: 500, y2: 200),
                            points: nil,
                            colorHex: "#30D158",
                            fillHex: nil,
                            lineWidth: nil
                        )
                    )
                )
            ),
            (
                #"""
                {
                  "type": "command.dispatch",
                  "commandId": "cmd_type_pt",
                  "basisFrameId": 3,
                  "basisCaptureNtpMs": 1797916172000,
                  "displayGeneration": 1,
                  "op": "ready",
                  "action": {
                    "kind": "type",
                    "point": { "x": 300, "y": 140 },
                    "text": "report.pdf"
                  }
                }
                """#,
                .commandDispatch(
                    CommandDispatchPayload(
                        commandId: "cmd_type_pt",
                        basisFrameId: 3,
                        basisCaptureNtpMs: 1_797_916_172_000,
                        displayGeneration: 1,
                        op: .ready,
                        intent: nil,
                        action: .type(
                            text: "report.pdf",
                            point: NormalizedPoint(x: 300, y: 140),
                            pressEnter: false,
                            clearFirst: false
                        )
                    )
                )
            )
        ]

        for (rawJSON, expectedEnvelope) in gatewayFixtures {
            let decoded = try decoder.decode(ServerEnvelope.self, from: Data(rawJSON.utf8))
            #expect(decoded == expectedEnvelope)
        }

        // Pre-first-frame (no frame recorded & basisFrameId == 0): BOTH mutating and annotation dispatches are rejected
        let freshFence = ClientFrameFence()
        let frameZeroClick = CommandDispatchPayload(
            commandId: "cmd_0",
            basisFrameId: 0,
            basisCaptureNtpMs: 0,
            displayGeneration: 1,
            op: .ready,
            action: .click(point: NormalizedPoint(x: 500, y: 500))
        )
        #expect(await freshFence.evaluate(dispatch: frameZeroClick, currentDisplayGeneration: 1) == .rejectStale)

        let frameZeroPlatter = CommandDispatchPayload(
            commandId: "cmd_p0",
            basisFrameId: 0,
            basisCaptureNtpMs: 0,
            displayGeneration: 1,
            op: .ready,
            action: .platter(
                rect: NormalizedRect(x1: 100, y1: 100, x2: 400, y2: 250),
                title: "Welcome",
                body: "Ready to guide"
            )
        )
        #expect(await freshFence.evaluate(dispatch: frameZeroPlatter, currentDisplayGeneration: 1) == .rejectStale)

        // Even after frame 1 is captured, basisFrameId == 0 remains rejected for annotations
        await freshFence.recordCapturedFrame(frameId: 1, displayGeneration: 1)
        #expect(await freshFence.evaluate(dispatch: frameZeroPlatter, currentDisplayGeneration: 1) == .rejectStale)
    }
}

extension ProtocolAndFenceTests {
    @Test("Document evidence and the command it checks survive the envelope round trip")
    func documentWire() throws {
        let input = Data(#"{"type":"command.dispatch","commandId":"inspect","basisFrameId":12,"basisCaptureNtpMs":100,"displayGeneration":1,"op":"ready","action":{"kind":"inspect"},"documentCheck":{"writeCommandId":"insert"}}"#.utf8)
        let command = try decoder.decode(ServerEnvelope.self, from: input)
        let request = try #require(JSONSerialization.jsonObject(with: encoder.encode(command)) as? [String: Any])
        #expect((request["documentCheck"] as? [String: String])?["writeCommandId"] == "insert")

        let output = Data(#"{"type":"command.result","commandId":"inspect","status":"ok","document":{"ref":"tab","bodyFocused":true,"empty":false,"writeMatch":"prefix","prefixLength":5}}"#.utf8)
        let result = try decoder.decode(ClientEnvelope.self, from: output)
        let encoded = try #require(JSONSerialization.jsonObject(with: encoder.encode(result)) as? [String: Any])
        let document = try #require(encoded["document"] as? [String: Any])
        #expect(document["ref"] as? String == "tab")
        #expect(document["prefixLength"] as? Int == 5)
    }
}
