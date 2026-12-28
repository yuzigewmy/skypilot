import Foundation
import SkyPilotProtocol

// MARK: - Raw Accessibility Tree Node

public struct RawAXNode: Sendable, Equatable {
    public var role: String
    public var title: String?
    public var value: String?
    public var identifier: String?
    public var url: String?
    public var isEnabled: Bool
    public var isFocused: Bool
    public var isSelected: Bool
    public var normalizedCenter: NormalizedPoint?
    public var actions: [String]
    public var children: [RawAXNode]

    public init(
        role: String,
        title: String? = nil,
        value: String? = nil,
        identifier: String? = nil,
        url: String? = nil,
        isEnabled: Bool = true,
        isFocused: Bool = false,
        isSelected: Bool = false,
        normalizedCenter: NormalizedPoint? = nil,
        actions: [String] = [],
        children: [RawAXNode] = []
    ) {
        self.role = role
        self.title = title
        self.value = value
        self.identifier = identifier
        self.url = url
        self.isEnabled = isEnabled
        self.isFocused = isFocused
        self.isSelected = isSelected
        self.normalizedCenter = normalizedCenter
        self.actions = actions
        self.children = children
    }
}

// MARK: - 9-Pass Accessibility Tree Pruner & Incremental Diff Renderer

public enum AXTreePruner {
    private static let maxURLCharacterLength = 120

    private static let labelRoles: Set<String> = [
        "AXStaticText",
        "AXLabel"
    ]

    private static let labelableControlRoles: Set<String> = [
        "AXTextField",
        "AXTextArea",
        "AXSearchField",
        "AXSecureTextField",
        "AXPopUpButton",
        "AXComboBox",
        "AXSlider",
        "AXCheckBox",
        "AXRadioButton",
        "AXSwitch",
        "AXStepper",
        "AXIncrementor",
        "AXColorWell",
        "AXDisclosureTriangle",
        "AXDateField",
        "AXButton",
        "AXMenuButton",
        "AXTab"
    ]

    private static let selectableAncestorRoles: Set<String> = [
        "AXButton",
        "AXMenuItem",
        "AXCheckBox",
        "AXLink",
        "AXRow",
        "AXRadioButton",
        "AXTab",
        "AXMenuBarItem"
    ]

    private static let nonDescriptiveLeafRoles: Set<String> = [
        "AXGroup",
        "AXUnknown",
        "AXLayoutArea",
        "AXLayoutItem",
        "AXScrollArea",
        "AXSplitGroup",
        "AXSplitter",
        "AXCell",
        "AXSection",
        "AXGenericElement",
        "AXEmptyGroup",
        "AXStaticText"
    ]

    private static let collapsibleWrapperRoles: Set<String> = [
        "AXGroup",
        "AXLayoutArea",
        "AXLayoutItem",
        "AXScrollArea",
        "AXSplitGroup",
        "AXCell",
        "AXUnknown"
    ]

    static let interactiveRoles: Set<String> = [
        "AXButton",
        "AXTextField",
        "AXTextArea",
        "AXSearchField",
        "AXSecureTextField",
        "AXCheckBox",
        "AXRadioButton",
        "AXPopUpButton",
        "AXComboBox",
        "AXSlider",
        "AXMenuItem",
        "AXMenuButton",
        "AXMenuBarItem",
        "AXLink",
        "AXTab",
        "AXSwitch",
        "AXStepper",
        "AXIncrementor",
        "AXColorWell",
        "AXDisclosureTriangle",
        "AXRow",
        "AXOutlineRow"
    ]

    // MARK: - Public Entry Point

    public static func pruneAndRender(
        _ root: RawAXNode,
        previousSnapshot: String? = nil,
        maxLines: Int = 250
    ) -> String {
        pruneAndRenderWithBaseline(
            root,
            previousSnapshot: previousSnapshot,
            maxLines: maxLines
        ).wireOutput
    }

