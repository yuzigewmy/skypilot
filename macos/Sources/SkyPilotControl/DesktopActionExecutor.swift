import AppKit
import Carbon
import CoreGraphics
import Foundation
import os
import SkyPilotProtocol

public enum DesktopActionExecutorError: Error, Sendable, Equatable {
    case cancelledByInterruption
    case unsupportedKey(String)
    case invalidAngle
    case releaseRequired(DesktopActionKind)
    case mouseButtonAlreadyHeld
    case symbolicHotkeyWhileHeld
    case invalidSymbolicHotkey
    case targetWindowUnavailable
    case targetOccluded
    case backgroundFocusUnavailable
    case backgroundClearUnavailable
}

extension DesktopActionExecutorError: CustomStringConvertible {
    public var description: String {
        switch self {
        case .cancelledByInterruption: return "Interrupted by user input"
        case let .unsupportedKey(name): return "Unsupported key: \(name)"
        case .invalidAngle: return "Mouse angle must be between -360 and 360 degrees."
        case .releaseRequired(.confirm): return "Use release before confirm."
        case .releaseRequired(.type): return "Use release before text when any keys or modifiers are held."
        case let .releaseRequired(kind):
            return "Use release before \(kind.rawValue) when any keys or modifiers are held."
        case .mouseButtonAlreadyHeld: return "Mouse button is already held."
        case .invalidSymbolicHotkey: return "Use a symbolic hotkey on its own."
        case .symbolicHotkeyWhileHeld:
            return "Use release before a symbolic hotkey when keys or mouse buttons are held."
        case .targetWindowUnavailable: return "No target window at this point."
        case .targetOccluded: return "target_occluded"
        case .backgroundFocusUnavailable: return "Cannot focus an editable background field at this point."
        case .backgroundClearUnavailable: return "Cannot clear the background field through Accessibility."
        }
    }
}

public enum SyntheticMouseEventKind: String, Sendable, Equatable {
    case move
    case down
    case up
    case drag
}

public struct PostedSyntheticEvent: Sendable, Equatable {
    public enum Payload: Sendable, Equatable {
        case mouse(
            kind: SyntheticMouseEventKind,
            button: MouseButton,
            location: CGPoint,
            clickState: Int64
        )
        case scroll(location: CGPoint, deltaX: Int32, deltaY: Int32)
        case key(keyCode: CGKeyCode, isDown: Bool, flags: CGEventFlags, unicodeText: String?)
        case warpCursor(to: CGPoint, reassociateMouse: Bool)
    }

    public let userData: Int64
    public let payload: Payload

    public init(userData: Int64, payload: Payload) {
        self.userData = userData
        self.payload = payload
    }
}

public protocol EventPostingBackend: Sendable {
    func currentPhysicalCursorLocation() -> CGPoint?
    func warpPhysicalCursor(to point: CGPoint, reassociate: Bool)
    func postMouseEvent(
        kind: SyntheticMouseEventKind,
        button: MouseButton,
        at point: CGPoint,
        clickState: Int64,
        userData: Int64,
        targetPID: pid_t?,
        flags: CGEventFlags
    )
    func postScrollEvent(
        at point: CGPoint,
        deltaX: Int32,
        deltaY: Int32,
        userData: Int64
    )
    func postKeyEvent(
        keyCode: CGKeyCode,
        isDown: Bool,
        flags: CGEventFlags,
        unicodeText: String?,
        userData: Int64,
        targetPID: pid_t?
    )
}

/// Production `EventPostingBackend` posting CoreGraphics `CGEvent`s stamped with
/// `.eventSourceUserData = kSkyPilotSyntheticEventTag` (`0x534B5944`) using a dedicated
/// `.privateState` `CGEventSource` so ambient or prior modifier flags never leak into mouse/scroll events.
public final class CGEventPostingBackend: EventPostingBackend, Sendable {
    private struct EventSourceState: @unchecked Sendable {
        let source: CGEventSource? = {
            let src = CGEventSource(stateID: .privateState)
            src?.localEventsSuppressionInterval = 0.0
            return src
        }()
    }

    fileprivate static let maxUTF16ChunkSize = 20

    private let sourceLock = OSAllocatedUnfairLock(initialState: EventSourceState())
    private let cursorLocationProvider: @Sendable () -> CGPoint?
    private let warpHandler: @Sendable (CGPoint, Bool) -> Void
    private let eventSink: @Sendable (CGEvent) -> Void
    private let targetedEventSink: @Sendable (CGEvent, pid_t) -> Void

    public init(
        cursorLocationProvider: @escaping @Sendable () -> CGPoint? = {
            CGEvent(source: nil)?.location
        },
        warpHandler: @escaping @Sendable (CGPoint, Bool) -> Void = { point, reassociate in
            CGWarpMouseCursorPosition(point)
            if reassociate {
                CGAssociateMouseAndMouseCursorPosition(1)
            }
        },
        eventSink: @escaping @Sendable (CGEvent) -> Void = { event in
            event.post(tap: .cghidEventTap)
        },
        targetedEventSink: @escaping @Sendable (CGEvent, pid_t) -> Void = { event, pid in
            event.postToPid(pid)
        }
    ) {
        self.cursorLocationProvider = cursorLocationProvider
        self.warpHandler = warpHandler
        self.eventSink = eventSink
        self.targetedEventSink = targetedEventSink
    }

    private func post(_ event: CGEvent, to targetPID: pid_t?) {
        if let targetPID {
            targetedEventSink(event, targetPID)
        } else {
            eventSink(event)
        }
    }

    public static func partitionUTF16Chunks(
        _ text: String,
        maxUTF16Units: Int = 20
    ) -> [[UniChar]] {
        KeyCodeMapper.partitionUTF16Chunks(text, maxUTF16Units: maxUTF16Units)
    }

    public func currentPhysicalCursorLocation() -> CGPoint? {
        cursorLocationProvider()
    }

    public func warpPhysicalCursor(to point: CGPoint, reassociate: Bool) {
        guard point.x.isFinite, point.y.isFinite else { return }
        warpHandler(point, reassociate)
    }

    public func postMouseEvent(
        kind: SyntheticMouseEventKind,
        button: MouseButton,
        at point: CGPoint,
        clickState: Int64,
        userData: Int64,
        targetPID: pid_t? = nil,
        flags: CGEventFlags = []
    ) {
        guard point.x.isFinite, point.y.isFinite else { return }
        let (eventType, cgButton) = Self.resolveMouseEventTypeAndButton(kind: kind, button: button)

        let event: CGEvent? = sourceLock.withLockUnchecked { state in
            CGEvent(
                mouseEventSource: state.source,
                mouseType: eventType,
                mouseCursorPosition: point,
                mouseButton: cgButton
            )
        }
        guard let event else {
            return
        }

        event.flags = flags
        event.setIntegerValueField(.eventSourceUserData, value: userData)
        event.setIntegerValueField(.mouseEventClickState, value: max(1, clickState))
        if button == .middle {
            event.setIntegerValueField(.mouseEventButtonNumber, value: 2)
        }
        post(event, to: targetPID)
    }

    public func postScrollEvent(
        at point: CGPoint,
        deltaX: Int32,
        deltaY: Int32,
        userData: Int64
    ) {
        guard point.x.isFinite, point.y.isFinite else { return }
        let event: CGEvent? = sourceLock.withLockUnchecked { state in
            CGEvent(
                scrollWheelEvent2Source: state.source,
                units: .pixel,
                wheelCount: 2,
                wheel1: deltaY,
                wheel2: deltaX,
                wheel3: 0
            )
        }
        guard let event else {
            return
        }

        event.flags = []
        event.location = point
        event.setIntegerValueField(.eventSourceUserData, value: userData)
        post(event, to: DesktopActionExecutor.requiredTarget?.pid)
    }

    public func postKeyEvent(
        keyCode: CGKeyCode,
        isDown: Bool,
        flags: CGEventFlags,
        unicodeText: String?,
        userData: Int64,
        targetPID: pid_t? = nil
    ) {
        if isDown, let unicodeText, !unicodeText.isEmpty {
            let chunks = KeyCodeMapper.partitionUTF16Chunks(
                unicodeText,
                maxUTF16Units: Self.maxUTF16ChunkSize
            )
            if chunks.count > 1 {
                for chunk in chunks {
                    emitSingleKeyCGEvent(
                        keyCode: keyCode,
                        isDown: true,
                        flags: flags,
                        utf16Units: chunk,
                        userData: userData, targetPID: targetPID
                    )
                    emitSingleKeyCGEvent(
                        keyCode: keyCode,
                        isDown: false,
                        flags: flags,
                        utf16Units: nil,
                        userData: userData, targetPID: targetPID
                    )
                }
                return
            } else if let onlyChunk = chunks.first {
                emitSingleKeyCGEvent(
                    keyCode: keyCode,
                    isDown: true,
                    flags: flags,
                    utf16Units: onlyChunk,
                    userData: userData, targetPID: targetPID
                )
                return
            }
        }

        let utf16Units: [UniChar]? = {
            guard isDown, let unicodeText, !unicodeText.isEmpty else {
                return nil
            }
            return Array(unicodeText.utf16)
        }()

        emitSingleKeyCGEvent(
            keyCode: keyCode,
            isDown: isDown,
            flags: flags,
            utf16Units: utf16Units,
            userData: userData, targetPID: targetPID
        )
    }

    private func emitSingleKeyCGEvent(
        keyCode: CGKeyCode,
        isDown: Bool,
        flags: CGEventFlags,
        utf16Units: [UniChar]?,
        userData: Int64,
        targetPID: pid_t?
    ) {
        let event: CGEvent? = sourceLock.withLockUnchecked { state in
            CGEvent(
                keyboardEventSource: state.source,
                virtualKey: keyCode,
                keyDown: isDown
            )
        }
        guard let event else {
            return
        }

        event.flags = flags
        if var units = utf16Units, !units.isEmpty {
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        }
        event.setIntegerValueField(.eventSourceUserData, value: userData)
        post(event, to: targetPID)
    }

    private static func resolveMouseEventTypeAndButton(
        kind: SyntheticMouseEventKind,
        button: MouseButton
    ) -> (CGEventType, CGMouseButton) {
        switch (button, kind) {
        case (.left, .move):
            return (.mouseMoved, .left)
        case (.left, .down):
            return (.leftMouseDown, .left)
        case (.left, .up):
            return (.leftMouseUp, .left)
        case (.left, .drag):
            return (.leftMouseDragged, .left)

        case (.right, .move):
            return (.mouseMoved, .right)
        case (.right, .down):
            return (.rightMouseDown, .right)
        case (.right, .up):
            return (.rightMouseUp, .right)
        case (.right, .drag):
            return (.rightMouseDragged, .right)

        case (.middle, .move):
            return (.mouseMoved, .center)
        case (.middle, .down):
            return (.otherMouseDown, .center)
        case (.middle, .up):
            return (.otherMouseUp, .center)
        case (.middle, .drag):
            return (.otherMouseDragged, .center)
        }
    }
}

