import Foundation
import SkyPilotProtocol
import Testing
@testable import SkyPilotCapture

@Suite("Document identity and local readback")
struct DocumentInspectionTests {
    @Test("The same window can show two distinct documents, even when titles match")
    func tabIdentity() {
        let first = DocumentInspection.reference(pid: 21, window: 31, focus: 42, document: nil)
        #expect(first == DocumentInspection.reference(pid: 21, window: 31, focus: 42, document: nil))
        #expect(first != DocumentInspection.reference(pid: 21, window: 31, focus: 43, document: nil))
        let file = DocumentInspection.reference(pid: 21, window: 31, focus: 42, document: "/reports/notes")
        #expect(file != DocumentInspection.reference(pid: 21, window: 31, focus: 42, document: "/old/notes"))
        #expect(!file.contains("notes"))
    }

    @Test("Only the insertion point at the end of a writable body is eligible")
    func focus() {
        func inspect(_ role: String, _ range: CFRange, editable: Bool = true) -> DocumentInspection {
            DocumentInspection.evaluate(ref: "doc", role: role, editable: editable, count: 8, selection: range,
                                        write: nil) { _ in Issue.record("Unexpected read"); return nil }
        }
        let end = CFRange(location: 8, length: 0)
        #expect(inspect("AXTextArea", end).offset == 8)
        #expect(!inspect("AXTextArea", end, editable: false).observation.bodyFocused)
        #expect(!inspect("AXTextField", end).observation.bodyFocused)
        #expect(!inspect("AXTextArea", CFRange(location: 7, length: 0)).observation.bodyFocused)
        #expect(!inspect("AXTextArea", CFRange(location: 0, length: 8)).observation.bodyFocused)
    }

    @Test("A custom editor requires visual evidence, never a guessed empty or native match")
    func visual() {
        let result = DocumentInspection.evaluate(ref: "doc", role: "AXSplitGroup", editable: false,
            count: nil, selection: nil, write: ("doc", nil, "data")) { _ in
                Issue.record("Custom editors have no readable range")
                return nil
            }
        #expect(result.observation.bodyFocused)
        #expect(result.observation.empty == nil)
        #expect(result.observation.writeMatch == nil)
        #expect(result.offset == nil)
    }

    @Test("A different tab cannot confirm a write, even with identical contents")
    func readback() {
        let text = "🌲\r\n−2"
        func inspect(_ actual: String, ref: String = "doc") -> DocumentObservation {
            let count = 14 + actual.utf16.count
            return DocumentInspection.evaluate(ref: ref, role: "AXTextArea", editable: true, count: count,
                selection: CFRange(location: count, length: 0), write: ("doc", 14, text)) { range in
                    #expect(ref == "doc")
                    #expect(range.location == 14)
                    #expect(range.length == actual.utf16.count)
                    return actual
                }.observation
        }
        #expect(inspect("🌲\n−2").writeMatch == "full")
        #expect(inspect("🌲\u{2028}−2").writeMatch == "full")
        #expect(inspect("🌲\u{2028}").prefixLength == 4)
        #expect(inspect("🌲\n−2", ref: "other").writeMatch == nil)
        #expect(inspect("🌲\n+2").writeMatch == "mismatch")
        #expect(inspect("🌲\n").writeMatch == "prefix")
        #expect(inspect("🌲\n").prefixLength == 4)
    }
}