    /// Executes the 9-pass tree compression pipeline and returns both the compact wire snapshot
    /// (`TREE:\n...`, `DIFF:\n...`, or `[unchanged]`) and the full canonical `TREE:\n...` baseline
    /// representing the current UI state so subsequent turns diff against the latest tree even across `DIFF:` turns.
    public static func pruneAndRenderWithBaseline(
        _ root: RawAXNode,
        previousSnapshot: String? = nil,
        previousLineageID: String? = nil,
        lineageID: String? = nil,
        maxLines: Int = 250
    ) -> (wireOutput: String, newTreeBaseline: String) {
        let effectiveMaxLines = max(1, maxLines)
        var urlEntries: [(tag: String, truncatedURL: String)] = []
        var urlToTag: [String: String] = [:]

        // Execute the 9-pass tree compression pipeline in exact canonical order.
        var transformed = pass1AssociateLabelSiblings(root)
        transformed = pass2FlattenDescriptiveStaticTextIntoSelectableAncestors(transformed)
        let afterPass3 = pass3PruneEmptyDisabledElements(transformed, isRoot: true) ?? transformed
        let afterPass4 = pass4PruneNonDescriptiveSubtrees(afterPass3, isRoot: true) ?? afterPass3
        transformed = pass5MergeSingleItemWrapperChains(afterPass4)
        transformed = pass6FlattenRedundantHierarchy(transformed)
        transformed = pass7DeduplicateConsecutiveStaticTextSiblings(transformed)
        transformed = pass8ConvertLinksToMarkdown(
            transformed,
            urlToTag: &urlToTag,
            urlEntries: &urlEntries
        )
        transformed = pass9MergeAdjacentTextOnlyStaticTextSiblings(transformed)

        var nodeLines: [String] = []
        renderNodeLines(transformed, depth: 0, into: &nodeLines)

        let bodyLines = nodeLines + urlEntries.map { "[\($0.tag)]: \($0.truncatedURL)" }
        let fullTreeRendered = formatTruncatedTree(
            nodeLines: nodeLines,
            urlEntries: urlEntries,
            maxLines: effectiveMaxLines
        )
        let fullUntruncatedBody = bodyLines.joined(separator: "\n")

        if previousLineageID == lineageID, let previousBody = extractValidTreeBaseline(previousSnapshot) {
            if previousSnapshot == fullTreeRendered || previousBody == fullUntruncatedBody {
                return (wireOutput: "[unchanged]", newTreeBaseline: fullTreeRendered)
            }

            let prevLines = previousBody.components(separatedBy: "\n")
            let previousWasTruncated = prevLines.last.map {
                $0.hasPrefix("… (") && $0.hasSuffix(" lines omitted)")
            } ?? false

            if !previousWasTruncated {
                let diffLines = computeUnifiedDiffLines(
                    oldLines: prevLines,
                    newLines: bodyLines,
                    contextRadius: 1,
                    effectiveMaxLines: effectiveMaxLines
                )
                let diff = (["DIFF:"] + diffLines).joined(separator: "\n")
                if !diffLines.isEmpty,
                   diff.utf8.count * 5 < fullTreeRendered.utf8.count * 3,
                   1 + diffLines.count <= effectiveMaxLines {
                    return (wireOutput: diff, newTreeBaseline: fullTreeRendered)
                }
            }
        }

        return (wireOutput: fullTreeRendered, newTreeBaseline: fullTreeRendered)
    }

    // MARK: - Pass 1: Associate Title / Label Siblings (Preceding or Inside Unnamed Control)

    private static func pass1AssociateLabelSiblings(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass1AssociateLabelSiblings)

        // 1A: Inner label child inside an unnamed control (excluding selectable ancestors handled by Pass 2
        // unless it is a form/popup control whose direct static text children act as its label).
        if labelableControlRoles.contains(current.role),
           !selectableAncestorRoles.contains(current.role),
           cleanText(current.title) == nil,
           !current.children.isEmpty {
            var extractedLabels: [String] = []
            var remainingChildren: [RawAXNode] = []
            for child in current.children {
                if isPureLabelNode(child), let text = effectiveStaticText(child) {
                    if !extractedLabels.contains(text) {
                        extractedLabels.append(text)
                    }
                } else {
                    remainingChildren.append(child)
                }
            }
            if !extractedLabels.isEmpty {
                current.title = extractedLabels.joined(separator: " ")
                current.children = remainingChildren
            }
        }

