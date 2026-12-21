import AppKit
import Foundation

public enum LabelSegment: Equatable, Sendable {
    case text(String)
    case sfSymbol(String)
}

public enum SFSymbolLabelParser {
    private static let tokenPrefix = "[[sf:"
    private static let tokenSuffix = "]]"

    /// Extracts inline `[[sf:<name>]]` tokens where `<name>` matches `^[A-Za-z0-9._-]+$`.
    /// Malformed, empty (`[[sf:]]`), or unclosed (`[[sf:unclosed`) tokens degrade gracefully to
    /// literal `.text(...)` segments, coalescing adjacent text runs without swallowing later valid tokens.
    public static func parse(_ raw: String) -> [LabelSegment] {
        guard !raw.isEmpty else {
            return []
        }

        var segments: [LabelSegment] = []
        var pendingText = ""
        var cursor = raw.startIndex

        func flushPendingText() {
            guard !pendingText.isEmpty else { return }
            if case let .text(existing)? = segments.last {
                segments[segments.count - 1] = .text(existing + pendingText)
            } else {
                segments.append(.text(pendingText))
            }
            pendingText.removeAll(keepingCapacity: true)
        }

        while cursor < raw.endIndex {
            guard let prefixRange = raw.range(of: tokenPrefix, range: cursor..<raw.endIndex) else {
                pendingText.append(contentsOf: raw[cursor..<raw.endIndex])
                break
            }

            if prefixRange.lowerBound > cursor {
                pendingText.append(contentsOf: raw[cursor..<prefixRange.lowerBound])
            }

            let nameStart = prefixRange.upperBound
            var nameEnd = nameStart
            while nameEnd < raw.endIndex, isValidSymbolNameCharacter(raw[nameEnd]) {
                nameEnd = raw.index(after: nameEnd)
            }

            if nameEnd > nameStart, raw[nameEnd..<raw.endIndex].hasPrefix(tokenSuffix) {
                flushPendingText()
                let symbolName = String(raw[nameStart..<nameEnd])
                segments.append(.sfSymbol(symbolName))
                cursor = raw.index(nameEnd, offsetBy: tokenSuffix.count)
            } else {
                // Degrade only the `[[sf:` prefix to literal text so any subsequent `[[sf:...]]`
                // token later in the string is still discovered and parsed properly.
                pendingText.append(tokenPrefix)
                cursor = nameStart
            }
        }

        flushPendingText()
        return segments
    }

    /// Builds an `NSAttributedString` embedding configured SF Symbol `NSTextAttachment`s when available
    /// on the running macOS version, degrading gracefully to literal `[\(name)]` text when a symbol does not exist.
    @MainActor
    public static func buildAttributedString(
        _ raw: String,
        font: NSFont,
        color: NSColor
    ) -> NSAttributedString {
        let segments = parse(raw)
        let baseAttributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color
        ]

        guard !segments.isEmpty else {
            return NSAttributedString(string: "", attributes: baseAttributes)
        }

        let output = NSMutableAttributedString()
        let symbolConfig = NSImage.SymbolConfiguration(
            pointSize: font.pointSize,
            weight: symbolWeight(for: font)
        )

        for segment in segments {
            switch segment {
            case let .text(string):
                output.append(NSAttributedString(string: string, attributes: baseAttributes))

            case let .sfSymbol(name):
                if let baseImage = NSImage(systemSymbolName: name, accessibilityDescription: name) {
                    let configured = baseImage.withSymbolConfiguration(symbolConfig) ?? baseImage
                    configured.isTemplate = true

                    let attachment = NSTextAttachment()
                    attachment.image = configured

                    let attachmentString = NSMutableAttributedString(attachment: attachment)
                    attachmentString.addAttributes(
                        baseAttributes,
                        range: NSRange(location: 0, length: attachmentString.length)
                    )
                    output.append(attachmentString)
                } else {
                    output.append(NSAttributedString(string: "[\(name)]", attributes: baseAttributes))
                }
            }
        }

        return output
    }

    private static func symbolWeight(for font: NSFont) -> NSFont.Weight {
        if let traits = font.fontDescriptor.object(forKey: .traits) as? [NSFontDescriptor.TraitKey: Any],
           let rawWeight = traits[.weight] as? CGFloat {
            return NSFont.Weight(rawValue: rawWeight)
        }
        return .regular
    }

    private static func isValidSymbolNameCharacter(_ character: Character) -> Bool {
        guard character.unicodeScalars.count == 1,
              let scalar = character.unicodeScalars.first
        else {
            return false
        }
        switch scalar.value {
        case 0x30...0x39, // 0-9
             0x41...0x5A, // A-Z
             0x61...0x7A, // a-z
             0x2E,        // .
             0x5F,        // _
             0x2D:        // -
            return true
        default:
            return false
        }
    }
}
