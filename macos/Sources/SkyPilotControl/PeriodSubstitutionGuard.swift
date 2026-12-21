import CoreFoundation
import Foundation
import os

public protocol DefaultsStore: Sendable {
    func bool(forKey key: String) -> Bool?
    func setBool(_ value: Bool, forKey key: String)
    func removeValue(forKey key: String)
    func synchronize()
}

/// Production `DefaultsStore` backed by `CFPreferences` (`NSGlobalDomain` / `kCFPreferencesAnyApplication`).
public struct GlobalDomainDefaultsStore: DefaultsStore, Sendable {
    public init() {}

    public func bool(forKey key: String) -> Bool? {
        guard let raw = CFPreferencesCopyAppValue(key as CFString, kCFPreferencesAnyApplication) else {
            return nil
        }
        if CFGetTypeID(raw) == CFBooleanGetTypeID() {
            return CFBooleanGetValue((raw as! CFBoolean))
        }
        if let number = raw as? NSNumber {
            return number.boolValue
        }
        return nil
    }

    public func setBool(_ value: Bool, forKey key: String) {
        let cfBool: CFBoolean = value ? kCFBooleanTrue : kCFBooleanFalse
        CFPreferencesSetAppValue(key as CFString, cfBool, kCFPreferencesAnyApplication)
    }

    public func removeValue(forKey key: String) {
        CFPreferencesSetAppValue(key as CFString, nil, kCFPreferencesAnyApplication)
    }

    public func synchronize() {
        _ = CFPreferencesAppSynchronize(kCFPreferencesAnyApplication)
    }
}

/// Thread-safe in-memory `DefaultsStore` for deterministic unit testing without mutating
/// the developer's host `NSGlobalDomain`.
public final class InMemoryDefaultsStore: DefaultsStore, Sendable {
    private let storage = OSAllocatedUnfairLock(initialState: [String: Bool]())

    public init(initialValues: [String: Bool] = [:]) {
        storage.withLock { $0 = initialValues }
    }

    public func bool(forKey key: String) -> Bool? {
        storage.withLock { $0[key] }
    }

    public func setBool(_ value: Bool, forKey key: String) {
        storage.withLock { $0[key] = value }
    }

    public func removeValue(forKey key: String) {
        storage.withLock { _ = $0.removeValue(forKey: key) }
    }

    public func synchronize() {}
}

/// Temporarily disables macOS double-space-to-period (`NSAutomaticPeriodSubstitutionEnabled`)
/// during fast synthetic typing bursts, with reference-counted nesting and crash recovery.
public final class PeriodSubstitutionGuard: Sendable {
    public static let periodSubstitutionKey = "NSAutomaticPeriodSubstitutionEnabled"
    public static let recoveryActiveKey = "dev.skypilot.recovery.periodSubstitutionActive"
    public static let recoveryHadOriginalKey = "dev.skypilot.recovery.periodSubstitutionHadOriginal"
    public static let recoveryOriginalValueKey = "dev.skypilot.recovery.periodSubstitutionOriginalValue"

    private struct State: Sendable {
        var activeCount: Int = 0
        var savedOriginalValue: Bool?
    }

    private let store: any DefaultsStore
    private let state = OSAllocatedUnfairLock(initialState: State())

    public init(store: any DefaultsStore = GlobalDomainDefaultsStore()) {
        self.store = store
        restoreFromPriorCrashIfNeeded()
    }

    public var activeBurstCount: Int {
        state.withLock { $0.activeCount }
    }

    /// Acquires a suppression lease, disabling `NSAutomaticPeriodSubstitutionEnabled` on the
    /// `0 -> 1` transition and persisting recovery metadata in case the process terminates early.
    public func acquire() {
        state.withLock { state in
            if state.activeCount == 0 {
                let original = store.bool(forKey: Self.periodSubstitutionKey)
                state.savedOriginalValue = original

                store.setBool(true, forKey: Self.recoveryActiveKey)
                if let original {
                    store.setBool(true, forKey: Self.recoveryHadOriginalKey)
                    store.setBool(original, forKey: Self.recoveryOriginalValueKey)
                } else {
                    store.setBool(false, forKey: Self.recoveryHadOriginalKey)
                    store.removeValue(forKey: Self.recoveryOriginalValueKey)
                }

                store.setBool(false, forKey: Self.periodSubstitutionKey)
                store.synchronize()
            }
            state.activeCount += 1
        }
    }

    /// Releases a suppression lease, restoring the user's original preference on the `1 -> 0` transition.
    public func release() {
        state.withLock { state in
            guard state.activeCount > 0 else {
                return
            }
            state.activeCount -= 1

            if state.activeCount == 0 {
                if let original = state.savedOriginalValue {
                    store.setBool(original, forKey: Self.periodSubstitutionKey)
                } else {
                    store.removeValue(forKey: Self.periodSubstitutionKey)
                }
                state.savedOriginalValue = nil
                clearRecoveryMarkers()
                store.synchronize()
            }
        }
    }

    public func withTemporaryDisable<T>(_ operation: () throws -> T) rethrows -> T {
        acquire()
        defer { release() }
        return try operation()
    }

    public func withTemporaryDisable<T>(_ operation: () async throws -> T) async rethrows -> T {
        acquire()
        defer { release() }
        return try await operation()
    }

    private func restoreFromPriorCrashIfNeeded() {
        state.withLock { _ in
            guard store.bool(forKey: Self.recoveryActiveKey) == true else {
                return
            }
            let hadOriginal = store.bool(forKey: Self.recoveryHadOriginalKey) ?? false
            if hadOriginal, let original = store.bool(forKey: Self.recoveryOriginalValueKey) {
                store.setBool(original, forKey: Self.periodSubstitutionKey)
            } else {
                store.removeValue(forKey: Self.periodSubstitutionKey)
            }
            clearRecoveryMarkers()
            store.synchronize()
        }
    }

    private func clearRecoveryMarkers() {
        store.removeValue(forKey: Self.recoveryActiveKey)
        store.removeValue(forKey: Self.recoveryHadOriginalKey)
        store.removeValue(forKey: Self.recoveryOriginalValueKey)
    }
}