/// Maps wire key names (`Meta`/`Command`, `Shift`, `Alt`/`Option`, `Control`, `Return`/`Enter`,
/// `Escape`, `Tab`, `Space`, `Backspace`/`Delete`, arrows, function keys, and US ANSI characters)
/// to macOS `CGKeyCode` and `CGEventFlags`, plus `Unicode.Scalar`-safe 20-`UniChar` chunking.
public enum KeyCodeMapper {
    public struct ResolvedKey: Sendable, Equatable {
        public let keyCode: CGKeyCode
        public let modifierFlag: CGEventFlags?
        public let implicitFlags: CGEventFlags
        public let unicodeFallback: String?

        public init(
            keyCode: CGKeyCode,
            modifierFlag: CGEventFlags? = nil,
            implicitFlags: CGEventFlags = [],
            unicodeFallback: String? = nil
        ) {
            self.keyCode = keyCode
            self.modifierFlag = modifierFlag
            self.implicitFlags = implicitFlags
            self.unicodeFallback = unicodeFallback
        }
    }

    public static let returnKeyCode: CGKeyCode = 36
    public static let tabKeyCode: CGKeyCode = 48
    public static let spaceKeyCode: CGKeyCode = 49
    public static let backspaceKeyCode: CGKeyCode = 51
    public static let escapeKeyCode: CGKeyCode = 53
    public static let commandKeyCode: CGKeyCode = 55
    public static let aKeyCode: CGKeyCode = 0

    private static let shiftedANSIPunctuation: Set<Character> = Set("!@#$%^&*()_+{}|:\"<>?~")

    private static let ansiCharacterKeyCodes: [Character: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
        "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
        "`": 50, " ": 49,
        // Shifted US ANSI punctuation -> physical key code
        "!": 18, "@": 19, "#": 20, "$": 21, "%": 23, "^": 22, "&": 26, "*": 28, "(": 25,
        ")": 29, "_": 27, "+": 24, "{": 33, "}": 30, "|": 42, ":": 41, "\"": 39, "<": 43,
        ">": 47, "?": 44, "~": 50
    ]

    /// Partitions `text` into chunks of at most `maxUTF16Units` (default `20`, matching CoreGraphics'
    /// `CGEventKeyboardSetUnicodeString` buffer limit) strictly along `Unicode.Scalar` boundaries
    /// so UTF-16 astral surrogate pairs are never split across chunks.
    public static func partitionUTF16Chunks(
        _ text: String,
        maxUTF16Units: Int = 20
    ) -> [[UniChar]] {
        guard !text.isEmpty else {
            return []
        }

        let effectiveLimit = max(2, maxUTF16Units)
        var chunks: [[UniChar]] = []
        var currentChunk: [UniChar] = []
        currentChunk.reserveCapacity(effectiveLimit)

        for scalar in text.unicodeScalars {
            let scalarUnits = Array(String(scalar).utf16)
            if !currentChunk.isEmpty && currentChunk.count + scalarUnits.count > effectiveLimit {
                chunks.append(currentChunk)
                currentChunk.removeAll(keepingCapacity: true)
            }
            currentChunk.append(contentsOf: scalarUnits)
        }

        if !currentChunk.isEmpty {
            chunks.append(currentChunk)
        }

        return chunks
    }

    public static func resolve(_ rawName: String) -> ResolvedKey? {
        let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        if rawName == " " {
            return ResolvedKey(keyCode: spaceKeyCode)
        }
        guard !trimmed.isEmpty else {
            return nil
        }

        let lower = trimmed.lowercased()
        switch lower {
        // Modifiers
        case "meta", "command", "cmd", "super", "⌘", "leftmeta", "leftcommand", "lcmd":
            return ResolvedKey(keyCode: 55, modifierFlag: .maskCommand)
        case "rightmeta", "rightcommand", "rcmd":
            return ResolvedKey(keyCode: 54, modifierFlag: .maskCommand)
        case "shift", "⇧", "leftshift", "lshift":
            return ResolvedKey(keyCode: 56, modifierFlag: .maskShift)
        case "rightshift", "rshift":
            return ResolvedKey(keyCode: 60, modifierFlag: .maskShift)
        case "alt", "option", "opt", "⌥", "leftalt", "leftoption":
            return ResolvedKey(keyCode: 58, modifierFlag: .maskAlternate)
        case "rightalt", "rightoption":
            return ResolvedKey(keyCode: 61, modifierFlag: .maskAlternate)
        case "control", "ctrl", "⌃", "leftcontrol":
            return ResolvedKey(keyCode: 59, modifierFlag: .maskControl)
        case "rightcontrol":
            return ResolvedKey(keyCode: 62, modifierFlag: .maskControl)

        // Special & Navigation keys
        case "return", "enter", "kp_enter", "numpadenter":
            return ResolvedKey(keyCode: 36)
        case "escape", "esc":
            return ResolvedKey(keyCode: 53)
        case "tab":
            return ResolvedKey(keyCode: 48)
        case "space", "spacebar":
            return ResolvedKey(keyCode: 49)
        case "backspace", "delete", "⌫":
            return ResolvedKey(keyCode: 51)
        case "forwarddelete", "del", "⌦":
            return ResolvedKey(keyCode: 117)
        case "left", "arrowleft", "leftarrow":
            return ResolvedKey(keyCode: 123)
        case "right", "arrowright", "rightarrow":
            return ResolvedKey(keyCode: 124)
        case "down", "arrowdown", "downarrow":
            return ResolvedKey(keyCode: 125)
        case "up", "arrowup", "uparrow":
            return ResolvedKey(keyCode: 126)
        case "home":
            return ResolvedKey(keyCode: 115)
        case "end":
            return ResolvedKey(keyCode: 119)
        case "pageup", "pgup":
            return ResolvedKey(keyCode: 116)
        case "pagedown", "pgdn":
            return ResolvedKey(keyCode: 121)
        case "plus":
            return ResolvedKey(keyCode: 24, implicitFlags: .maskShift)
        case "minus":
            return ResolvedKey(keyCode: 27)
        case "equal", "equals":
            return ResolvedKey(keyCode: 24)
        case "comma":
            return ResolvedKey(keyCode: 43)
        case "period", "dot":
            return ResolvedKey(keyCode: 47)
        case "slash":
            return ResolvedKey(keyCode: 44)
        case "backslash":
            return ResolvedKey(keyCode: 42)
        case "semicolon":
            return ResolvedKey(keyCode: 41)
        case "quote":
            return ResolvedKey(keyCode: 39)
        case "backquote", "grave":
            return ResolvedKey(keyCode: 50)
        case "bracketleft":
            return ResolvedKey(keyCode: 33)
        case "bracketright":
            return ResolvedKey(keyCode: 30)
        case "capslock":
            return ResolvedKey(keyCode: 57)

        // Function keys
        case "f1": return ResolvedKey(keyCode: 122)
        case "f2": return ResolvedKey(keyCode: 120)
        case "f3": return ResolvedKey(keyCode: 99)
        case "f4": return ResolvedKey(keyCode: 118)
        case "f5": return ResolvedKey(keyCode: 96)
        case "f6": return ResolvedKey(keyCode: 97)
        case "f7": return ResolvedKey(keyCode: 98)
        case "f8": return ResolvedKey(keyCode: 100)
        case "f9": return ResolvedKey(keyCode: 101)
        case "f10": return ResolvedKey(keyCode: 109)
        case "f11": return ResolvedKey(keyCode: 103)
        case "f12": return ResolvedKey(keyCode: 111)

        default:
            if trimmed.count == 1, let originalChar = trimmed.first {
                if shiftedANSIPunctuation.contains(originalChar),
                   let shiftedCode = ansiCharacterKeyCodes[originalChar]
                {
                    return ResolvedKey(keyCode: shiftedCode, implicitFlags: .maskShift)
                }
                if let lowerChar = lower.first,
                   let ansiCode = ansiCharacterKeyCodes[lowerChar]
                {
                    // Keep uppercase "A"..."Z" unshifted so ["Command", "V"] stays Cmd+v.
                    return ResolvedKey(keyCode: ansiCode)
                }
                return ResolvedKey(keyCode: 0, unicodeFallback: String(originalChar))
            }
            return nil
        }
    }

    /// Expands macOS symbolic hotkey names (matching Skydive's `DesktopControl.SymbolicHotKey`)
    /// into canonical modifier + primary key tokens when passed to `.hotkey(keys:)`.
    public static func expandSymbolicHotKeyName(_ rawName: String) -> [String]? {
        let normalized = rawName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "")
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: " ", with: "")
        switch normalized {
        case "spotlight":
            return ["Command", "Space"]
        case "spotlightwindow", "finderspotlight":
            return ["Option", "Command", "Space"]
        case "missioncontrol":
            return ["Control", "ArrowUp"]
        case "applicationwindows", "appexpose":
            return ["Control", "ArrowDown"]
        case "showdesktop":
            return ["F11"]
        case "focusmenubar":
            return ["Control", "F2"]
        case "focusdock":
            return ["Control", "F3"]
        case "focusnextwindow", "nextwindow":
            return ["Command", "Grave"]
        case "spaceleft":
            return ["Control", "ArrowLeft"]
        case "spaceright":
            return ["Control", "ArrowRight"]
        case "switchapp", "nextapp":
            return ["Command", "Tab"]
        case "characterviewer", "emoji":
            return ["Control", "Command", "Space"]
        case "lookupword":
            return ["Control", "Command", "d"]
        default:
            return nil
        }
    }

    static func hasInvalidSymbolicHotkey(_ action: DesktopAction) -> Bool {
        switch action {
        case let .hold(_, _, keys),
             let .hotkey(keys, _) where keys.count != 1:
            return keys.contains { expandSymbolicHotKeyName($0) != nil }
        default:
            return false
        }
    }

    public static func keyCodeForCharacter(_ ch: Character) -> CGKeyCode {
        if let code = ansiCharacterKeyCodes[ch] {
            return code
        }
        if let lower = String(ch).lowercased().first,
           let code = ansiCharacterKeyCodes[lower]
        {
            return code
        }
        return 0
    }
}

