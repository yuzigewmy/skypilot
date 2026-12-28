import ApplicationServices
import CoreGraphics
import CoreImage
import Foundation
import ScreenCaptureKit
import SkyPilotProtocol
import Testing
@testable import SkyPilotCapture

@Suite("SkyPilotCapture — 9-Pass AXTreePruner, AXWindowInspector & ScreenStreamCapturer Tests")
struct AXTreePrunerTests {

    @Test("Only a focused editable control with an observed empty value reports an empty field")
    func focusedEmptyField() {
        func render(_ role: String = "AXSearchField", value: String? = "", focused: Bool = true, enabled: Bool = true) -> String {
            let node = RawAXNode(role: role, title: "Search", value: value, isEnabled: enabled, isFocused: focused)
            return AXTreePruner.pruneAndRender(RawAXNode(role: "AXWindow", children: [node]))
        }
        for role in ["AXSearchField", "AXComboBox", "AXTextField", "AXTextArea"] {
            #expect(render(role).contains(#"value="" [focused]"#))
        }
        for snapshot in [render(value: nil), render(value: " "), render(focused: false), render(enabled: false),
                         render("AXButton"), render("AXSecureTextField")] {
            #expect(!snapshot.contains(#"value="""#))
        }
    }

    @Test("Selection is a fresh, bounded footer even when the canonical tree is unchanged")
    func selectionChangedWithUnchangedTree() {
        let tree = RawAXNode(role: "AXWindow", title: "Report")
        let baseline = AXTreePruner.pruneAndRender(tree)
        #expect(AXTreePruner.pruneAndRender(tree, previousSnapshot: baseline) == "[unchanged]")
        for text in ["first", "second", String(repeating: "字", count: 430)] {
            let footer = AXWindowInspector.selectionFooter(role: "AXTextArea", subrole: nil, label: "Report", selectedText: text)
            #expect(footer == "Selected text: ```\n\(text.prefix(400))\n```")
        }
        #expect(AXWindowInspector.selectionFooter(role: "AXTextArea", subrole: nil, label: "", selectedText: "  ") == nil)
    }

    @Test("Secure fields and one-time codes never read their selected text")
    func secureSelectionNeverReturned() {
        func read() -> String {
            Issue.record("Unexpected selected text read")
            return "secret"
        }
        for (role, subrole, name) in [
            ("AXSecureTextField", "", ""), ("AXTextField", "AXSecureTextField", ""),
            ("AXTextField", "", "验证码"), ("AXTextField", "", "one-time code"), ("AXTextField", "", "password")
        ] {
            #expect(AXWindowInspector.selectionFooter(role: role, subrole: subrole, label: name, selectedText: read()) == nil)
        }
    }

    @Test("Only non-interactive labels may suggest nearby associated, enabled controls")
    func clickPreflight() {
        let point = CGPoint(x: -100, y: 24)
        let frame = CGRect(x: -84, y: 20, width: 20, height: 14)
        func issue(_ role: String = "AXStaticText", enabled: Bool? = true, actions: [String] = [],
                   associated: String = "AXButton", dx: CGFloat = 0, active: Bool = true) -> AXWindowInspector.ClickIssue? {
            AXWindowInspector.clickIssue(at: point, role: role, enabled: enabled, actions: actions,
                                         associated: [(associated, frame.offsetBy(dx: dx, dy: 0), active)])
        }
        #expect(issue("AXButton", enabled: false) == .disabled)
        #expect(issue("AXButton", enabled: nil) == nil)
        #expect(issue(actions: ["AXPress"]) == nil)
        #expect(issue(associated: "AXLink") == nil)
        #expect(issue(dx: 1) == nil)
        #expect(issue(active: false) == .disabled)
        for role in ["AXButton", "AXCheckBox", "AXRadioButton", "AXTextField"] {
            #expect(issue(associated: role) == .nearby(CGPoint(x: -74, y: 27)))
        }
    }

    // MARK: - Pass 1: Associate Title / Label Siblings & Inner Labels