        // 1B: Preceding AXStaticText / label sibling immediately before an unnamed control.
        if current.children.count >= 2 {
            var merged: [RawAXNode] = []
            merged.reserveCapacity(current.children.count)
            var idx = 0
            while idx < current.children.count {
                if idx + 1 < current.children.count {
                    let candidateLabel = current.children[idx]
                    var candidateNext = current.children[idx + 1]
                    if isPureLabelNode(candidateLabel),
                       let labelText = effectiveStaticText(candidateLabel) {
                        if labelableControlRoles.contains(candidateNext.role),
                           cleanText(candidateNext.title) == nil,
                           !hasDescriptiveTextDescendants(candidateNext) {
                            candidateNext.title = labelText
                            merged.append(candidateNext)
                            idx += 2
                            continue
                        }
                        if isPureStructuralContainer(candidateNext),
                           candidateNext.children.count == 1,
                           labelableControlRoles.contains(candidateNext.children[0].role),
                           cleanText(candidateNext.children[0].title) == nil,
                           !hasDescriptiveTextDescendants(candidateNext.children[0]) {
                            candidateNext.children[0].title = labelText
                            merged.append(candidateNext)
                            idx += 2
                            continue
                        }
                    }
                }
                merged.append(current.children[idx])
                idx += 1
            }
            current.children = merged
        }