/// Keyboard layout & Input Method (IME) aware literal text mapper modeled after Skydive's
/// `DesktopControl/DesktopText.swift` (`TISCopyCurrentKeyboardInputSource`,
/// `TISCopyCurrentKeyboardLayoutInputSource`, and `UCKeyTranslate`).
///
/// Thread-safety & crash-prevention invariant:
/// Apple's `HIToolbox/TextInputSources.h` mandates that UI applications (`-[NSApplication run]`)
/// MUST invoke all `TIS*` APIs exclusively on the main queue (`islGetInputSourceListWithAdditions`
/// enforces `dispatch_assert_queue(_dispatch_main_q)` via `SIGTRAP`). Every `TIS*` / `LMGetKbdType`
/// query below is therefore compile-time isolated to `@MainActor`, pre-translated into an immutable
/// `Sendable` `InputSourceSnapshot`, and mirrored into an `OSAllocatedUnfairLock` cache kept fresh
/// by `DistributedNotificationCenter` input-source change notifications so background actors never
/// touch `TIS*` off the main thread and never block on `DispatchQueue.main.sync`.
public enum DesktopTextLayout {
    public static let unmappedUnicodeKeyCode: CGKeyCode = 0xFF

    public struct TranslatedKey: Sendable, Equatable {
        public let keyCode: CGKeyCode
        public let flagsRawValue: UInt64

        public var flags: CGEventFlags {
            CGEventFlags(rawValue: flagsRawValue)
        }

        public init(keyCode: CGKeyCode, flags: CGEventFlags) {
            self.keyCode = keyCode
            self.flagsRawValue = flags.rawValue
        }
    }

    public struct InputSourceSnapshot: Sendable, Equatable {
        public let inputSourceID: String
        public let layoutSourceID: String
        public let imeActive: Bool
        internal let characterMap: [Character: TranslatedKey]

        public static let unicodeFallback = InputSourceSnapshot(
            inputSourceID: "fallback.unicode",
            layoutSourceID: "fallback.unicode",
            imeActive: true,
            characterMap: [:]
        )

        public func withIMEActiveOverride(_ overrideValue: Bool) -> InputSourceSnapshot {
            guard imeActive != overrideValue else { return self }
            return InputSourceSnapshot(
                inputSourceID: inputSourceID,
                layoutSourceID: layoutSourceID,
                imeActive: overrideValue,
                characterMap: characterMap
            )
        }
    }

    private struct CacheState: Sendable {
        var latestSnapshot: InputSourceSnapshot?
        var cachedLayoutCacheKey: String?
        var cachedCharacterMap: [Character: TranslatedKey] = [:]
        var mainThreadRefreshCount: Int = 0
        var offMainThreadTISGuardTriggers: Int = 0
    }

    private static let nonCharacterKeyCodes: Set<UInt16> = [
        36, 48, 51, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
        76, 96, 97, 98, 99, 100, 101, 103, 105, 107, 109, 111,
        113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126
    ]

    private static let cacheLock = OSAllocatedUnfairLock(initialState: CacheState())
    @MainActor private static var didInstallNotifications = false
    @MainActor private static var notificationTokens: [NSObjectProtocol] = []

    /// Starts main-queue `DistributedNotificationCenter` observers for macOS keyboard input-source
    /// changes and immediately primes the lock-protected `InputSourceSnapshot` cache.
    @MainActor
    public static func startObservingOnMain() {
        installNotificationsIfNeededOnMain()
        _ = captureSnapshotOnMain()
    }

    /// Queries Carbon `TIS*` strictly on `@MainActor`, updates the thread-safe snapshot cache,
    /// and returns an immutable `InputSourceSnapshot` safe for background actor consumption.
    @MainActor
    public static func captureSnapshotOnMain() -> InputSourceSnapshot {
        installNotificationsIfNeededOnMain()
        guard Thread.isMainThread else {
            cacheLock.withLock { $0.offMainThreadTISGuardTriggers += 1 }
            return cacheLock.withLock { $0.latestSnapshot } ?? .unicodeFallback
        }

        let snapshot = readLiveSnapshotOnMain()
        cacheLock.withLock { state in
            state.latestSnapshot = snapshot
            state.mainThreadRefreshCount += 1
        }
        return snapshot
    }

    /// Returns the latest `InputSourceSnapshot` from any thread without ever calling `TIS*` off
    /// the main queue and without risking `DispatchQueue.main.sync` deadlocks.
    public static func currentSnapshot() -> InputSourceSnapshot {
        if Thread.isMainThread {
            return MainActor.assumeIsolated {
                captureSnapshotOnMain()
            }
        }
        if let cached = cacheLock.withLock({ $0.latestSnapshot }) {
            return cached
        }
        Task { @MainActor in
            _ = DesktopTextLayout.captureSnapshotOnMain()
        }
        return .unicodeFallback
    }

    public static func mainThreadRefreshCountForTesting() -> Int {
        cacheLock.withLock { $0.mainThreadRefreshCount }
    }

    public static func offMainThreadTISGuardTriggersForTesting() -> Int {
        cacheLock.withLock { $0.offMainThreadTISGuardTriggers }
    }

    public static func isNonKeyboardLayoutInputMethodActive() -> Bool {
        currentSnapshot().imeActive
    }

    public static func translateCharacterInCurrentLayout(
        _ character: Character
    ) -> (keyCode: CGKeyCode, flags: CGEventFlags)? {
        guard let translated = currentSnapshot().characterMap[character] else {
            return nil
        }
        return (translated.keyCode, translated.flags)
    }

    public static func resolveTypingEvent(
        for character: Character,
        snapshot: InputSourceSnapshot
    ) -> (keyCode: CGKeyCode, flags: CGEventFlags, unicodeText: String) {
        let literal = String(character)
        if snapshot.imeActive {
            return (unmappedUnicodeKeyCode, .maskNonCoalesced, literal)
        }
        if let translated = snapshot.characterMap[character] {
            return (translated.keyCode, translated.flags, literal)
        }
        return (unmappedUnicodeKeyCode, .maskNonCoalesced, literal)
    }

    public static func resolveTypingEvent(
        for character: Character,
        imeActive: Bool
    ) -> (keyCode: CGKeyCode, flags: CGEventFlags, unicodeText: String) {
        let snapshot = currentSnapshot().withIMEActiveOverride(imeActive)
        return resolveTypingEvent(for: character, snapshot: snapshot)
    }

    @MainActor
    private static func installNotificationsIfNeededOnMain() {
        guard !didInstallNotifications else { return }
        didInstallNotifications = true

        let center = DistributedNotificationCenter.default()
        let notificationNames: [Notification.Name] = [
            Notification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String),
            Notification.Name(kTISNotifyEnabledKeyboardInputSourcesChanged as String)
        ]
        for name in notificationNames {
            let token = center.addObserver(
                forName: name,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    _ = DesktopTextLayout.captureSnapshotOnMain()
                }
            }
            notificationTokens.append(token)
        }
    }

    @MainActor
    private static func readLiveSnapshotOnMain() -> InputSourceSnapshot {
        dispatchPrecondition(condition: .onQueue(.main))

        var inputSourceID = "unknown"
        var imeActive = false

        if let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() {
            withExtendedLifetime(current) {
                if let rawIDPtr = TISGetInputSourceProperty(current, kTISPropertyInputSourceID) {
                    inputSourceID = Unmanaged<CFString>.fromOpaque(rawIDPtr).takeUnretainedValue() as String
                    let lowered = inputSourceID.lowercased()
                    if lowered.contains("inputmethod") || lowered.contains("scim") || lowered.contains("tcim") {
                        imeActive = true
                    }
                }
                if let rawTypePtr = TISGetInputSourceProperty(current, kTISPropertyInputSourceType) {
                    let sourceType = Unmanaged<CFString>.fromOpaque(rawTypePtr).takeUnretainedValue() as String
                    if sourceType != (kTISTypeKeyboardLayout as String) {
                        imeActive = true
                    }
                }
            }
        }

        var layoutSourceID = "unknown.layout"
        var characterMap: [Character: TranslatedKey] = [:]

        if let layoutSource = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() {
            withExtendedLifetime(layoutSource) {
                if let rawLayoutIDPtr = TISGetInputSourceProperty(layoutSource, kTISPropertyInputSourceID) {
                    layoutSourceID = Unmanaged<CFString>.fromOpaque(rawLayoutIDPtr).takeUnretainedValue() as String
                }

                let kbdType = UInt32(LMGetKbdType())
                let layoutCacheKey = "\(layoutSourceID)#\(kbdType)"

                if let existingMap = cacheLock.withLock({ state -> [Character: TranslatedKey]? in
                    state.cachedLayoutCacheKey == layoutCacheKey ? state.cachedCharacterMap : nil
                }) {
                    characterMap = existingMap
                    return
                }

                guard let rawLayoutDataPtr = TISGetInputSourceProperty(
                    layoutSource,
                    kTISPropertyUnicodeKeyLayoutData
                ) else {
                    return
                }

                let layoutData = Unmanaged<CFData>.fromOpaque(rawLayoutDataPtr).takeUnretainedValue()
                guard let bytePtr = CFDataGetBytePtr(layoutData), CFDataGetLength(layoutData) > 0 else {
                    return
                }

                let keyboardLayout = UnsafeRawPointer(bytePtr).assumingMemoryBound(to: UCKeyboardLayout.self)
                let shiftModifierState = UInt32(shiftKey >> 8) & 0xFF
                let candidateModifiers: [(state: UInt32, flags: CGEventFlags)] = [
                    (0, []),
                    (shiftModifierState, .maskShift)
                ]

                var builtMap: [Character: TranslatedKey] = [:]
                builtMap.reserveCapacity(128)

                for candidate in candidateModifiers {
                    for rawCode in UInt16(0)..<UInt16(127) where !nonCharacterKeyCodes.contains(rawCode) {
                        var deadKeyState: UInt32 = 0
                        var actualLength: Int = 0
                        var chars = [UniChar](repeating: 0, count: 4)
                        let status = UCKeyTranslate(
                            keyboardLayout,
                            rawCode,
                            UInt16(kUCKeyActionDown),
                            candidate.state,
                            kbdType,
                            UInt32(kUCKeyTranslateNoDeadKeysBit),
                            &deadKeyState,
                            chars.count,
                            &actualLength,
                            &chars
                        )
                        if status == noErr,
                           deadKeyState == 0,
                           actualLength == 1,
                           let scalar = UnicodeScalar(chars[0])
                        {
                            let ch = Character(scalar)
                            if builtMap[ch] == nil {
                                builtMap[ch] = TranslatedKey(
                                    keyCode: CGKeyCode(rawCode),
                                    flags: candidate.flags
                                )
                            }
                        }
                    }
                }

                let finalMap = builtMap
                characterMap = finalMap
                cacheLock.withLock { state in
                    state.cachedLayoutCacheKey = layoutCacheKey
                    state.cachedCharacterMap = finalMap
                }
            }
        }

        return InputSourceSnapshot(
            inputSourceID: inputSourceID,
            layoutSourceID: layoutSourceID,
            imeActive: imeActive,
            characterMap: characterMap
        )
    }
}