    @Test("Pass 1 associates preceding AXStaticText label sibling or inner label child with unnamed control")
    func pass1AssociatesLabelSiblingsAndInnerLabels() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Login",
            children: [
                // Preceding AXStaticText sibling before unnamed AXTextField with existing value
                RawAXNode(role: "AXStaticText", value: "Email Address:"),
                RawAXNode(
                    role: "AXTextField",
                    title: nil,
                    value: "pilot@skypilot.dev",
                    isFocused: true
                ),
                // Already-named control must NOT steal a preceding static text paragraph
                RawAXNode(role: "AXStaticText", value: "Enter your credentials below"),
                RawAXNode(
                    role: "AXButton",
                    title: "Sign In",
                    actions: ["AXPress"]
                ),
                // Unnamed control containing an inner AXStaticText label child
                RawAXNode(
                    role: "AXPopUpButton",
                    title: nil,
                    value: "Production",
                    actions: ["AXPress", "AXShowMenu"],
                    children: [
                        RawAXNode(role: "AXStaticText", title: "Environment")
                    ]
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(rendered.hasPrefix("TREE:\n"))
        // "Email Address:" was absorbed into AXTextField title and no longer appears as a separate AXStaticText
        #expect(rendered.contains(#"AXTextField "Email Address:" value="pilot@skypilot.dev" [focused]"#))
        #expect(!rendered.contains(#"AXStaticText "Email Address:""#))
        // Paragraph preceding an already-titled button remains intact
        #expect(rendered.contains(#"AXStaticText "Enter your credentials below""#))
        #expect(rendered.contains(#"AXButton "Sign In" (actions: press)"#))
        // Inner label child was absorbed into unnamed AXPopUpButton
        #expect(rendered.contains(#"AXPopUpButton "Environment" value="Production" (actions: press, showMenu)"#))
    }

    // MARK: - Pass 2: Flatten Descriptive Static Text Children into Selectable Ancestor

    @Test("Pass 2 flattens descriptive static text into AXButton, AXMenuItem, AXCheckBox, AXLink, and AXRow while preserving nested interactive controls")
    func pass2FlattensStaticTextIntoSelectableAncestors() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Workspace",
            children: [
                RawAXNode(
                    role: "AXButton",
                    title: nil,
                    actions: ["press"],
                    children: [
                        RawAXNode(
                            role: "AXGroup",
                            children: [
                                RawAXNode(role: "AXStaticText", value: "Export"),
                                RawAXNode(role: "AXStaticText", value: "PDF")
                            ]
                        )
                    ]
                ),
                RawAXNode(
                    role: "AXMenuItem",
                    title: "Save",
                    actions: ["AXPress"],
                    children: [
                        // Duplicate of title + shortcut suffix
                        RawAXNode(role: "AXStaticText", value: "Save"),
                        RawAXNode(role: "AXStaticText", value: "⌘S")
                    ]
                ),
                RawAXNode(
                    role: "AXCheckBox",
                    title: nil,
                    value: "1",
                    isSelected: true,
                    actions: ["AXPress"],
                    children: [
                        RawAXNode(role: "AXStaticText", value: "Remember device")
                    ]
                ),
                RawAXNode(
                    role: "AXRow",
                    isSelected: true,
                    children: [
                        RawAXNode(
                            role: "AXCell",
                            children: [
                                RawAXNode(role: "AXStaticText", value: "Q4-Report.key")
                            ]
                        ),
                        RawAXNode(
                            role: "AXCell",
                            children: [
                                RawAXNode(role: "AXButton", title: "Delete", actions: ["AXPress"])
                            ]
                        )
                    ]
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(rendered.contains(#"AXButton "Export PDF" (actions: press)"#))
        #expect(rendered.contains(#"AXMenuItem "Save ⌘S" (actions: press)"#))
        #expect(rendered.contains(#"AXCheckBox "Remember device" value="1" [selected] (actions: press)"#))
        #expect(rendered.contains(#"AXRow "Q4-Report.key" [selected]"#))
        #expect(rendered.contains(#"AXButton "Delete" (actions: press)"#))
        #expect(!rendered.contains(#"AXStaticText "Export""#))
        #expect(!rendered.contains(#"AXStaticText "Q4-Report.key""#))
    }

    // MARK: - Pass 3 & Pass 4: Prune Empty Disabled Elements & Non-Descriptive Subtrees

    @Test("Passes 3 and 4 prune empty disabled subtrees and non-descriptive AXGroup/AXUnknown leaves while keeping titled disabled controls")
    func passes3And4PruneEmptyDisabledAndNonDescriptiveSubtrees() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Editor",
            children: [
                // Empty disabled subtree -> should be completely removed
                RawAXNode(
                    role: "AXGroup",
                    isEnabled: false,
                    children: [
                        RawAXNode(role: "AXButton", title: nil, value: nil, isEnabled: false),
                        RawAXNode(role: "AXTextField", title: "   ", value: "", isEnabled: false)
                    ]
                ),
                // Titled disabled button -> carries semantic meaning, MUST be kept
                RawAXNode(
                    role: "AXButton",
                    title: "Publish Release",
                    isEnabled: false,
                    actions: ["AXPress"]
                ),
                // Deep non-descriptive AXGroup / AXUnknown empty subtree -> should be completely removed
                RawAXNode(
                    role: "AXGroup",
                    identifier: "react-div-wrapper-99",
                    children: [
                        RawAXNode(
                            role: "AXLayoutArea",
                            children: [
                                RawAXNode(role: "AXUnknown"),
                                RawAXNode(role: "AXGroup"),
                                RawAXNode(role: "AXStaticText", title: "", value: "   ")
                            ]
                        )
                    ]
                ),
                RawAXNode(role: "AXButton", title: "Cancel", actions: ["AXPress"])
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        let lines = rendered.components(separatedBy: "\n")
        #expect(lines.count == 4) // TREE:, AXWindow, Publish Release, Cancel
        #expect(rendered.contains(#"AXButton "Publish Release" [disabled] (actions: press)"#))
        #expect(rendered.contains(#"AXButton "Cancel" (actions: press)"#))
        #expect(!rendered.contains("AXUnknown"))
        #expect(!rendered.contains("react-div-wrapper-99"))
    }

    // MARK: - Pass 5 & Pass 6: Collapse Wrapper Chains & Flatten Redundant Same-Role/Text Hierarchy

    @Test("Passes 5 and 6 collapse single-item wrapper chains and flatten redundant identical role+text parent-child pairs")
    func passes5And6CollapseWrapperChainsAndRedundantHierarchy() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Browser",
            children: [
                // 3-layer non-interactive wrapper chain around a redundant same-role+text heading
                RawAXNode(
                    role: "AXScrollArea",
                    children: [
                        RawAXNode(
                            role: "AXLayoutArea",
                            children: [
                                RawAXNode(
                                    role: "AXGroup",
                                    children: [
                                        RawAXNode(
                                            role: "AXHeading",
                                            title: "Dashboard",
                                            children: [
                                                RawAXNode(
                                                    role: "AXHeading",
                                                    title: "Dashboard",
                                                    isFocused: true
                                                )
                                            ]
                                        )
                                    ]
                                )
                            ]
                        )
                    ]
                ),
                // Redundant AXGroup("Navigation") -> AXGroup("Navigation") wrapping two buttons
                RawAXNode(
                    role: "AXGroup",
                    title: "Navigation",
                    children: [
                        RawAXNode(
                            role: "AXGroup",
                            title: "Navigation",
                            children: [
                                RawAXNode(role: "AXButton", title: "Back", actions: ["AXPress"]),
                                RawAXNode(role: "AXButton", title: "Forward", actions: ["AXPress"])
                            ]
                        )
                    ]
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(!rendered.contains("AXScrollArea"))
        #expect(!rendered.contains("AXLayoutArea"))
        // Only one AXHeading "Dashboard" [focused] remains, directly under AXWindow
        let headingOccurrences = rendered.components(separatedBy: #"AXHeading "Dashboard""#).count - 1
        #expect(headingOccurrences == 1)
        #expect(rendered.contains(#"  AXHeading "Dashboard" [focused]"#))
        // Only one AXGroup "Navigation" remains
        let navOccurrences = rendered.components(separatedBy: #"AXGroup "Navigation""#).count - 1
        #expect(navOccurrences == 1)
    }

    // MARK: - Pass 7 & Pass 9: Deduplicate Identical StaticText Siblings Then Merge Adjacent Text Runs

    @Test("Pass 7 deduplicates adjacent identical AXStaticText siblings before Pass 9 merges adjacent text-only runs")
    func passes7And9DeduplicateThenMergeStaticTextSiblings() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Article",
            children: [
                RawAXNode(role: "AXStaticText", value: "SkyPilot"),
                RawAXNode(role: "AXStaticText", title: "SkyPilot"), // exact duplicate -> deduplicated by Pass 7
                RawAXNode(role: "AXStaticText", value: "is ready"),
                RawAXNode(role: "AXStaticText", value: "for takeoff."),
                // Focused static text should stay separate and not be swallowed without its [focused] tag
                RawAXNode(role: "AXStaticText", value: "Selected note", isFocused: true)
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(rendered.contains(#"  AXStaticText "SkyPilot is ready for takeoff.""#))
        #expect(!rendered.contains("SkyPilot SkyPilot"))
        #expect(rendered.contains(#"  AXStaticText "Selected note" [focused]"#))
    }

    // MARK: - Pass 8: Markdown Link Formatting, URL Footer Deduplication & >120-Char UTF-8 Safe Truncation

    @Test("Pass 8 formats AXLink and URL-bearing nodes as Markdown [Title](url#N), deduplicates URLs, and truncates >120 chars without breaking UTF-8")
    func pass8FormatsMarkdownLinksDeduplicatesAndTruncatesUTF8Cleanly() {
        let sharedURL = "https://docs.skypilot.dev/guides/getting-started"
        // Construct a >120-char URL packed with multi-byte CJK & ZWJ emoji sequences spanning the 120-char cut boundary
        let emojiSegment = String(repeating: "🚀👨‍👩‍👧‍👦文档", count: 30)
        let longUnicodeURL = "https://skypilot.dev/search?q=" + emojiSegment
        #expect(longUnicodeURL.count > 120)

        let root = RawAXNode(
            role: "AXWindow",
            title: "Docs",
            children: [
                RawAXNode(
                    role: "AXLink",
                    url: sharedURL,
                    actions: ["AXPress"],
                    children: [
                        RawAXNode(role: "AXStaticText", value: "Getting Started")
                    ]
                ),
                RawAXNode(
                    role: "AXButton",
                    title: "Open Guide Again",
                    url: sharedURL,
                    actions: ["AXPress"]
                ),
                RawAXNode(
                    role: "AXLink",
                    title: "Unicode Search",
                    url: longUnicodeURL
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        // Both nodes pointing to sharedURL reference url#1
        #expect(rendered.contains("[Getting Started](url#1)"))
        #expect(rendered.contains("[Open Guide Again](url#1)"))
        // Distinct long URL gets url#2
        #expect(rendered.contains("[Unicode Search](url#2)"))
        // No url#3 exists because sharedURL was deduplicated
        #expect(!rendered.contains("url#3"))

        let lines = rendered.components(separatedBy: "\n")
        let footer1 = lines.first { $0.hasPrefix("[url#1]: ") }
        let footer2 = lines.first { $0.hasPrefix("[url#2]: ") }
        #expect(footer1 == "[url#1]: \(sharedURL)")
        #expect(footer2 != nil)

        if let footer2 {
            let truncatedURL = String(footer2.dropFirst("[url#2]: ".count))
            #expect(truncatedURL.count <= 120)
            #expect(truncatedURL.hasPrefix("https://skypilot.dev/search?q="))
            // Must contain valid UTF-8 with zero Unicode replacement characters
            #expect(!truncatedURL.contains("\u{FFFD}"))
            #expect(String(decoding: Data(truncatedURL.utf8), as: UTF8.self) == truncatedURL)
        }
    }

    // MARK: - Snapshot Diffing ([unchanged], DIFF:, TREE:) & maxLines Truncation

    @Test("AX lineage resets by PID or window title and keeps a canonical baseline across ordered changes")
    func windowLineage() {
        func render(_ focus: Int, _ lineage: String, _ previous: String? = nil, _ oldID: String? = nil)
            -> (wireOutput: String, newTreeBaseline: String) {
            let tree = RawAXNode(role: "AXWindow", children: (0..<32).map {
                RawAXNode(role: "AXButton", title: "Row \($0)", isFocused: $0 == focus)
            })
            return AXTreePruner.pruneAndRenderWithBaseline(
                tree, previousSnapshot: previous, previousLineageID: oldID, lineageID: lineage
            )
        }
        let first = render(2, "42:Draft")
        let next = render(18, "42:Draft", first.newTreeBaseline, "42:Draft")
        #expect(next.wireOutput.hasPrefix("DIFF:\n"))
        #expect(next.wireOutput == render(18, "42:Draft", first.newTreeBaseline, "42:Draft").wireOutput)
        #expect(next.newTreeBaseline.hasPrefix("TREE:\n"))
        #expect(render(18, "42:Draft", next.newTreeBaseline, "42:Draft").wireOutput == "[unchanged]")
        for id in ["42:Inbox", "99:Draft"] {
            #expect(render(18, id, next.newTreeBaseline, "42:Draft").wireOutput.hasPrefix("TREE:\n"))
        }
    }

    @Test("AX diff budget counts UTF-8 bytes even for one changed line")
    func byteBudget() {
        func tree(_ title: String) -> RawAXNode {
            RawAXNode(role: "AXWindow", children: (0..<20).map {
                RawAXNode(role: "AXButton", title: $0 == 3 ? title : "Item \($0)")
            })
        }
        let initial = AXTreePruner.pruneAndRender(tree("A"))
        let full = tree(String(repeating: "界", count: 450))
        #expect(AXTreePruner.pruneAndRender(full, previousSnapshot: initial).hasPrefix("TREE:\n"))
    }

    @Test("pruneAndRender returns [unchanged] for identical snapshot, DIFF: when <50% lines changed, and falls back to TREE: when >=50% changed")
    func pruneAndRenderDiffBudgetAndUnchangedDetection() {
        func makeWindow(focusedIndex: Int, prefix: String = "Item") -> RawAXNode {
            let buttons = (1...16).map { idx in
                RawAXNode(
                    role: "AXButton",
                    title: "\(prefix) \(idx)",
                    isFocused: idx == focusedIndex,
                    actions: ["AXPress"]
                )
            }
            return RawAXNode(role: "AXWindow", title: "Command Palette", children: buttons)
        }

        let baselineTree = makeWindow(focusedIndex: 2)
        let snap1 = AXTreePruner.pruneAndRender(baselineTree)
        #expect(snap1.hasPrefix("TREE:\n"))

        // 1. Identical tree -> "[unchanged]"
        let unchanged = AXTreePruner.pruneAndRender(baselineTree, previousSnapshot: snap1)
        #expect(unchanged == "[unchanged]")

        // 2. Small focus move from Item 2 to Item 3 in a 17-line tree -> compact "DIFF:\n..." (< 50% of full tree)
        let slightlyModifiedTree = makeWindow(focusedIndex: 3)
        let diffOutput = AXTreePruner.pruneAndRender(slightlyModifiedTree, previousSnapshot: snap1)
        #expect(diffOutput.hasPrefix("DIFF:\n"))
        #expect(diffOutput.contains(#"-   AXButton "Item 2" [focused] (actions: press)"#))
        #expect(diffOutput.contains(#"+   AXButton "Item 2" (actions: press)"#))
        #expect(diffOutput.contains(#"+   AXButton "Item 3" [focused] (actions: press)"#))

        // 3. Wholesale replacement of all 16 items (>= 50% changed) -> falls back to full "TREE:\n..."
        let wholesaleChangedTree = makeWindow(focusedIndex: 1, prefix: "CompletelyDifferentAction")
        let fallbackTree = AXTreePruner.pruneAndRender(wholesaleChangedTree, previousSnapshot: snap1)
        #expect(fallbackTree.hasPrefix("TREE:\n"))
        #expect(fallbackTree.contains(#"AXButton "CompletelyDifferentAction 16""#))
    }

    @Test("pruneAndRender truncates large TREE: output cleanly to maxLines with exact omitted line count")
    func pruneAndRenderTruncatesToMaxLines() {
        let items = (1...30).map { idx in
            RawAXNode(role: "AXButton", title: "Row \(idx)", actions: ["AXPress"])
        }
        let root = RawAXNode(role: "AXWindow", title: "Big Table", children: items)
        // Full tree body has 1 (AXWindow) + 30 (AXButton) = 31 body lines (32 lines with "TREE:")
        let truncated = AXTreePruner.pruneAndRender(root, maxLines: 10)
        let lines = truncated.components(separatedBy: "\n")

        #expect(lines.count == 10)
        #expect(lines.first == "TREE:")
        // 1 header line ("TREE:") + 8 kept body lines + 1 footer line = 10 lines -> 31 - 8 = 23 lines omitted
        #expect(lines.last == "… (23 lines omitted)")
    }

    // MARK: - ScreenStreamCapturer Downscaling, Monotonic Frame IDs & Display Generation

    @Test("Portrait frames fit companion model limits without reducing standalone capture")
    func companionPortraitSize() {
        let size = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 1440, sourceHeightPx: 2560, maxWidthPx: 1152
        )
        #if SKYPILOT_AGH_COMPANION
        #expect(size.heightPx <= 1456)
        #expect(size.widthPx >= 818)
        #expect(size.widthPx % 2 == 0 && size.heightPx % 2 == 0)
        #expect(abs(Double(size.heightPx) * 9 / 16 - Double(size.widthPx)) <= 1)
        #else
        #expect(size.widthPx == 1152 && size.heightPx == 2048)
        #endif
    }

    @Test("ScreenStreamCapturer.computeTargetPixelSize preserves aspect ratio, enforces even dimensions >= 2, and avoids upscaling")
    func computeTargetPixelSizeMath() {
        // 14" MacBook Pro Retina (1512x982 @ 2x = 3024x1964) downscaled to maxWidthPx 1440
        let mbp14 = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 3024,
            sourceHeightPx: 1964,
            maxWidthPx: 1440
        )
        #expect(mbp14.widthPx == 1440)
        #expect(mbp14.heightPx == 936)
        #expect(mbp14.widthPx % 2 == 0)
        #expect(mbp14.heightPx % 2 == 0)

        // 16:10 Retina 2880x1800 -> 1440x900 exact
        let retina16x10 = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 2880,
            sourceHeightPx: 1800,
            maxWidthPx: 1440
        )
        #expect(retina16x10.widthPx == 1440)
        #expect(retina16x10.heightPx == 900)

        // Smaller display (1280x720) with maxWidthPx 1440 -> does NOT upscale
        let hd = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 1280,
            sourceHeightPx: 720,
            maxWidthPx: 1440
        )
        #expect(hd.widthPx == 1280)
        #expect(hd.heightPx == 720)

        // Odd dimensions and odd maxWidthPx -> always even and <= maxWidthPx
        let odd = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 1999,
            sourceHeightPx: 1001,
            maxWidthPx: 1001
        )
        #expect(odd.widthPx == 1000)
        #expect(odd.heightPx % 2 == 0)
        #expect(odd.heightPx >= 2)

        // Degenerate / zero / negative dimensions -> clamped safely to >= 2 even integers
        let degenerate = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 0,
            sourceHeightPx: -50,
            maxWidthPx: 0
        )
        #expect(degenerate.widthPx == 2)
        #expect(degenerate.heightPx == 2)

        let ultraWideBanner = ScreenStreamCapturer.computeTargetPixelSize(
            sourceWidthPx: 5000,
            sourceHeightPx: 1,
            maxWidthPx: 400
        )
        #expect(ultraWideBanner.widthPx == 400)
        #expect(ultraWideBanner.heightPx == 2)
    }

    @Test("ScreenStreamCapturer maintains strictly monotonic frameId and bumps displayGeneration on display ID or point-resolution changes")
    func capturerMonotonicFrameIdAndDisplayGeneration() async {
        let capturer = ScreenStreamCapturer()
        let displayA = DisplayGeometry(
            id: 101,
            originX: 0,
            originY: 0,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 2.0
        )
        let displayAResized = DisplayGeometry(
            id: 101,
            originX: 0,
            originY: 0,
            widthPoints: 1800,
            heightPoints: 1169,
            scaleFactor: 2.0
        )
        let displayB = DisplayGeometry(
            id: 202,
            originX: 1800,
            originY: 0,
            widthPoints: 2560,
            heightPoints: 1440,
            scaleFactor: 2.0
        )

        let f1 = capturer.allocateFrameMetadata(for: displayA)
        let f2 = capturer.allocateFrameMetadata(for: displayA)
        let f3 = capturer.allocateFrameMetadata(for: displayAResized)
        await capturer.updateExcludedWindows([12, 34])
        await capturer.stop()
        let f4 = capturer.allocateFrameMetadata(for: displayB)

        #expect(f1.frameId == 1 && f1.displayGeneration == 1)
        #expect(f2.frameId == 2 && f2.displayGeneration == 1)
        #expect(f3.frameId == 3 && f3.displayGeneration == 2)
        // Even after stop() and switching displays, frameId stays monotonic (4) and displayGeneration bumps to 3
        #expect(f4.frameId == 4 && f4.displayGeneration == 3)

        // Verify compatibility with ClientFrameFence
        let fence = ClientFrameFence()
        await fence.recordCapturedFrame(frameId: f1.frameId, displayGeneration: f1.displayGeneration)
        await fence.recordCapturedFrame(frameId: f3.frameId, displayGeneration: f3.displayGeneration)
        await fence.recordCapturedFrame(frameId: f4.frameId, displayGeneration: f4.displayGeneration)
        #expect(await fence.latestCapturedFrameId == 4)
        #expect(await fence.currentDisplayGeneration == 3)

        // Verify CapturedScreenFrame value semantics
        let sampleFrame = CapturedScreenFrame(
            frameId: f4.frameId,
            captureNtpMs: 1_797_916_161_000,
            displayGeneration: f4.displayGeneration,
            geometry: displayB,
            widthPx: 1440,
            heightPx: 810,
            jpegData: Data([0xFF, 0xD8, 0xFF, 0xD9])
        )
        #expect(sampleFrame == sampleFrame)
        #expect(sampleFrame.frameId == 4)
        #expect(sampleFrame.displayGeneration == 3)
    }

    // MARK: - AXWindowInspector Contract & Electron Detection

    @Test("AXWindowInspector detects Electron/Chromium apps and returns a safe non-blocking snapshot or permission token")
    func axWindowInspectorSafeInvocationAndElectronDetection() {
        #expect(
            AXWindowInspector.shouldEnableManualAccessibility(
                bundleIdentifier: "com.microsoft.VSCode",
                bundleURL: nil
            ) == true
        )
        #expect(
            AXWindowInspector.shouldEnableManualAccessibility(
                bundleIdentifier: "com.google.Chrome",
                bundleURL: nil
            ) == true
        )
        #expect(
            AXWindowInspector.shouldEnableManualAccessibility(
                bundleIdentifier: "com.apple.finder",
                bundleURL: nil
            ) == false
        )

        let result = AXWindowInspector.inspectFrontmostApplication(
            previousSnapshot: nil,
            maxDepth: 5,
            maxNodes: 50
        )
        #expect(!result.isEmpty)
        let validPrefix = result == "[accessibility_permission_required]"
            || result == "[no_frontmost_application]"
            || result == "[frontmost_is_skypilot]"
            || result.hasPrefix("TREE:\n")
        #expect(validPrefix)
    }

    // MARK: - Additional Adversarial & Concurrency Edge Cases

    @Test("Wrapper-rooted chains collapse cleanly, wrapper-enclosed unnamed controls receive sibling labels, and degenerate maxLines/previousSnapshot are resilient")
    func edgeCasesRootWrapperAndDegenerateSnapshotInputs() {
        let rootWrapped = RawAXNode(
            role: "AXGroup",
            children: [
                RawAXNode(
                    role: "AXScrollArea",
                    children: [
                        RawAXNode(role: "AXButton", title: "Launch", actions: ["AXPress"])
                    ]
                )
            ]
        )
        let collapsedRoot = AXTreePruner.pruneAndRender(rootWrapped)
        #expect(collapsedRoot == "TREE:\nAXButton \"Launch\" (actions: press)")

        // Preceding label before a single-item AXGroup wrapping an unnamed AXTextField
        let wrappedFieldWindow = RawAXNode(
            role: "AXWindow",
            title: "Form",
            children: [
                RawAXNode(role: "AXStaticText", value: "API Key:"),
                RawAXNode(
                    role: "AXGroup",
                    children: [
                        RawAXNode(role: "AXTextField", title: nil, value: "sk-live-123")
                    ]
                )
            ]
        )
        let wrappedFieldRendered = AXTreePruner.pruneAndRender(wrappedFieldWindow)
        #expect(wrappedFieldRendered.contains(#"AXTextField "API Key:" value="sk-live-123""#))

        // Passing "[unchanged]" or "DIFF:\n..." as previousSnapshot safely emits full TREE:
        #expect(AXTreePruner.pruneAndRender(wrappedFieldWindow, previousSnapshot: "[unchanged]").hasPrefix("TREE:\n"))
        #expect(AXTreePruner.pruneAndRender(wrappedFieldWindow, previousSnapshot: "DIFF:\n- foo").hasPrefix("TREE:\n"))

        // Degenerate maxLines = 1 and maxLines = 2 never trap or exceed maxLines
        let min1 = AXTreePruner.pruneAndRender(wrappedFieldWindow, maxLines: 1)
        #expect(min1.components(separatedBy: "\n").count == 1)
        #expect(min1 == "… (2 lines omitted)")

        let min2 = AXTreePruner.pruneAndRender(wrappedFieldWindow, maxLines: 2)
        #expect(min2.components(separatedBy: "\n").count == 2)
        #expect(min2 == "TREE:\n… (2 lines omitted)")
    }

    @Test("ScreenStreamCapturer frameId allocation is thread-safe and strictly unique under concurrent access")
    func capturerConcurrentFrameIdThreadSafety() async {
        let capturer = ScreenStreamCapturer()
        let display = DisplayGeometry(
            id: 77,
            originX: 0,
            originY: 0,
            widthPoints: 1440,
            heightPoints: 900,
            scaleFactor: 2.0
        )

        let allocated = await withTaskGroup(of: (Int, Int).self) { group in
            for _ in 0..<50 {
                group.addTask {
                    let meta = capturer.allocateFrameMetadata(for: display)
                    return (meta.frameId, meta.displayGeneration)
                }
            }
            var collected: [(Int, Int)] = []
            for await pair in group {
                collected.append(pair)
            }
            return collected
        }

        let frameIds = Set(allocated.map(\.0))
        #expect(frameIds == Set(1...50))
        #expect(allocated.allSatisfy { $0.1 == 1 })
    }

    // MARK: - Adversarial Review Regression Tests (Findings #1 - #5)

    @Test("Finding #1 & #2: shouldAcceptFrameStatus filters blank/idle/suspended frames, full DisplayGeometry changes bump displayGeneration, and excludedRevision tracks updates")
    func frameStatusFilteringFullGeometryGenerationAndExcludedRevision() async {
        // SCFrameStatus filtering
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.complete.rawValue) == true)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.started.rawValue) == true)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.idle.rawValue) == false)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.blank.rawValue) == false)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.suspended.rawValue) == false)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(SCFrameStatus.stopped.rawValue) == false)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(nil) == false)
        #expect(ScreenStreamCapturer.shouldAcceptFrameStatus(999) == false)

        // Full DisplayGeometry change detection (originX, originY, scaleFactor)
        let capturer = ScreenStreamCapturer()
        let base = DisplayGeometry(
            id: 1,
            originX: 0,
            originY: 0,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 2.0
        )
        let movedOrigin = DisplayGeometry(
            id: 1,
            originX: -1512,
            originY: 120,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 2.0
        )
        let changedScale = DisplayGeometry(
            id: 1,
            originX: -1512,
            originY: 120,
            widthPoints: 1512,
            heightPoints: 982,
            scaleFactor: 1.0
        )

        let m1 = capturer.allocateFrameMetadata(for: base)
        let m2 = capturer.allocateFrameMetadata(for: movedOrigin)
        let m3 = capturer.allocateFrameMetadata(for: changedScale)
        let m4 = capturer.allocateFrameMetadata(for: changedScale)

        #expect(m1.frameId == 1 && m1.displayGeneration == 1)
        #expect(m2.frameId == 2 && m2.displayGeneration == 2)
        #expect(m3.frameId == 3 && m3.displayGeneration == 3)
        #expect(m4.frameId == 4 && m4.displayGeneration == 3)

        // excludedRevision increments on every updateExcludedWindows mutation
        let rev0 = capturer.excludedRevisionForTesting
        await capturer.updateExcludedWindows([101, 102])
        let rev1 = capturer.excludedRevisionForTesting
        await capturer.updateExcludedWindows([101, 102, 103])
        let rev2 = capturer.excludedRevisionForTesting
        #expect(rev1 == rev0 + 1)
        #expect(rev2 == rev1 + 1)
    }

    @Test("Finding #3: AXWindowInspector guards self-PID, aborts hung nodes on terminal AXErrors, and retries transient AXManualAccessibility failures")
    func axWindowInspectorSafetyAndManualAXRetryPolicy() {
        #expect(AXWindowInspector.isValidTargetProcess(pid: 0, currentPID: 500) == false)
        #expect(AXWindowInspector.isValidTargetProcess(pid: -1, currentPID: 500) == false)
        #expect(AXWindowInspector.isValidTargetProcess(pid: 500, currentPID: 500) == false)
        #expect(AXWindowInspector.isValidTargetProcess(pid: 501, currentPID: 500) == true)

        #expect(AXWindowInspector.shouldAbortNodeOnAXError(.cannotComplete) == true)
        #expect(AXWindowInspector.shouldAbortNodeOnAXError(.apiDisabled) == true)
        #expect(AXWindowInspector.shouldAbortNodeOnAXError(.invalidUIElement) == true)
        #expect(AXWindowInspector.shouldAbortNodeOnAXError(.attributeUnsupported) == false)
        #expect(AXWindowInspector.shouldAbortNodeOnAXError(.noValue) == false)

        // Cold-start Electron app returning .cannotComplete must NOT be cached so next inspect retries
        #expect(AXWindowInspector.shouldCacheManualAXActivationResult(.cannotComplete) == false)
        #expect(AXWindowInspector.shouldCacheManualAXActivationResult(.success) == true)
        #expect(AXWindowInspector.shouldCacheManualAXActivationResult(.attributeUnsupported) == true)

        let keyA = AXWindowInspector.ManualAXCacheKey(pid: 1234, launchTime: 100.0)
        let keyRecycled = AXWindowInspector.ManualAXCacheKey(pid: 1234, launchTime: 250.0)
        #expect(keyA != keyRecycled)

        let liveResult = AXWindowInspector.inspectFrontmostApplication(
            previousSnapshot: nil,
            maxDepth: 5,
            maxNodes: 50
        )
        let allowed = liveResult == "[accessibility_permission_required]"
            || liveResult == "[no_frontmost_application]"
            || liveResult == "[frontmost_is_skypilot]"
            || liveResult.hasPrefix("TREE:\n")
        #expect(allowed)
    }

    @Test("Finding #4: Pass 8 preserves bracketed URL-less AXLink labels, Pass 2 flattens WebKit shared-AXURL children, and sentinel previousSnapshots do not diff")
    func pass8BracketedLinksWebKitSharedURLAndSentinelBaselines() {
        let webkitURL = "https://webkit.org/documentation"
        let root = RawAXNode(
            role: "AXWindow",
            title: "Safari",
            children: [
                // URL-less AXLink whose label comes from value="[Draft]"
                RawAXNode(role: "AXLink", title: nil, value: "[Draft]", actions: ["AXPress"]),
                // URL-less AXLink whose title starts with "[" but does not end with "]"
                RawAXNode(role: "AXLink", title: "[WIP] Launch Checklist", actions: ["AXPress"]),
                // Safari/WebKit AXLink where child AXStaticText carries the identical AXURL
                RawAXNode(
                    role: "AXLink",
                    title: nil,
                    url: webkitURL,
                    actions: ["AXPress"],
                    children: [
                        RawAXNode(
                            role: "AXStaticText",
                            value: "WebKit Documentation",
                            url: webkitURL
                        )
                    ]
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(rendered.contains("AXLink [Draft] (actions: press)"))
        #expect(rendered.contains("AXLink [[WIP] Launch Checklist] (actions: press)"))

        // WebKit link flattened into a single AXLink [WebKit Documentation](url#1) without duplicate child line
        let linkOccurrences = rendered.components(separatedBy: "[WebKit Documentation](url#1)").count - 1
        #expect(linkOccurrences == 1)
        #expect(rendered.contains("AXLink [WebKit Documentation](url#1) (actions: press)"))
        #expect(!rendered.contains("AXStaticText [WebKit Documentation](url#1)"))

        // Error sentinel tokens passed as previousSnapshot must never diff; they must emit fresh TREE:
        for sentinel in [
            "[no_frontmost_application]",
            "[accessibility_permission_required]",
            "[frontmost_is_skypilot]",
            "[unchanged]",
            "DIFF:\n- old"
        ] {
            let fresh = AXTreePruner.pruneAndRender(root, previousSnapshot: sentinel)
            #expect(fresh.hasPrefix("TREE:\n"))
        }
    }

    @Test("Finding #5: maxLines truncation retains [url#N]: footer definitions for links kept in the visible prefix without dangling URL tags")
    func maxLinesTruncationRetainsReferencedURLFooters() {
        var children: [RawAXNode] = [
            RawAXNode(role: "AXLink", title: "Pricing", url: "https://skypilot.dev/pricing"),
            RawAXNode(role: "AXLink", title: "Security", url: "https://skypilot.dev/security")
        ]
        for idx in 1...20 {
            children.append(RawAXNode(role: "AXButton", title: "Action \(idx)", actions: ["AXPress"]))
        }
        children.append(
            RawAXNode(role: "AXLink", title: "Omitted Bottom Link", url: "https://skypilot.dev/bottom-only")
        )

        let root = RawAXNode(role: "AXWindow", title: "Portal", children: children)
        let truncated = AXTreePruner.pruneAndRender(root, maxLines: 9)
        let lines = truncated.components(separatedBy: "\n")

        #expect(lines.count <= 9)
        #expect(lines.first == "TREE:")
        #expect(lines.last?.hasPrefix("… (") == true)
        #expect(lines.last?.hasSuffix(" lines omitted)") == true)

        // Kept links (url#1, url#2) MUST have their footer definitions included so no dangling tags exist
        #expect(truncated.contains("[Pricing](url#1)"))
        #expect(truncated.contains("[Security](url#2)"))
        #expect(truncated.contains("[url#1]: https://skypilot.dev/pricing"))
        #expect(truncated.contains("[url#2]: https://skypilot.dev/security"))
        // Omitted bottom link (url#3) was truncated away, so its footer must NOT consume budget
        #expect(!truncated.contains("[url#3]:"))
    }

    @Test("Skydive parity: AXTreePruner renders @(x,y) normalized element coordinates and ScreenStreamCapturer composites AI cursor arrow onto model frame")
    func skydiveParityNormalizedAXCoordsAndCompositeModelCursor() {
        let root = RawAXNode(
            role: "AXWindow",
            title: "Safari (com.apple.Safari) — Start Page",
            children: [
                RawAXNode(
                    role: "AXTextField",
                    title: "Search or enter website name",
                    value: "",
                    isFocused: true,
                    normalizedCenter: NormalizedPoint(x: 480, y: 58)
                ),
                RawAXNode(
                    role: "AXButton",
                    title: "Reload",
                    normalizedCenter: NormalizedPoint(x: 695, y: 58),
                    actions: ["AXPress"]
                )
            ]
        )

        let rendered = AXTreePruner.pruneAndRender(root)
        #expect(rendered.contains(#"AXTextField "Search or enter website name" value="" [focused] @(480,58)"#))
        #expect(rendered.contains(#"AXButton "Reload" @(695,58) (actions: press)"#))

        // Composite cursor test on uniform light gray 400x300 CIImage at normalized (250, 250) -> top-left quadrant
        let baseExtent = CGRect(x: 0, y: 0, width: 400, height: 300)
        let baseImage = CIImage(color: CIColor(red: 0.85, green: 0.85, blue: 0.85, alpha: 1.0))
            .cropped(to: baseExtent)
        let composited = ScreenStreamCapturer.compositeModelCursor(
            onto: baseImage,
            normalizedPoint: NormalizedPoint(x: 250, y: 250)
        )
        #expect(composited.extent == baseExtent)

        let ciCtx = CIContext(options: nil)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var nearPixels = [UInt8](repeating: 0, count: 24 * 24 * 4)
        var farPixels = [UInt8](repeating: 0, count: 24 * 24 * 4)

        // Near cursor tip: x=100, y=(1 - 0.25)*300 = 225 in bottom-left CIImage coordinates
        ciCtx.render(
            composited,
            toBitmap: &nearPixels,
            rowBytes: 24 * 4,
            bounds: CGRect(x: 98, y: 205, width: 24, height: 24),
            format: .RGBA8,
            colorSpace: colorSpace
        )
        // Far quadrant (bottom-right) untouched
        ciCtx.render(
            composited,
            toBitmap: &farPixels,
            rowBytes: 24 * 4,
            bounds: CGRect(x: 340, y: 20, width: 24, height: 24),
            format: .RGBA8,
            colorSpace: colorSpace
        )

        let hasDarkCursorCorePixel = stride(from: 0, to: nearPixels.count, by: 4).contains { idx in
            nearPixels[idx] < 50 && nearPixels[idx + 1] < 50
        }
        let farAllUniform = stride(from: 0, to: farPixels.count, by: 4).allSatisfy { idx in
            abs(Int(farPixels[idx]) - 217) <= 3
        }
        #expect(hasDarkCursorCorePixel == true)
        #expect(farAllUniform == true)
    }

    @Test("Topmost display fallback preserves bundleIdentifier and bundleURL so Chromium/Electron manual AX activates when SkyPilot is regular frontmost")
    func topmostWindowOwnerSnapshotPreservesBundleMetadataForManualAX() {
        let chromeURL = URL(fileURLWithPath: "/Applications/Google Chrome.app")
        let snapshot = AXWindowInspector.makeTopmostWindowOwnerSnapshot(
            ownerPID: 4242,
            fallbackOwnerName: "Google Chrome"
        ) { pid in
            #expect(pid == 4242)
            return (
                launchTime: 123.5,
                bundleIdentifier: "com.google.Chrome",
                bundleURL: chromeURL,
                localizedName: "Google Chrome"
            )
        }
        #expect(snapshot.pid == 4242)
        #expect(snapshot.launchTime == 123.5)
        #expect(snapshot.bundleIdentifier == "com.google.Chrome")
        #expect(snapshot.bundleURL == chromeURL)
        #expect(
            AXWindowInspector.shouldEnableManualAccessibility(
                bundleIdentifier: snapshot.bundleIdentifier,
                bundleURL: snapshot.bundleURL
            ) == true
        )
    }
}