        return current
    }

    // MARK: - Pass 2: Flatten Descriptive Static Text Children into Selectable Ancestor

    private static func pass2FlattenDescriptiveStaticTextIntoSelectableAncestors(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass2FlattenDescriptiveStaticTextIntoSelectableAncestors)

        guard selectableAncestorRoles.contains(current.role), !current.children.isEmpty else {
            return current
        }

        var pieces: [String] = []
        if let existingTitle = cleanText(current.title) {
            pieces.append(existingTitle)
        }

        let ancestorURL = cleanText(current.url)
        var extractedAny = false
        current.children = extractDescriptiveStaticText(
            from: current.children,
            ancestorURL: ancestorURL,
            pieces: &pieces,
            extractedAny: &extractedAny
        )

        if extractedAny, !pieces.isEmpty {
            current.title = pieces.joined(separator: " ")
        }

        return current
    }

    private static func extractDescriptiveStaticText(
        from children: [RawAXNode],
        ancestorURL: String?,
        pieces: inout [String],
        extractedAny: inout Bool
    ) -> [RawAXNode] {
        var remaining: [RawAXNode] = []
        for var child in children {
            if isDescriptiveLabelForAncestor(child, ancestorURL: ancestorURL),
               let text = effectiveStaticText(child) {
                extractedAny = true
                if !pieces.contains(text) {
                    pieces.append(text)
                }
                continue
            }

            if isPureStructuralContainerForAncestor(child, ancestorURL: ancestorURL) {
                child.children = extractDescriptiveStaticText(
                    from: child.children,
                    ancestorURL: ancestorURL,
                    pieces: &pieces,
                    extractedAny: &extractedAny
                )
                if child.children.isEmpty {
                    continue
                }
            }

            remaining.append(child)
        }
        return remaining
    }

    // MARK: - Pass 3: Prune Empty Disabled Elements

    private static func pass3PruneEmptyDisabledElements(_ node: RawAXNode, isRoot: Bool) -> RawAXNode? {
        var current = node
        current.children = current.children.compactMap { pass3PruneEmptyDisabledElements($0, isRoot: false) }

        if !isRoot,
           !current.isEnabled,
           cleanText(current.title) == nil,
           cleanText(current.value) == nil,
           cleanText(current.url) == nil,
           !current.isFocused,
           !current.isSelected,
           !hasInteractiveDescendant(current) {
            return nil
        }

        return current
    }

    // MARK: - Pass 4: Prune Non-Descriptive Subtrees

    private static func pass4PruneNonDescriptiveSubtrees(_ node: RawAXNode, isRoot: Bool) -> RawAXNode? {
        var current = node
        current.children = current.children.compactMap { pass4PruneNonDescriptiveSubtrees($0, isRoot: false) }

        if !isRoot,
           nonDescriptiveLeafRoles.contains(current.role),
           cleanText(current.title) == nil,
           cleanText(current.value) == nil,
           cleanText(current.url) == nil,
           current.actions.isEmpty,
           !current.isFocused,
           !current.isSelected,
           current.children.isEmpty {
            return nil
        }

        return current
    }

    // MARK: - Pass 5: Merge Single-Item Non-Interactive Wrapper Chains

    private static func pass5MergeSingleItemWrapperChains(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass5MergeSingleItemWrapperChains)

        if collapsibleWrapperRoles.contains(current.role),
           cleanText(current.title) == nil,
           cleanText(current.value) == nil,
           cleanText(current.url) == nil,
           current.actions.isEmpty,
           !current.isFocused,
           !current.isSelected,
           current.children.count == 1,
           (current.isEnabled || !current.children[0].isEnabled) {
            return current.children[0]
        }

        return current
    }

    // MARK: - Pass 6: Flatten Redundant Hierarchy (Same Role & Same Text)

    private static func pass6FlattenRedundantHierarchy(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass6FlattenRedundantHierarchy)

        if current.children.count == 1 {
            let child = current.children[0]
            if current.role == child.role,
               hasIdenticalSemanticText(current, child),
               hasCompatibleURL(current, child) {
                current.title = cleanText(current.title) ?? cleanText(child.title)
                current.value = cleanText(current.value) ?? cleanText(child.value)
                current.identifier = current.identifier ?? child.identifier
                current.url = cleanText(current.url) ?? cleanText(child.url)
                current.isEnabled = current.isEnabled && child.isEnabled
                current.isFocused = current.isFocused || child.isFocused
                current.isSelected = current.isSelected || child.isSelected
                current.normalizedCenter = current.normalizedCenter ?? child.normalizedCenter
                current.actions = deduplicatedStrings(current.actions + child.actions)
                current.children = child.children
            }
        }

        return current
    }

    // MARK: - Pass 7: Flatten Repetitive Consecutive Static Text Siblings

    private static func pass7DeduplicateConsecutiveStaticTextSiblings(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass7DeduplicateConsecutiveStaticTextSiblings)

        guard current.children.count >= 2 else {
            return current
        }

        var deduplicated: [RawAXNode] = []
        deduplicated.reserveCapacity(current.children.count)

        for child in current.children {
            if var last = deduplicated.last,
               last.role == "AXStaticText",
               child.role == "AXStaticText",
               last.children.isEmpty,
               child.children.isEmpty,
               let prevText = effectiveStaticText(last),
               let currText = effectiveStaticText(child),
               prevText == currText,
               cleanText(last.url) == cleanText(child.url) {
                last.isFocused = last.isFocused || child.isFocused
                last.isSelected = last.isSelected || child.isSelected
                last.isEnabled = last.isEnabled && child.isEnabled
                last.actions = deduplicatedStrings(last.actions + child.actions)
                deduplicated[deduplicated.count - 1] = last
            } else {
                deduplicated.append(child)
            }
        }

        current.children = deduplicated
        return current
    }

    // MARK: - Pass 8: Convert AXLink / URL Nodes into Markdown [Title](url#N) + Deduplicated Footer

    private static func pass8ConvertLinksToMarkdown(
        _ node: RawAXNode,
        urlToTag: inout [String: String],
        urlEntries: inout [(tag: String, truncatedURL: String)]
    ) -> RawAXNode {
        var current = node

        if let rawURL = cleanText(current.url) {
            let tag: String
            if let existingTag = urlToTag[rawURL] {
                tag = existingTag
            } else {
                let newTag = "url#\(urlEntries.count + 1)"
                urlToTag[rawURL] = newTag
                urlEntries.append((tag: newTag, truncatedURL: truncateURLUTF8Safe(rawURL)))
                tag = newTag
            }

            let linkLabel = cleanText(current.title)
                ?? cleanText(current.value)
                ?? cleanText(current.identifier)
                ?? "Link"

            if cleanText(current.value) == linkLabel {
                current.value = nil
            }
            current.title = "[\(linkLabel)](\(tag))"
            current.url = nil
        } else if current.role == "AXLink" {
            let linkLabel = cleanText(current.title)
                ?? cleanText(current.value)
                ?? cleanText(current.identifier)
                ?? "Link"
            if cleanText(current.value) == linkLabel {
                current.value = nil
            }
            current.title = (linkLabel.hasPrefix("[") && linkLabel.hasSuffix("]"))
                ? linkLabel
                : "[\(linkLabel)]"
        }

        current.children = current.children.map {
            pass8ConvertLinksToMarkdown($0, urlToTag: &urlToTag, urlEntries: &urlEntries)
        }
        return current
    }

    // MARK: - Pass 9: Merge Adjacent Text-Only AXStaticText Siblings

    private static func pass9MergeAdjacentTextOnlyStaticTextSiblings(_ node: RawAXNode) -> RawAXNode {
        var current = node
        current.children = current.children.map(pass9MergeAdjacentTextOnlyStaticTextSiblings)

        guard current.children.count >= 2 else {
            return current
        }

        var merged: [RawAXNode] = []
        merged.reserveCapacity(current.children.count)

        for child in current.children {
            if var last = merged.last,
               isMergeableTextOnlyStaticText(last),
               isMergeableTextOnlyStaticText(child),
               last.isEnabled == child.isEnabled,
               let prevText = effectiveStaticText(last),
               let nextText = effectiveStaticText(child) {
                last.title = nil
                last.value = "\(prevText) \(nextText)"
                merged[merged.count - 1] = last
            } else {
                merged.append(child)
            }
        }

        current.children = merged
        return current
    }

    // MARK: - Tree Rendering & Truncation Helpers

    private static func renderNodeLines(_ node: RawAXNode, depth: Int, into lines: inout [String]) {
        let indent = String(repeating: "  ", count: depth)
        var parts: [String] = ["\(indent)\(node.role)"]

        if node.role == "AXStaticText" {
            if let text = effectiveStaticText(node) {
                if isFormattedMarkdownLink(text) {
                    parts.append(text)
                } else {
                    parts.append("\"\(text)\"")
                }
            }
        } else {
            let cleanedTitle = cleanText(node.title)
            let cleanedValue = cleanText(node.value)

            if let cleanedTitle {
                if isFormattedMarkdownLink(cleanedTitle)
                    || (node.role == "AXLink" && cleanedTitle.hasPrefix("[") && cleanedTitle.hasSuffix("]")) {
                    parts.append(cleanedTitle)
                } else {
                    parts.append("\"\(cleanedTitle)\"")
                }
            }

            if let cleanedValue, cleanedValue != cleanedTitle {
                parts.append("value=\"\(cleanedValue)\"")
            } else if node.isFocused, node.isEnabled, node.value == "",
                      ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(node.role) {
                parts.append(#"value="""#)
            }

            if cleanedTitle == nil, cleanedValue == nil, let cleanedId = cleanText(node.identifier) {
                parts.append("id=\"\(cleanedId)\"")
            }
        }

        if !node.isEnabled {
            parts.append("[disabled]")
        }
        if node.isFocused {
            parts.append("[focused]")
        }
        if node.isSelected {
            parts.append("[selected]")
        }
        if let pt = node.normalizedCenter {
            parts.append("@(\(pt.x),\(pt.y))")
        }

        let normalizedActions = deduplicatedStrings(node.actions.compactMap(normalizeActionName))
        if !normalizedActions.isEmpty {
            parts.append("(actions: \(normalizedActions.joined(separator: ", ")))")
        }

        lines.append(parts.joined(separator: " "))

        for child in node.children {
            renderNodeLines(child, depth: depth + 1, into: &lines)
        }
    }

    private static func formatTruncatedTree(
        nodeLines: [String],
        urlEntries: [(tag: String, truncatedURL: String)],
        maxLines: Int
    ) -> String {
        let allFooterLines = urlEntries.map { "[\($0.tag)]: \($0.truncatedURL)" }
        let totalBodyCount = nodeLines.count + allFooterLines.count
        let fullCount = 1 + totalBodyCount

        if fullCount <= maxLines {
            return (["TREE:"] + nodeLines + allFooterLines).joined(separator: "\n")
        }

        if maxLines <= 1 {
            return "… (\(totalBodyCount) lines omitted)"
        }
        if maxLines == 2 {
            return "TREE:\n… (\(totalBodyCount) lines omitted)"
        }

        let availableSlots = maxLines - 2
        var chosenNodeCount = min(availableSlots, nodeLines.count)
        var chosenFooters: [String] = []

        if !urlEntries.isEmpty, !nodeLines.isEmpty {
            var matched = false
            var candidateK = min(availableSlots, nodeLines.count)
            while candidateK >= 1 {
                let prefixSlice = nodeLines.prefix(candidateK)
                let referencedTags = extractReferencedURLTags(in: prefixSlice)
                if candidateK + referencedTags.count <= availableSlots {
                    chosenNodeCount = candidateK
                    chosenFooters = urlEntries
                        .filter { referencedTags.contains($0.tag) }
                        .map { "[\($0.tag)]: \($0.truncatedURL)" }
                    matched = true
                    break
                }
                candidateK -= 1
            }

            if !matched {
                chosenNodeCount = min(1, availableSlots)
                chosenFooters = []
            }
        }

        let keptBodyCount = chosenNodeCount + chosenFooters.count
        let omittedCount = max(1, totalBodyCount - keptBodyCount)

        var result: [String] = []
        result.reserveCapacity(1 + keptBodyCount + 1)
        result.append("TREE:")
        result.append(contentsOf: nodeLines.prefix(chosenNodeCount))
        result.append(contentsOf: chosenFooters)
        result.append("… (\(omittedCount) lines omitted)")
        return result.joined(separator: "\n")
    }

    private static func extractReferencedURLTags(in lines: ArraySlice<String>) -> Set<String> {
        var tags = Set<String>()
        let needle = "](url#"
        for line in lines {
            var searchStart = line.startIndex
            while let range = line.range(of: needle, range: searchStart..<line.endIndex) {
                var cursor = range.upperBound
                while cursor < line.endIndex, line[cursor].isNumber {
                    cursor = line.index(after: cursor)
                }
                if cursor > range.upperBound, cursor < line.endIndex, line[cursor] == ")" {
                    let digits = line[range.upperBound..<cursor]
                    tags.insert("url#\(digits)")
                }
                searchStart = cursor
            }
        }
        return tags
    }

    // MARK: - Baseline Validation & Bounded Line-Level Diff

    private static func extractValidTreeBaseline(_ previousSnapshot: String?) -> String? {
        guard let previousSnapshot else {
            return nil
        }
        let trimmed = previousSnapshot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !previousSnapshot.hasPrefix("DIFF:\n")
        else {
            return nil
        }

        if previousSnapshot.hasPrefix("TREE:\n") {
            let body = String(previousSnapshot.dropFirst("TREE:\n".count))
            return body.isEmpty ? nil : body
        }

        // Reject error/status sentinel tokens such as "[unchanged]", "[no_frontmost_application]",
        // "[accessibility_permission_required]", and "[frontmost_is_skypilot]".
        if trimmed.hasPrefix("["), trimmed.hasSuffix("]"), !trimmed.contains("\n") {
            return nil
        }

        guard trimmed.hasPrefix("AX") else {
            return nil
        }
        return previousSnapshot
    }

    private enum DiffOpKind {
        case unchanged
        case removed
        case inserted
    }

    private static func computeUnifiedDiffLines(
        oldLines: [String],
        newLines: [String],
        contextRadius: Int,
        effectiveMaxLines: Int
    ) -> [String] {
        guard !newLines.isEmpty,
              max(oldLines.count, newLines.count) <= max(effectiveMaxLines * 2, 1000)
        else {
            return []
        }

        let difference = newLines.difference(from: oldLines)
        if difference.isEmpty {
            return []
        }

        var removedOffsets = Set<Int>()
        for change in difference.removals {
            if case let .remove(offset, _, _) = change {
                removedOffsets.insert(offset)
            }
        }

        var insertedByOffset: [Int: String] = [:]
        for change in difference.insertions {
            if case let .insert(offset, element, _) = change {
                insertedByOffset[offset] = element
            }
        }

        var ops: [(kind: DiffOpKind, text: String)] = []
        ops.reserveCapacity(oldLines.count + insertedByOffset.count)

        var oldIdx = 0
        var newIdx = 0
        while oldIdx < oldLines.count || newIdx < newLines.count {
            while oldIdx < oldLines.count, removedOffsets.contains(oldIdx) {
                ops.append((.removed, oldLines[oldIdx]))
                oldIdx += 1
            }
            while let insertedLine = insertedByOffset[newIdx] {
                ops.append((.inserted, insertedLine))
                newIdx += 1
            }
            if oldIdx < oldLines.count, newIdx < newLines.count {
                ops.append((.unchanged, newLines[newIdx]))
                oldIdx += 1
                newIdx += 1
            }
        }

        var includeIndex = [Bool](repeating: false, count: ops.count)
        for (idx, op) in ops.enumerated() where op.kind != .unchanged {
            let low = max(0, idx - contextRadius)
            let high = min(ops.count - 1, idx + contextRadius)
            for neighbor in low...high {
                includeIndex[neighbor] = true
            }
        }

        var rendered: [String] = []
        var previousIncludedIdx: Int?
        for (idx, op) in ops.enumerated() where includeIndex[idx] {
            if let prev = previousIncludedIdx, idx > prev + 1 {
                rendered.append("@@ ... @@")
            }
            switch op.kind {
            case .unchanged:
                rendered.append("  \(op.text)")
            case .removed:
                rendered.append("- \(op.text)")
            case .inserted:
                rendered.append("+ \(op.text)")
            }
            previousIncludedIdx = idx
        }

        return rendered
    }

    // MARK: - Node Predicates & String Utilities

    private static func cleanText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let components = trimmed.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
        return components.isEmpty ? nil : components.joined(separator: " ")
    }

    private static func effectiveStaticText(_ node: RawAXNode) -> String? {
        let cleanedTitle = cleanText(node.title)
        let cleanedValue = cleanText(node.value)
        switch (cleanedTitle, cleanedValue) {
        case let (t?, v?):
            return t == v ? t : "\(t) \(v)"
        case let (t?, nil):
            return t
        case let (nil, v?):
            return v
        case (nil, nil):
            return nil
        }
    }

    private static func isPureLabelNode(_ node: RawAXNode) -> Bool {
        labelRoles.contains(node.role)
            && node.children.isEmpty
            && cleanText(node.url) == nil
            && node.actions.isEmpty
            && !node.isFocused
            && !node.isSelected
            && effectiveStaticText(node) != nil
    }

    private static func isDescriptiveLabelForAncestor(
        _ node: RawAXNode,
        ancestorURL: String?
    ) -> Bool {
        let nodeURL = cleanText(node.url)
        let urlCompatible = nodeURL == nil || (ancestorURL != nil && nodeURL == ancestorURL)
        return labelRoles.contains(node.role)
            && node.children.isEmpty
            && urlCompatible
            && node.actions.isEmpty
            && !node.isFocused
            && !node.isSelected
            && effectiveStaticText(node) != nil
    }

    private static func isPureStructuralContainer(_ node: RawAXNode) -> Bool {
        collapsibleWrapperRoles.contains(node.role)
            && cleanText(node.title) == nil
            && cleanText(node.value) == nil
            && cleanText(node.url) == nil
            && node.actions.isEmpty
            && !node.isFocused
            && !node.isSelected
    }

    private static func isPureStructuralContainerForAncestor(
        _ node: RawAXNode,
        ancestorURL: String?
    ) -> Bool {
        let nodeURL = cleanText(node.url)
        let urlCompatible = nodeURL == nil || (ancestorURL != nil && nodeURL == ancestorURL)
        return collapsibleWrapperRoles.contains(node.role)
            && cleanText(node.title) == nil
            && cleanText(node.value) == nil
            && urlCompatible
            && node.actions.isEmpty
            && !node.isFocused
            && !node.isSelected
    }

    private static func isMergeableTextOnlyStaticText(_ node: RawAXNode) -> Bool {
        guard node.role == "AXStaticText",
              node.children.isEmpty,
              cleanText(node.url) == nil,
              node.actions.isEmpty,
              !node.isFocused,
              !node.isSelected,
              let text = effectiveStaticText(node),
              !isFormattedMarkdownLink(text)
        else {
            return false
        }
        return true
    }

    private static func hasDescriptiveTextDescendants(_ node: RawAXNode) -> Bool {
        for child in node.children {
            if labelRoles.contains(child.role), effectiveStaticText(child) != nil {
                return true
            }
            if cleanText(child.title) != nil || cleanText(child.value) != nil {
                return true
            }
            if hasDescriptiveTextDescendants(child) {
                return true
            }
        }
        return false
    }

    private static func isInteractiveNode(_ node: RawAXNode) -> Bool {
        guard node.isEnabled else {
            return node.isFocused || node.isSelected
        }
        return interactiveRoles.contains(node.role)
            || !node.actions.isEmpty
            || cleanText(node.url) != nil
            || node.isFocused
            || node.isSelected
    }

    private static func hasInteractiveDescendant(_ node: RawAXNode) -> Bool {
        for child in node.children {
            if isInteractiveNode(child) || hasInteractiveDescendant(child) {
                return true
            }
        }
        return false
    }

    private static func hasIdenticalSemanticText(_ lhs: RawAXNode, _ rhs: RawAXNode) -> Bool {
        if lhs.role == "AXStaticText" && rhs.role == "AXStaticText" {
            return effectiveStaticText(lhs) == effectiveStaticText(rhs)
        }
        return cleanText(lhs.title) == cleanText(rhs.title)
            && cleanText(lhs.value) == cleanText(rhs.value)
    }

    private static func hasCompatibleURL(_ lhs: RawAXNode, _ rhs: RawAXNode) -> Bool {
        let u1 = cleanText(lhs.url)
        let u2 = cleanText(rhs.url)
        return u1 == nil || u2 == nil || u1 == u2
    }

    private static func isFormattedMarkdownLink(_ text: String) -> Bool {
        guard text.hasPrefix("["),
              text.hasSuffix(")"),
              let markerRange = text.range(of: "](url#", options: .backwards)
        else {
            return false
        }
        let digits = text[markerRange.upperBound..<text.index(before: text.endIndex)]
        return !digits.isEmpty && digits.allSatisfy(\.isNumber)
    }

    private static func truncateURLUTF8Safe(_ url: String) -> String {
        guard url.count > maxURLCharacterLength else {
            return url
        }
        return String(url.prefix(maxURLCharacterLength - 1)) + "…"
    }

    private static func normalizeActionName(_ raw: String) -> String? {
        guard let cleaned = cleanText(raw) else { return nil }
        if cleaned.hasPrefix("AX"), cleaned.count > 2 {
            let afterPrefix = cleaned.dropFirst(2)
            if let firstChar = afterPrefix.first, firstChar.isUppercase {
                return firstChar.lowercased() + afterPrefix.dropFirst()
            }
        }
        return cleaned
    }

    private static func deduplicatedStrings(_ items: [String]) -> [String] {
        var seen = Set<String>()
        var output: [String] = []
        output.reserveCapacity(items.count)
        for item in items where seen.insert(item).inserted {
            output.append(item)
        }
        return output
    }
}