/// Point-bound controls and fields stay local to the executor, including across AX readback.
public struct BackgroundAX: Sendable {
    struct Control {
        let role: String
        let actions: [String]
        let buttonAction: String?
        let perform: (String) -> AXError

        var clickAction: String? {
            guard [kAXButtonRole, kAXMenuItemRole, kAXCheckBoxRole, kAXRadioButtonRole].contains(role) else { return nil }
            if actions.contains(kAXPressAction) { return kAXPressAction }
            guard role == kAXButtonRole, let buttonAction, actions.contains(buttonAction) else { return nil }
            return buttonAction
        }
    }

    struct Field {
        let read: () -> String?
        let selection: NSRange?
        let writable: (String) -> Bool
        let write: (String, String) -> Void
        let setSelection: (NSRange) -> Bool
        let isCurrent: () -> Bool
        let confirm: (() -> AXError)?
        var elementID: Int? = nil
    }

    var control: @Sendable (pid_t, CGPoint) throws -> Control? = { _, _ in nil }
    var field: @Sendable (pid_t, CGPoint) throws -> Field? = { _, _ in nil }
    var insertBreaks: (@MainActor @Sendable (AXUIElement, String) throws -> Bool)?

    private static func actions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        AXUIElementCopyActionNames(element, &names)
        return names as? [String] ?? []
    }

    private static func validate(_ element: AXUIElement, pid: pid_t) throws {
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        AXUIElementSetMessagingTimeout(element, 0.2)
        var enabled: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabled)
        if (enabled as? Bool) == false { throw DesktopActionExecutorError.targetWindowUnavailable }
    }

    package static let system = BackgroundAX(control: { pid, point in
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.2)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
              let hit else { return nil }
        try validate(hit, pid: pid)
        let role = SafetyGuard.copyAXStringAttribute(kAXRoleAttribute as CFString, from: hit)
        let element: AXUIElement
        if role == kAXStaticTextRole, let parent = SafetyGuard.copyAXElementAttribute(kAXParentAttribute as CFString, from: hit) {
            try validate(parent, pid: pid)
            element = parent
        } else {
            element = hit
        }
        guard let role = SafetyGuard.copyAXStringAttribute(kAXRoleAttribute as CFString, from: element) else { return nil }
        let names = actions(element)
        var buttonAction: String?
        if role == kAXButtonRole, !names.contains(kAXPressAction),
           let window = SafetyGuard.copyAXElementAttribute(kAXWindowAttribute as CFString, from: element) {
            if let cancel = SafetyGuard.copyAXElementAttribute(kAXCancelButtonAttribute as CFString, from: window),
               CFEqual(element, cancel) {
                buttonAction = kAXCancelAction
            } else if let submit = SafetyGuard.copyAXElementAttribute(kAXDefaultButtonAttribute as CFString, from: window),
                      CFEqual(element, submit) {
                buttonAction = kAXConfirmAction
            }
        }
        return Control(role: role, actions: names, buttonAction: buttonAction) {
            AXUIElementPerformAction(element, $0 as CFString)
        }
    }, field: { pid, point in
        guard let element = WindowTargetResolver.editableField(pid: pid, point: point) else { return nil }
        try validate(element, pid: pid)
        let rangeAttribute = kAXSelectedTextRangeAttribute as CFString
        var selected: CFTypeRef?
        var range = CFRange()
        var selection: NSRange?
        if AXUIElementCopyAttributeValue(element, rangeAttribute, &selected) == .success, let selected,
           CFGetTypeID(selected) == AXValueGetTypeID(),
           AXValueGetValue(unsafeDowncast(selected, to: AXValue.self), .cfRange, &range) {
            selection = NSRange(location: range.location, length: range.length)
        }
        return Field(read: {
            var value: CFTypeRef?
            AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value)
            return value as? String
        }, selection: selection, writable: { attribute in
            var writable = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(element, attribute as CFString, &writable) == .success && writable.boolValue
        }, write: { attribute, value in
            AXUIElementSetAttributeValue(element, attribute as CFString, value as CFString)
        }, setSelection: { selection in
            var range = CFRange(location: selection.location, length: selection.length)
            guard let value = AXValueCreate(.cfRange, &range) else { return false }
            return AXUIElementSetAttributeValue(element, rangeAttribute, value) == .success
        }, isCurrent: {
            guard let current = WindowTargetResolver.editableField(pid: pid, point: point) else { return false }
            return CFEqual(current, element)
        }, confirm: actions(element).contains(kAXConfirmAction) ? {
            AXUIElementPerformAction(element, kAXConfirmAction as CFString)
        } : nil, elementID: Int(CFHash(element)))
    }, insertBreaks: { field, text in
        let selected = kAXSelectedTextAttribute as CFString
        var writable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(field, selected, &writable) == .success, writable.boolValue else { return false }
        guard AXUIElementSetAttributeValue(field, selected, text as CFString) == .success else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        return true
    })
}

/// The same PID and focused control must own every burst, including the final suffix.
@MainActor
public final class LiveTypingTarget {
    let pid: pid_t
    let point: CGPoint?
    let background: Bool
    let generation: UInt64
    fileprivate let field: AXUIElement
    private var didFocus = false

    init(
        pid: pid_t,
        point: CGPoint?,
        background: Bool,
        generation: UInt64,
        field: AXUIElement
    ) {
        self.pid = pid
        self.point = point
        self.background = background
        self.generation = generation
        self.field = field
    }

    init(point: CGPoint?, resolver: WindowTargetResolver, generation: UInt64) throws {
        let backgroundPID = try point.flatMap { try resolver.backgroundPID($0) }
        guard let pid = backgroundPID ?? resolver.foregroundPID() else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        let original = if let point { resolver.fieldAtPoint(pid, point) } else { resolver.focusedField(pid) }
        guard let original else { throw DesktopActionExecutorError.targetWindowUnavailable }
        self.pid = pid
        self.point = point
        self.background = backgroundPID != nil
        self.generation = generation
        self.field = original
    }

    package func setBackgroundRouting(_ active: Bool, on monitor: PhysicalInputMonitor) {
        if background { monitor.setAIBackgroundTargetPID(active ? pid : nil) }
    }

    func validateField(_ resolver: WindowTargetResolver) async throws {
        let initialFocus = !didFocus && !background
        if !background && resolver.foregroundPID() != pid {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        if let point {
            guard try resolver.backgroundPID(point) == (background ? pid : nil) else {
                throw DesktopActionExecutorError.targetWindowUnavailable
            }
            if !didFocus {
                guard let hit = resolver.fieldAtPoint(pid, point), CFEqual(field, hit) else {
                    throw DesktopActionExecutorError.targetWindowUnavailable
                }
                try Task.checkCancellation()
                try resolver.focusForTyping(pid, point, false)
                didFocus = true
            }
        }
        guard let current = resolver.focusedField(pid) else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        if CFEqual(field, current) { return }

        // Catalyst may accept AXFocused but leave the content group focused until AXPress completes.
        guard initialFocus, let point, resolver.pressCatalystField(field, current) else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        let deadline = ContinuousClock.now + .milliseconds(400)
        while ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(15))
            guard resolver.foregroundPID() == pid, let next = resolver.focusedField(pid) else { break }
            if CFEqual(current, next) { continue }
            guard CFEqual(field, next), try resolver.backgroundPID(point) == nil,
                  let hit = resolver.fieldAtPoint(pid, point), CFEqual(field, hit) else { break }
            return
        }
        throw DesktopActionExecutorError.targetWindowUnavailable
    }
}

