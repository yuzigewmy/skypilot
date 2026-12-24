import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// Device-owner enrollment for the independently signed market distribution.
/// A different desktop build requires a fresh user-presence signature.
enum DeviceApproval {
    private typealias DeviceKey = SecureEnclave.P256.Signing.PrivateKey

    static func message(_ hash: String) -> Data {
        Data("skypilot-device-owner-v1:com.agnesai.harness.desktop:\(hash)".utf8)
    }

    static func verify(_ signature: Data, hash: String, key: P256.Signing.PublicKey) -> Bool {
        guard let proof = try? P256.Signing.ECDSASignature(rawRepresentation: signature) else { return false }
        return key.isValidSignature(proof, for: message(hash))
    }

    private static func item(_ hash: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword,
         kSecAttrService: "com.agnesai.skypilot.companion.device-owner-v1", kSecAttrAccount: hash]
    }

    static func approved(_ hash: String) -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        var query = item(hash)
        query[kSecReturnData] = true
        query[kSecUseAuthenticationContext] = context
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, data.count > 64,
              let key = try? DeviceKey(dataRepresentation: Data(data.dropFirst(64)), authenticationContext: context)
        else { return false }
        return verify(data.prefix(64), hash: hash, key: key.publicKey)
    }

    // The Secure Enclave performs the signature. Keychain stores a device-bound
    // key representation and the receipt, never an exportable signing key.
    @MainActor
    static func request(_ hash: String, host: URL, context: LAContext) async throws -> Data {
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], nil
        ) else { throw CocoaError(.featureUnsupported) }
        context.localizedReason = "允许 \(host.path)（\(hash.prefix(12))）通过 Skypilot 查看并操作这台 Mac。仅信任你安装或编译的 AGH。"
        guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: context.localizedReason)
        else { throw CocoaError(.userCancelled) }
        context.interactionNotAllowed = true
        let key = try DeviceKey(accessControl: access, authenticationContext: context)
        let proof = try key.signature(for: message(hash)).rawRepresentation
        guard verify(proof, hash: hash, key: key.publicKey) else { throw CocoaError(.fileReadCorruptFile) }
        return proof + key.dataRepresentation
    }

    static func remember(_ proof: Data, hash: String) {
        var record = item(hash)
        record[kSecValueData] = proof
        // If storage is unavailable, the next launch requires confirmation again.
        SecItemAdd(record as CFDictionary, nil)
    }
}