/// Executes normalized `DesktopAction` commands using dual-cursor kinematics (driving the visual
/// AI cursor overlay without moving the user's parked physical pointer, atomic warp/restore around
/// synthetic clicks/drags, `0x534B5944` event tagging, and `< 2ms` nonisolated emergency release).
public actor DesktopActionExecutor {
    @TaskLocal package static var requiredTarget: (pid: pid_t, windowID: CGWindowID?)?
    package typealias KeyboardFocus = (pid: pid_t, fieldID: Int?, matchesWindow: (@MainActor @Sendable () -> Bool)?)
    @TaskLocal package static var keyboardFocus: KeyboardFocus?
    @TaskLocal package static var requiredDocument: (pid: pid_t, fieldID: Int)?
    @TaskLocal package static var verifiedFieldID: OSAllocatedUnfairLock<Int?>?

    private struct HeldMouseInput: Sendable, Equatable {
        var button: MouseButton
        var location: CGPoint
        let targetPID: pid_t?
        let flags: CGEventFlags
        let explicit: Bool
    }

    private struct HeldKey: Sendable {
        let keyCode: CGKeyCode
        let targetPID: pid_t?
        let explicit: Bool
        let modifier: CGEventFlags
    }

    private struct SyncHeldState: Sendable {
        var interruptionGeneration: UInt64 = 0
        var heldMouseInputs: [HeldMouseInput] = []
        var heldKeys: [HeldKey] = []

        var modifiers: CGEventFlags {
            heldKeys.reduce(into: CGEventFlags()) { $0.formUnion($1.modifier) }
        }

        var backgroundPID: pid_t? {
            heldKeys.first(where: \.explicit)?.targetPID ?? heldMouseInputs.first(where: \.explicit)?.targetPID
        }
    }

    nonisolated private let backend: any EventPostingBackend
    nonisolated private let periodSubstitutionGuard: PeriodSubstitutionGuard
    nonisolated private let inputMonitor: PhysicalInputMonitor?
    nonisolated private let windowTargetResolver: WindowTargetResolver
    private let clickPreflight: @MainActor @Sendable (CGPoint) throws -> Void
    private let clickStack: (@Sendable (CGPoint) -> WindowTargetResolver.ClickStack)?
    private let backgroundAX: BackgroundAX?
    nonisolated private let preserveUserCursor: Bool
    nonisolated private let animationFPS: Double
    nonisolated private let speedMultiplier: Double
    nonisolated private let sleepBetweenFrames: Bool
    nonisolated private let isInputMethodActiveProvider: (@Sendable () -> Bool)?
    nonisolated private let syncHeldState = OSAllocatedUnfairLock(initialState: SyncHeldState())

    private var currentAICursorPosition: CGPoint?
    public private(set) var currentCursorAngleDegrees: Double = 0.0

    public init(
        backend: any EventPostingBackend = CGEventPostingBackend(),
        periodSubstitutionGuard: PeriodSubstitutionGuard = PeriodSubstitutionGuard(),
        inputMonitor: PhysicalInputMonitor? = nil,
        windowTargetResolver: WindowTargetResolver = WindowTargetResolver(),
        preserveUserCursor: Bool = true,
        animationFPS: Double = 120.0,
        speedMultiplier: Double = 1.0,
        sleepBetweenFrames: Bool = true,
        isInputMethodActiveProvider: (@Sendable () -> Bool)? = nil,
        clickPreflight: @escaping @MainActor @Sendable (CGPoint) throws -> Void = { _ in },
        backgroundAX: BackgroundAX? = nil
    ) {
        self.backend = backend
        self.periodSubstitutionGuard = periodSubstitutionGuard
        self.inputMonitor = inputMonitor
        self.windowTargetResolver = windowTargetResolver
        self.clickPreflight = clickPreflight
        self.clickStack = windowTargetResolver.clickStack ?? (sleepBetweenFrames ? WindowTargetResolver.clickStack(at:) : nil)
        self.backgroundAX = backgroundAX
        self.preserveUserCursor = preserveUserCursor
        self.animationFPS = (animationFPS.isFinite && animationFPS > 0.0) ? animationFPS : 120.0
        self.speedMultiplier = (speedMultiplier.isFinite && speedMultiplier > 0.0) ? speedMultiplier : 1.0
        self.sleepBetweenFrames = sleepBetweenFrames
        self.isInputMethodActiveProvider = isInputMethodActiveProvider
    }

    nonisolated public var hasHeldMouseButtons: Bool {
        syncHeldState.withLock { $0.heldMouseInputs.contains(where: \.explicit) }
    }

    nonisolated public var hasHeldInputs: Bool {
        syncHeldState.withLock { $0.heldKeys.contains(where: \.explicit) || $0.heldMouseInputs.contains(where: \.explicit) }
    }

    nonisolated public func preflightError(for action: DesktopAction) -> DesktopActionExecutorError? {
        if KeyCodeMapper.hasInvalidSymbolicHotkey(action) { return .invalidSymbolicHotkey }
        let (hasKeys, buttons) = syncHeldState.withLock { state in
            (state.heldKeys.contains(where: \.explicit), state.heldMouseInputs.filter(\.explicit).map(\.button))
        }
        switch action {
        case let .hold(_, button, keys):
            if let button, buttons.contains(button) { return .mouseButtonAlreadyHeld }
            if hasKeys && !keys.isEmpty { return .releaseRequired(.hold) }
        case let .click(_, button, _):
            if buttons.contains(button) { return .mouseButtonAlreadyHeld }
        case .doubleClick, .drag:
            if buttons.contains(.left) { return .mouseButtonAlreadyHeld }
        case .rightClick:
            if buttons.contains(.right) { return .mouseButtonAlreadyHeld }
        case .confirm:
            if hasKeys || !buttons.isEmpty { return .releaseRequired(.confirm) }
        case .type:
            if hasKeys { return .releaseRequired(.type) }
        case let .hotkey(keys, _):
            if (hasKeys || !buttons.isEmpty), keys.contains(where: { KeyCodeMapper.expandSymbolicHotKeyName($0) != nil }) {
                return .symbolicHotkeyWhileHeld
            }
            if hasKeys { return .releaseRequired(.hotkey) }
        default:
            break
        }
        return nil
    }

    /// Synchronously cancels any in-flight trajectory/typing burst and posts matching mouse-up /
    /// key-up events (`0x534B5944`-tagged) in `< 2ms` without waiting on actor scheduling.
    nonisolated public func emergencyReleaseAllHeldInputs() {
        let (miceToRelease, keysToRelease) = syncHeldState.withLock {
            state -> ([HeldMouseInput], [HeldKey]) in
            state.interruptionGeneration &+= 1
            let mice = state.heldMouseInputs
            state.heldMouseInputs.removeAll()
            let keys = Array(state.heldKeys.reversed())
            state.heldKeys.removeAll()
            return (mice, keys)
        }

        inputMonitor?.setAIBackgroundTargetPID(nil)
        for mouse in miceToRelease {
            backend.postMouseEvent(
                kind: .up,
                button: mouse.button,
                at: mouse.location,
                clickState: 1,
                userData: kSkyPilotSyntheticEventTag,
                targetPID: mouse.targetPID,
                flags: mouse.flags
            )
        }

        for key in keysToRelease {
            backend.postKeyEvent(
                keyCode: key.keyCode,
                isDown: false,
                flags: [],
                unicodeText: nil,
                userData: kSkyPilotSyntheticEventTag,
                targetPID: key.targetPID
            )
        }
    }

    @MainActor
    public func prepareLiveTyping(at point: NormalizedPoint?, in display: DisplayGeometry) throws -> LiveTypingTarget? {
        let screenPoint = point.map { CoordinateMapper.toScreenPoint($0, in: display) }
        let generation = syncHeldState.withLock { $0.interruptionGeneration }
        if let screenPoint {
            let backgroundPID = try windowTargetResolver.backgroundPID(screenPoint)
            guard let pid = backgroundPID ?? windowTargetResolver.foregroundPID() else {
                throw DesktopActionExecutorError.targetWindowUnavailable
            }
            if let field = windowTargetResolver.fieldAtPoint(pid, screenPoint) {
                return LiveTypingTarget(
                    pid: pid,
                    point: screenPoint,
                    background: backgroundPID != nil,
                    generation: generation,
                    field: field
                )
            }
            if backgroundPID == nil {
                return nil
            }
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        return try LiveTypingTarget(
            point: nil,
            resolver: windowTargetResolver,
            generation: generation
        )
    }

    public func executeLiveTyping(
        _ text: String, point: NormalizedPoint?, target: LiveTypingTarget?, in display: DisplayGeometry,
        didType: @escaping @Sendable (Character) -> Void,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        if let target {
            try requireTarget(at: target.point, resolvedPID: target.pid)
            try ensureActive(generation: target.generation)
            if let error = preflightError(for: .type(text: text)) { throw error }
            if point != nil, let position = target.point {
                currentAICursorPosition = position
                await cursorUpdater(position, currentCursorAngleDegrees, false)
            }
            try await performTyping(
                text: text, pressEnter: false, clearFirst: false,
                targetPID: target.pid, generation: target.generation, liveTarget: target, didType: didType
            )
            return
        }

        let executionGeneration = syncHeldState.withLock { $0.interruptionGeneration }
        try ensureActive(generation: executionGeneration)
        if let error = preflightError(for: .type(text: text, point: point)) { throw error }
        if let point {
            let screenTarget = CoordinateMapper.toScreenPoint(point, in: display)
            try await performClickSequence(
                at: screenTarget,
                button: .left,
                clickCount: 1,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )
            if sleepBetweenFrames {
                try await performCancellableWait(milliseconds: 24, generation: executionGeneration)
            }
            try requireTarget(at: screenTarget)
        }
        try await performTyping(
            text: text, pressEnter: false, clearFirst: false,
            targetPID: nil, generation: executionGeneration, liveTarget: nil, didType: didType
        )
    }

    public func execute(
        _ action: DesktopAction,
        in display: DisplayGeometry,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        let executionGeneration = syncHeldState.withLock { $0.interruptionGeneration }
        if let error = preflightError(for: action) { throw error }

        switch action {
        case let .move(point, preset):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            try await animateAICursor(
                to: target,
                preset: preset ?? .balanced,
                dragHeldButtons: true,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .click(point, button, clickCount):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            let resolvedCount = min(3, max(1, clickCount ?? 1))
            try await performClickSequence(
                at: target,
                button: button,
                clickCount: resolvedCount,
                tryBackgroundAX: true,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .doubleClick(point):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            try await performClickSequence(
                at: target,
                button: .left,
                clickCount: 2,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .rightClick(point):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            try await performClickSequence(
                at: target,
                button: .right,
                clickCount: 1,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .drag(from, to, waypoints):
            let fromScreen = CoordinateMapper.toScreenPoint(from, in: display)
            let toScreen = CoordinateMapper.toScreenPoint(to, in: display)
            let mappedWaypoints = (waypoints ?? []).map {
                CoordinateMapper.toScreenPoint($0, in: display)
            }
            try await performDrag(
                from: fromScreen,
                to: toScreen,
                waypoints: mappedWaypoints,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .scroll(point, deltaX, deltaY):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            try await performScroll(
                at: target,
                deltaX: deltaX,
                deltaY: deltaY,
                generation: executionGeneration,
                cursorUpdater: cursorUpdater
            )

        case let .hold(point, button, keys):
            let target = CoordinateMapper.toScreenPoint(point, in: display)
            let (modifiers, primaryKeys) = try Self.resolveHotkeyKeys(keys)
            let targetPID = try await windowTargetResolver.backgroundPID(target)
            try requireTarget(at: target, resolvedPID: targetPID)
            try ensureActive(generation: executionGeneration)
            if let targetPID { inputMonitor?.setAIBackgroundTargetPID(targetPID) }
            do {
                try await animateAICursor(
                    to: target, preset: .balanced, generation: executionGeneration, cursorUpdater: cursorUpdater
                )
                try requireTarget(at: target)
                if let error = preflightError(for: action) { throw error }
                var flags = syncHeldState.withLock { $0.modifiers }
                for key in modifiers + primaryKeys {
                    flags.formUnion(key.modifierFlag ?? [])
                    try pressKey(
                        keyCode: key.keyCode, flags: flags.union(key.implicitFlags), unicodeText: key.unicodeFallback,
                        generation: executionGeneration, targetPID: targetPID, explicit: true, modifier: key.modifierFlag ?? []
                    )
                }
                if let button {
                    try pressMouseButton(
                        button, at: target, clickState: 1, generation: executionGeneration,
                        targetPID: targetPID, explicit: true
                    )
                    await cursorUpdater(target, currentCursorAngleDegrees, true)
                }
                try ensureActive(generation: executionGeneration)
            } catch {
                emergencyReleaseAllHeldInputs()
                throw error
            }

        case .release:
            emergencyReleaseAllHeldInputs()
            if let point = currentAICursorPosition {
                await cursorUpdater(point, currentCursorAngleDegrees, false)
            }

        case let .angle(degrees):
            guard (-360...360).contains(degrees) else { throw DesktopActionExecutorError.invalidAngle }
            currentCursorAngleDegrees = degrees
            if let point = currentAICursorPosition ?? backend.currentPhysicalCursorLocation() {
                await cursorUpdater(point, degrees, hasHeldMouseButtons)
            }

        case let .type(text, point, pressEnter, clearFirst):
            var targetPID: pid_t?
            defer {
                if targetPID != nil {
                    inputMonitor?.setAIBackgroundTargetPID(syncHeldState.withLock { $0.backgroundPID })
                }
            }
            if let point {
                let target = CoordinateMapper.toScreenPoint(point, in: display)
                targetPID = try await windowTargetResolver.backgroundPID(target)
                try await requireForeground()
                try requireTarget(at: target, resolvedPID: targetPID)
                try ensureActive(generation: executionGeneration)
                if let targetPID {
                    inputMonitor?.setAIBackgroundTargetPID(targetPID)
                    let field = try backgroundAX?.field(targetPID, target)
                    let original = field?.read()
                    if let field, let original, !text.isEmpty || clearFirst,
                       try await typeWithAX(text, clearFirst: clearFirst, pressEnter: pressEnter,
                                            field: field, original: original, pid: targetPID,
                                            at: target, generation: executionGeneration) {
                        return
                    }
                    currentAICursorPosition = target
                    await cursorUpdater(target, currentCursorAngleDegrees, false)
                    if let field {
                        guard try await windowTargetResolver.backgroundPID(target) == targetPID,
                              field.isCurrent(), field.read() == original else {
                            throw DesktopActionExecutorError.targetWindowUnavailable
                        }
                    }
                    try ensureActive(generation: executionGeneration)
                    try requireTarget(at: target)
                    try windowTargetResolver.focusForTyping(targetPID, target, clearFirst)
                    if !clearFirst, original == "\n", let field {
                        try ensureActive(generation: executionGeneration)
                        guard field.setSelection(NSRange(location: 0, length: 1)) else {
                            throw DesktopActionExecutorError.backgroundClearUnavailable
                        }
                    }
                } else {
                    try await performClickSequence(
                        at: target,
                        button: .left,
                        clickCount: 1,
                        generation: executionGeneration,
                        cursorUpdater: cursorUpdater
                    )
                    if sleepBetweenFrames {
                        try await performCancellableWait(milliseconds: 24, generation: executionGeneration)
                    }
                }
                try requireTarget(at: target)
            }
            try await performTyping(
                text: text,
                pressEnter: pressEnter,
                clearFirst: clearFirst,
                targetPID: targetPID,
                generation: executionGeneration
            )

        case let .hotkey(keys, requiredBrowserBundleId):
            var targetPID: pid_t?
            if let requiredBrowserBundleId {
                guard let app = await windowTargetResolver.frontmostApplication(),
                      SafetyGuard.matchesBrowser(requiredBrowserBundleId, frontmost: app.bundleID)
                else { throw DesktopActionExecutorError.cancelledByInterruption }
                targetPID = app.pid
            }
            try await requireForeground()
            try performHotkey(keys: keys, generation: executionGeneration, targetPID: targetPID)

        case let .wait(milliseconds):
            try await performCancellableWait(
                milliseconds: milliseconds,
                generation: executionGeneration
            )

        case .authorizeOpen, .inspect, .confirm, .ink, .shape, .platter, .label, .clearAnnotations, .canvas, .canvasList:
            // Visual co-pilot overlay & AX inspection actions are handled by Overlay / Capture modules.
            break
        }
    }

    // MARK: - Pointer Execution Helpers

    private func requireTarget(at point: CGPoint?, resolvedPID: pid_t? = nil) throws {
        guard let target = Self.requiredTarget else { return }
        if let resolvedPID, resolvedPID != target.pid { throw DesktopActionExecutorError.targetOccluded }
        if let point, clickStack?(point).matches(pid: target.pid, windowID: target.windowID) != true {
            throw DesktopActionExecutorError.targetOccluded
        }
    }

    private func requireForeground() async throws {
        guard let pid = Self.requiredTarget?.pid ?? Self.requiredDocument?.pid ?? Self.keyboardFocus?.pid else { return }
        let current = await MainActor.run {
            guard windowTargetResolver.foregroundPID() == pid else { return false }
            guard let field = Self.requiredDocument?.fieldID ?? Self.keyboardFocus?.fieldID else {
                return Self.keyboardFocus?.matchesWindow?() ?? true
            }
            return windowTargetResolver.focusedField(pid).map { Int(bitPattern: CFHash($0)) } == field
        }
        guard current else { throw DesktopActionExecutorError.targetOccluded }
    }

    private func restoreParkedPhysicalCursor(_ parked: CGPoint) {
        inputMonitor?.expectCursorWarp(to: parked)
        backend.warpPhysicalCursor(to: parked, reassociate: true)
    }

    private func animateAICursor(
        to target: CGPoint,
        waypoints: [CGPoint] = [],
        preset: MovementPreset,
        dragHeldButtons: Bool = false,
        generation: UInt64,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        try ensureActive(generation: generation)
        let start = currentAICursorPosition ?? backend.currentPhysicalCursorLocation() ?? target
        let samplingFPS = max(24.0, animationFPS / speedMultiplier)
        let trajectory = PointerKinematics.interpolateTrajectory(
            from: start,
            to: target,
            waypoints: waypoints,
            preset: preset,
            fps: samplingFPS
        )

        let held = dragHeldButtons ? syncHeldState.withLock { $0.heldMouseInputs.filter(\.explicit) } : []
        for (index, point) in trajectory.enumerated() {
            try ensureActive(generation: generation)
            let isFinalPoint = (index == trajectory.count - 1)
            for mouse in held {
                try requireTarget(at: point, resolvedPID: mouse.targetPID)
                updateHeldMouseLocation(button: mouse.button, to: point, generation: generation)
                try ensureActive(generation: generation)
                backend.postMouseEvent(
                    kind: .drag, button: mouse.button, at: point, clickState: 1,
                    userData: kSkyPilotSyntheticEventTag, targetPID: mouse.targetPID, flags: mouse.flags
                )
            }
            currentAICursorPosition = point
            await cursorUpdater(point, currentCursorAngleDegrees, !held.isEmpty)

            if !isFinalPoint && sleepBetweenFrames {
                try await sleepOneFrame(generation: generation)
            }
        }
        try await requireForeground()
    }

    private func performClickSequence(
        at target: CGPoint,
        button: MouseButton,
        clickCount: Int,
        tryBackgroundAX: Bool = false,
        generation: UInt64,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        try requireTarget(at: target)
        try await clickPreflight(target)
        let initial = clickStack?(target)
        if let required = Self.requiredTarget, initial?.matches(pid: required.pid, windowID: required.windowID) != true {
            throw DesktopActionExecutorError.targetOccluded
        }
        let backgroundPID: pid_t?
        if tryBackgroundAX, button == .left, clickCount == 1, !hasHeldInputs, backgroundAX != nil {
            backgroundPID = try? await windowTargetResolver.backgroundClickPID(target, initial)
        } else {
            backgroundPID = nil
        }
        try requireTarget(at: target, resolvedPID: backgroundPID)
        // An already resolved background target can be covered even by another normal window.
        var targetPID = initial?.targetPID
        if let initial, let backgroundPID, initial.topPID != backgroundPID { targetPID = backgroundPID }
        if let backgroundAX, let pid = backgroundPID, targetPID == nil || targetPID == pid,
           let control = try backgroundAX.control(pid, target), let action = control.clickAction {
            try await requireForeground()
            try ensureActive(generation: generation)
            try requireTarget(at: target, resolvedPID: pid)
            switch control.perform(action) {
            case .success: return
            case .actionUnsupported: break
            default: throw DesktopActionExecutorError.targetWindowUnavailable
            }
        }
        if let targetPID, initial?.topPID != targetPID {
            try ensureActive(generation: generation)
            await windowTargetResolver.activateAndRaise(targetPID)
            throw DesktopActionExecutorError.targetOccluded
        }
        try await animateAICursor(
            to: target,
            preset: .balanced,
            generation: generation,
            cursorUpdater: cursorUpdater
        )
        try ensureActive(generation: generation)
        try requireTarget(at: target)

        let parkedCursor = preserveUserCursor && Self.requiredTarget == nil ? backend.currentPhysicalCursorLocation() : nil

        if sleepBetweenFrames && Self.requiredTarget == nil {
            if let targetPID {
                if clickStack?(target).topPID != targetPID {
                    await windowTargetResolver.activateAndRaise(targetPID)
                    throw DesktopActionExecutorError.targetOccluded
                }
                try await activateBackgroundTargetApplicationIfNeeded(pid: targetPID, generation: generation)
            }
            inputMonitor?.expectCursorWarp(to: target)
            backend.warpPhysicalCursor(to: target, reassociate: true)
            backend.postMouseEvent(
                kind: .move,
                button: button,
                at: target,
                clickState: 1,
                userData: kSkyPilotSyntheticEventTag, targetPID: nil, flags: syncHeldState.withLock { $0.modifiers }
            )
            try await performCancellableWait(milliseconds: 14, generation: generation)
        }

        await cursorUpdater(target, currentCursorAngleDegrees, true)
        for clickIndex in 1...max(1, clickCount) {
            try await requireForeground()
            if Self.requiredTarget == nil, let targetPID, clickStack?(target).topPID != targetPID {
                await cursorUpdater(target, currentCursorAngleDegrees, false)
                try ensureActive(generation: generation)
                if let parkedCursor { restoreParkedPhysicalCursor(parkedCursor) }
                await windowTargetResolver.activateAndRaise(targetPID)
                throw DesktopActionExecutorError.targetOccluded
            }
            try pressMouseButton(
                button,
                at: target,
                clickState: Int64(clickIndex),
                generation: generation
            )
            if sleepBetweenFrames {
                try await performCancellableWait(milliseconds: 28, generation: generation)
            }
            releaseMouseButton(
                button,
                at: target,
                clickState: Int64(clickIndex)
            )
            if sleepBetweenFrames && clickIndex < max(1, clickCount) {
                try await performCancellableWait(milliseconds: 24, generation: generation)
            }
        }
        await cursorUpdater(target, currentCursorAngleDegrees, false)

        if sleepBetweenFrames {
            try? await performCancellableWait(milliseconds: 22, generation: generation)
        }

        if preserveUserCursor, let parkedCursor, isStillActive(generation: generation) {
            restoreParkedPhysicalCursor(parkedCursor)
        }
    }

    private func performDrag(
        from startPoint: CGPoint,
        to endPoint: CGPoint,
        waypoints: [CGPoint],
        generation: UInt64,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        try await animateAICursor(
            to: startPoint,
            preset: .balanced,
            generation: generation,
            cursorUpdater: cursorUpdater
        )
        try ensureActive(generation: generation)

        let parkedCursor = preserveUserCursor && Self.requiredTarget == nil ? backend.currentPhysicalCursorLocation() : nil

        try pressMouseButton(.left, at: startPoint, clickState: 1, generation: generation)
        defer {
            // Releases `.left` only if still held (no-op if emergencyReleaseAllHeldInputs already drained it).
            releaseMouseButton(.left, at: currentAICursorPosition ?? endPoint, clickState: 1)
        }

        await cursorUpdater(startPoint, currentCursorAngleDegrees, true)

        let samplingFPS = max(24.0, animationFPS / speedMultiplier)
        let dragPoints = PointerKinematics.interpolateTrajectory(
            from: startPoint,
            to: endPoint,
            waypoints: waypoints,
            preset: .deliberate,
            fps: samplingFPS
        )

        for (index, point) in dragPoints.enumerated() {
            try ensureActive(generation: generation)

            if index > 0 || dragPoints.count == 1 {
                try requireTarget(at: point)
                updateHeldMouseLocation(button: .left, to: point, generation: generation)
                try ensureActive(generation: generation)

                backend.postMouseEvent(
                    kind: .drag,
                    button: .left,
                    at: point,
                    clickState: 1,
                    userData: kSkyPilotSyntheticEventTag, targetPID: Self.requiredTarget?.pid, flags: syncHeldState.withLock { $0.modifiers }
                )
                try ensureActive(generation: generation)

                let isLast = (index == dragPoints.count - 1)
                currentAICursorPosition = point
                await cursorUpdater(point, currentCursorAngleDegrees, true)

                if !isLast && sleepBetweenFrames {
                    try await sleepOneFrame(generation: generation)
                }
            }
        }

        try ensureActive(generation: generation)
        releaseMouseButton(.left, at: endPoint, clickState: 1)
        currentAICursorPosition = endPoint
        await cursorUpdater(endPoint, currentCursorAngleDegrees, false)

        if preserveUserCursor, let parkedCursor, isStillActive(generation: generation) {
            restoreParkedPhysicalCursor(parkedCursor)
        }
    }

    private func performScroll(
        at target: CGPoint,
        deltaX: Int,
        deltaY: Int,
        generation: UInt64,
        cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void
    ) async throws {
        try await animateAICursor(
            to: target,
            preset: .balanced,
            generation: generation,
            cursorUpdater: cursorUpdater
        )
        try ensureActive(generation: generation)

        try requireTarget(at: target)
        let parked = preserveUserCursor && Self.requiredTarget == nil ? backend.currentPhysicalCursorLocation() : nil
        if Self.requiredTarget == nil {
            inputMonitor?.expectCursorWarp(to: target)
            backend.warpPhysicalCursor(to: target, reassociate: sleepBetweenFrames || !preserveUserCursor)
        }

        if sleepBetweenFrames {
            backend.postMouseEvent(
                kind: .move,
                button: .left,
                at: target,
                clickState: 1,
                userData: kSkyPilotSyntheticEventTag, targetPID: Self.requiredTarget?.pid, flags: syncHeldState.withLock { $0.modifiers }
            )
            try await performCancellableWait(milliseconds: 14, generation: generation)

            let maxAbs = max(abs(deltaX), abs(deltaY))
            let stepCount = max(1, min(12, Int(ceil(Double(maxAbs) / 60.0))))
            var remainingX = deltaX
            var remainingY = deltaY

            for stepIdx in 0..<stepCount {
                try await requireForeground()
                try ensureActive(generation: generation)
                try requireTarget(at: target)
                let stepsLeft = stepCount - stepIdx
                let chunkX = stepsLeft == 1 ? remainingX : (remainingX / stepsLeft)
                let chunkY = stepsLeft == 1 ? remainingY : (remainingY / stepsLeft)
                remainingX -= chunkX
                remainingY -= chunkY

                backend.postScrollEvent(
                    at: target,
                    deltaX: Int32(clamping: chunkX),
                    deltaY: Int32(clamping: chunkY),
                    userData: kSkyPilotSyntheticEventTag
                )
                if stepIdx + 1 < stepCount {
                    try await performCancellableWait(milliseconds: 5, generation: generation)
                }
            }

            try? await performCancellableWait(milliseconds: 22, generation: generation)
        } else {
            backend.postScrollEvent(
                at: target,
                deltaX: Int32(clamping: deltaX),
                deltaY: Int32(clamping: deltaY),
                userData: kSkyPilotSyntheticEventTag
            )
        }

        if preserveUserCursor, let parked, isStillActive(generation: generation) {
            restoreParkedPhysicalCursor(parked)
        }
    }

    /// Ensures clicks targeting an unfocused background application's window are not swallowed
    /// solely by window activation (`NSView.acceptsFirstMouse == false`), matching Skydive's
    /// `SyntheticAppFocusEnforcer` behavior.
    private func activateBackgroundTargetApplicationIfNeeded(
        pid: pid_t,
        generation: UInt64
    ) async throws {
        let didActivate = await MainActor.run { () -> Bool in
            let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
            guard frontPID != pid,
                  let app = NSRunningApplication(processIdentifier: pid),
                  !app.isTerminated
            else {
                return false
            }
            return app.activate()
        }

        if didActivate {
            try await performCancellableWait(milliseconds: 26, generation: generation)
        }
    }

    // MARK: - Keyboard Execution Helpers

    private func typeWithAX(
        _ text: String, clearFirst: Bool, pressEnter: Bool, field: BackgroundAX.Field,
        original: String, pid: pid_t, at point: CGPoint, generation: UInt64
    ) async throws -> Bool {
        let replace = clearFirst || original == "\n"
        // Replacing a hidden, identical selection would look like a failed write and replay the text.
        if !replace, field.selection == nil, original.contains(text) { return false }
        let range = replace ? NSRange(location: 0, length: original.utf16.count)
                            : field.selection ?? NSRange(location: original.utf16.count, length: 0)
        guard let selection = Range(range, in: original) else { return false }
        let expected = original.replacingCharacters(in: selection, with: text)
        let canInsert = field.writable(kAXSelectedTextAttribute)
        let useValue = (replace || !canInsert) && field.writable(kAXValueAttribute)
        guard useValue || canInsert else { return false }
        try ensureActive(generation: generation)
        try requireTarget(at: point, resolvedPID: pid)
        if replace && !useValue && field.selection != range && !field.setSelection(range) { return false }
        try ensureActive(generation: generation)
        try requireTarget(at: point)
        if useValue {
            field.write(kAXValueAttribute, expected)
        } else {
            field.write(kAXSelectedTextAttribute, text)
        }

        // An AX write can reach a controlled field before its AXValue snapshot is refreshed.
        // Even a timed-out setter can have taken effect. Never type over an unknown outcome.
        let start = ContinuousClock.now
        var unchanged = true
        var observed: String?
        for tick in 1...8 {
            try await Task.sleep(until: start + .milliseconds(25 * tick), clock: .continuous)
            try ensureActive(generation: generation)
            observed = field.read()
            if observed == expected { break }
            if observed != original { unchanged = false }
        }
        guard observed == expected else {
            if unchanged { return false }
            throw DesktopActionExecutorError.backgroundFocusUnavailable
        }
        guard try await windowTargetResolver.backgroundPID(point) == pid, field.isCurrent() else {
            throw DesktopActionExecutorError.targetWindowUnavailable
        }
        try requireTarget(at: point)
        try ensureActive(generation: generation)
        if useValue {
            _ = field.setSelection(NSRange(location: range.location + text.utf16.count, length: 0))
        }
        if pressEnter {
            try ensureActive(generation: generation)
            if let confirm = field.confirm {
                guard confirm() == .success else { throw DesktopActionExecutorError.backgroundFocusUnavailable }
            } else {
                try windowTargetResolver.focusForTyping(pid, point, false)
                try tapSingleKey(keyCode: KeyCodeMapper.returnKeyCode, flags: [], unicodeText: nil,
                                 generation: generation, targetPID: pid)
            }
        } else if observed == text {
            Self.verifiedFieldID?.withLock { [id = field.elementID] in $0 = id }
        }
        return true
    }

    private func performTyping(
        text: String,
        pressEnter: Bool,
        clearFirst: Bool,
        targetPID: pid_t?,
        generation: UInt64,
        liveTarget: LiveTypingTarget? = nil,
        didType: (@Sendable (Character) -> Void)? = nil
    ) async throws {
        try ensureActive(generation: generation)
        try await requireForeground()
        if targetPID == nil { periodSubstitutionGuard.acquire() }
        defer {
            if targetPID == nil { periodSubstitutionGuard.release() }
        }

        if clearFirst && targetPID == nil {
            try performHotkey(keys: ["Command", "a"], generation: generation)
            if sleepBetweenFrames {
                try await performCancellableWait(milliseconds: 12, generation: generation)
            }
            try await requireForeground()
            try tapSingleKey(
                keyCode: KeyCodeMapper.backspaceKeyCode,
                flags: [],
                unicodeText: nil,
                generation: generation
            )
            if sleepBetweenFrames {
                try await performCancellableWait(milliseconds: 16, generation: generation)
            }
        }

        // Snapshot Carbon TIS input source & layout table strictly on `@MainActor` once per typing burst
        // so `HIToolbox` (`islGetInputSourceListWithAdditions`) never traps on the actor's background thread.
        let (baseSnapshot, foregroundPID) = await MainActor.run {
            (DesktopTextLayout.captureSnapshotOnMain(), targetPID == nil ? windowTargetResolver.foregroundPID() : nil)
        }
        let typingSnapshot: DesktopTextLayout.InputSourceSnapshot
        if let customProvider = isInputMethodActiveProvider {
            typingSnapshot = baseSnapshot.withIMEActiveOverride(customProvider())
        } else {
            typingSnapshot = baseSnapshot
        }

        func lineBreak(_ character: Character?) -> Bool {
            character == "\n" || character == "\r" || character == "\r\n"
        }
        var remaining = text[...]
        while let character = remaining.first {
            try ensureActive(generation: generation)
            try await requireForeground()
            let start = remaining.startIndex
            remaining.removeFirst()
            let key: (keyCode: CGKeyCode, flags: CGEventFlags, unicodeText: String?)
            if character == "\t" {
                key = (KeyCodeMapper.tabKeyCode, [], nil)
            } else if lineBreak(character) || lineBreak(remaining.first) {
                // AppKit interprets even an unmapped key starting with LF as insertNewline:.
                // Keep breaks with the preceding text. A new stream suffix can start at a break.
                var literal = lineBreak(character) ? "\u{2028}" : String(character)
                while lineBreak(remaining.first), literal.utf16.count < CGEventPostingBackend.maxUTF16ChunkSize {
                    literal += "\n"
                    remaining.removeFirst()
                }
                key = (DesktopTextLayout.unmappedUnicodeKeyCode, .maskNonCoalesced, literal)
            } else {
                key = DesktopTextLayout.resolveTypingEvent(for: character, snapshot: typingSnapshot)
            }
            // The HID tap can drop unmapped 0xFF events even when the Unicode payload is valid.
            var keyPID = targetPID
            if key.keyCode == DesktopTextLayout.unmappedUnicodeKeyCode && keyPID == nil {
                guard let foregroundPID, await windowTargetResolver.foregroundPID() == foregroundPID else {
                    throw DesktopActionExecutorError.targetWindowUnavailable
                }
                keyPID = foregroundPID
            }
            if let liveTarget {
                try await liveTarget.validateField(windowTargetResolver)
            }
            let burst = text[start..<remaining.startIndex]
            if start == text.startIndex, lineBreak(character), let insert = backgroundAX?.insertBreaks, let pid = keyPID {
                let inserted = try await MainActor.run {
                    guard let field = liveTarget?.field ?? windowTargetResolver.focusedField(pid) else { return false }
                    if let expected = Self.requiredDocument?.fieldID ?? Self.keyboardFocus?.fieldID,
                       Int(bitPattern: CFHash(field)) != expected { throw DesktopActionExecutorError.targetOccluded }
                    try ensureActive(generation: generation)
                    return try insert(field, String(repeating: "\n", count: burst.count))
                }
                if inserted {
                    if let didType { burst.forEach(didType) }
                    try ensureActive(generation: generation)
                    continue
                }
            }
            if let didType {
                try pressKey(
                    keyCode: key.keyCode, flags: key.flags, unicodeText: key.unicodeText,
                    generation: generation, targetPID: keyPID, onPosted: { burst.forEach(didType) }
                )
                do {
                    defer { releaseKey(keyCode: key.keyCode, flags: key.flags) }
                    if sleepBetweenFrames { try await Task.sleep(nanoseconds: 250_000) }
                }
                if sleepBetweenFrames { try await Task.sleep(nanoseconds: 250_000) }
            } else {
                try tapSingleKey(
                    keyCode: key.keyCode, flags: key.flags, unicodeText: key.unicodeText,
                    generation: generation, targetPID: keyPID
                )
                if sleepBetweenFrames { try await Task.sleep(nanoseconds: 300_000) }
            }
            try ensureActive(generation: generation)
        }

        if pressEnter {
            if sleepBetweenFrames && !text.isEmpty {
                try await performCancellableWait(milliseconds: 16, generation: generation)
            }
            try await requireForeground()
            try tapSingleKey(
                keyCode: KeyCodeMapper.returnKeyCode,
                flags: [],
                unicodeText: nil,
                generation: generation, targetPID: targetPID
            )
        }
    }

    package static func resolveHotkeyKeys(
        _ keys: [String]
    ) throws -> ([KeyCodeMapper.ResolvedKey], [KeyCodeMapper.ResolvedKey]) {
        // Expand symbolic hotkeys (e.g. "Spotlight", "MissionControl") and chord strings ("Cmd+Shift+P").
        var expandedNames: [String] = []
        for raw in keys {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if let symbolic = KeyCodeMapper.expandSymbolicHotKeyName(trimmed) {
                expandedNames.append(contentsOf: symbolic)
            } else if trimmed.count > 1 && trimmed.contains("+") {
                expandedNames.append(
                    contentsOf: trimmed
                        .split(separator: "+")
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                )
            } else {
                expandedNames.append(raw)
            }
        }

        var modifiers: [KeyCodeMapper.ResolvedKey] = []
        var primaryKeys: [KeyCodeMapper.ResolvedKey] = []

        for rawName in expandedNames {
            guard let resolved = KeyCodeMapper.resolve(rawName) else {
                throw DesktopActionExecutorError.unsupportedKey(rawName)
            }
            if resolved.modifierFlag != nil {
                modifiers.append(resolved)
            } else {
                primaryKeys.append(resolved)
            }
        }

        return (modifiers, primaryKeys)
    }

    private func performHotkey(keys: [String], generation: UInt64, targetPID: pid_t? = nil) throws {
        try ensureActive(generation: generation)
        let (modifiers, primaryKeys) = try Self.resolveHotkeyKeys(keys)
        var activeFlags: CGEventFlags = []
        defer {
            for modifier in modifiers.reversed() {
                if let flag = modifier.modifierFlag {
                    activeFlags.remove(flag)
                }
                releaseKey(keyCode: modifier.keyCode, flags: activeFlags)
            }
        }

        for modifier in modifiers {
            if let flag = modifier.modifierFlag {
                activeFlags.insert(flag)
            }
            try pressKey(
                keyCode: modifier.keyCode,
                flags: activeFlags,
                unicodeText: nil,
                generation: generation, targetPID: targetPID
            )
        }

        for key in primaryKeys {
            let combinedFlags = activeFlags.union(key.implicitFlags)
            try tapSingleKey(
                keyCode: key.keyCode,
                flags: combinedFlags,
                unicodeText: key.unicodeFallback,
                generation: generation, targetPID: targetPID
            )
        }
    }

    private func tapSingleKey(
        keyCode: CGKeyCode,
        flags: CGEventFlags,
        unicodeText: String?,
        generation: UInt64,
        targetPID: pid_t? = nil
    ) throws {
        try pressKey(
            keyCode: keyCode,
            flags: flags,
            unicodeText: unicodeText,
            generation: generation,
            targetPID: targetPID
        )
        releaseKey(keyCode: keyCode, flags: flags, unicodeText: nil)
    }

    // MARK: - Held Input Tracking & Interruption Synchronization

    private func pressMouseButton(
        _ button: MouseButton,
        at point: CGPoint,
        clickState: Int64,
        generation: UInt64,
        targetPID: pid_t? = nil,
        explicit: Bool = false
    ) throws {
        try ensureActive(generation: generation)
        try requireTarget(at: point, resolvedPID: targetPID)
        let targetPID = targetPID ?? Self.requiredTarget?.pid

        let flags = syncHeldState.withLock { $0.modifiers }
        backend.postMouseEvent(
            kind: .down,
            button: button,
            at: point,
            clickState: clickState,
            userData: kSkyPilotSyntheticEventTag, targetPID: targetPID, flags: flags
        )

        let needsImmediateCompensatingRelease = syncHeldState.withLock { state -> Bool in
            guard state.interruptionGeneration == generation && !Task.isCancelled else {
                return true
            }
            state.heldMouseInputs.append(HeldMouseInput(
                button: button, location: point, targetPID: targetPID, flags: flags, explicit: explicit
            ))
            return false
        }

        if needsImmediateCompensatingRelease {
            backend.postMouseEvent(
                kind: .up,
                button: button,
                at: point,
                clickState: clickState,
                userData: kSkyPilotSyntheticEventTag, targetPID: targetPID, flags: flags
            )
            throw DesktopActionExecutorError.cancelledByInterruption
        }
    }

    private func updateHeldMouseLocation(
        button: MouseButton,
        to point: CGPoint,
        generation: UInt64
    ) {
        syncHeldState.withLock { state in
            guard state.interruptionGeneration == generation else { return }
            if let idx = state.heldMouseInputs.firstIndex(where: { $0.button == button }) {
                state.heldMouseInputs[idx].location = point
            }
        }
    }

    private func releaseMouseButton(
        _ button: MouseButton,
        at point: CGPoint,
        clickState: Int64
    ) {
        let held = syncHeldState.withLock { state -> HeldMouseInput? in
            guard let idx = state.heldMouseInputs.firstIndex(where: { $0.button == button && !$0.explicit }) else {
                return nil
            }
            return state.heldMouseInputs.remove(at: idx)
        }

        if let held {
            backend.postMouseEvent(
                kind: .up,
                button: button,
                at: point,
                clickState: clickState,
                userData: kSkyPilotSyntheticEventTag,
                targetPID: held.targetPID,
                flags: held.flags
            )
        }
    }

    private func pressKey(
        keyCode: CGKeyCode,
        flags: CGEventFlags,
        unicodeText: String?,
        generation: UInt64,
        targetPID: pid_t? = nil,
        explicit: Bool = false,
        modifier: CGEventFlags = [],
        onPosted: (() -> Void)? = nil
    ) throws {
        try ensureActive(generation: generation)
        try requireTarget(at: nil, resolvedPID: targetPID)
        let targetPID = targetPID ?? Self.requiredTarget?.pid

        backend.postKeyEvent(
            keyCode: keyCode,
            isDown: true,
            flags: flags,
            unicodeText: unicodeText,
            userData: kSkyPilotSyntheticEventTag, targetPID: targetPID
        )
        onPosted?()

        let needsImmediateCompensatingRelease = syncHeldState.withLock { state -> Bool in
            guard state.interruptionGeneration == generation && !Task.isCancelled else {
                return true
            }
            state.heldKeys.append(HeldKey(
                keyCode: keyCode, targetPID: targetPID, explicit: explicit, modifier: modifier
            ))
            return false
        }

        if needsImmediateCompensatingRelease {
            backend.postKeyEvent(
                keyCode: keyCode,
                isDown: false,
                flags: [],
                unicodeText: nil,
                userData: kSkyPilotSyntheticEventTag, targetPID: targetPID
            )
            throw DesktopActionExecutorError.cancelledByInterruption
        }
    }

    private func releaseKey(
        keyCode: CGKeyCode,
        flags: CGEventFlags,
        unicodeText: String? = nil
    ) {
        let held = syncHeldState.withLock { state -> HeldKey? in
            guard let idx = state.heldKeys.lastIndex(where: { $0.keyCode == keyCode && !$0.explicit }) else {
                return nil
            }
            return state.heldKeys.remove(at: idx)
        }

        if let held {
            backend.postKeyEvent(
                keyCode: keyCode,
                isDown: false,
                flags: flags,
                unicodeText: unicodeText,
                userData: kSkyPilotSyntheticEventTag,
                targetPID: held.targetPID
            )
        }
    }

    nonisolated private func isStillActive(generation: UInt64) -> Bool {
        if Task.isCancelled {
            return false
        }
        return syncHeldState.withLock { $0.interruptionGeneration == generation }
    }

    nonisolated private func ensureActive(generation: UInt64) throws {
        guard isStillActive(generation: generation) else {
            throw DesktopActionExecutorError.cancelledByInterruption
        }
    }

    private func sleepOneFrame(generation: UInt64) async throws {
        let frameNanos = UInt64(max(1_000_000.0, (1.0 / animationFPS) * 1_000_000_000.0))
        try await Task.sleep(nanoseconds: frameNanos)
        try ensureActive(generation: generation)
    }

    private func performCancellableWait(milliseconds: Int, generation: UInt64) async throws {
        let clampedMs = max(0, milliseconds)
        guard clampedMs > 0 else {
            try ensureActive(generation: generation)
            return
        }
        // Poll in 10ms slices so nonisolated `emergencyReleaseAllHeldInputs()` aborts waits promptly.
        var remainingMs = clampedMs
        while remainingMs > 0 {
            try ensureActive(generation: generation)
            let sliceMs = min(10, remainingMs)
            try await Task.sleep(nanoseconds: UInt64(sliceMs) * 1_000_000)
            remainingMs -= sliceMs
        }
        try ensureActive(generation: generation)
    }
}
