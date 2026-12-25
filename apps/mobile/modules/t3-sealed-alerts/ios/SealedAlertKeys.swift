import CryptoKit
import Foundation
import Security

/// The phone's half of a sealed alert. It lives in the keychain group that the app shares with its
/// notification extension, never leaves this phone, and is readable once the phone has been
/// unlocked after a restart, since most alerts arrive while it is locked.
struct SealedAlertKeys {
  let privateKey: P256.KeyAgreement.PrivateKey
  let auth: Data

  struct KeychainError: Error, CustomStringConvertible {
    let status: OSStatus
    var description: String {
      "The keychain refused the alert key: \(SecCopyErrorMessageString(status, nil) as String? ?? "error") (\(status))"
    }
  }

  private static let authLength = 16

  static var group: String? {
    Bundle.main.object(forInfoDictionaryKey: "T3SealedAlertsGroup") as? String
  }

  private static func query() -> [CFString: Any] {
    var query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: "t3-sealed-alerts",
      kSecAttrAccount: "key",
    ]
    if let group { query[kSecAttrAccessGroup] = group }
    return query
  }

  static func load() throws -> SealedAlertKeys? {
    var query = query()
    query[kSecReturnData] = true
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let bytes = found as? Data else { throw KeychainError(status: status) }
    guard bytes.count > authLength,
      let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: bytes.dropFirst(authLength))
    else { return nil }
    return SealedAlertKeys(privateKey: key, auth: bytes.prefix(authLength))
  }

  static func loadOrCreate() throws -> SealedAlertKeys {
    if let keys = try load() { return keys }
    try delete()
    let auth = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
    let keys = SealedAlertKeys(privateKey: P256.KeyAgreement.PrivateKey(), auth: auth)
    var item = query()
    item[kSecValueData] = keys.auth + keys.privateKey.rawRepresentation
    item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(item as CFDictionary, nil)
    guard status == errSecSuccess else { throw KeychainError(status: status) }
    return keys
  }

  static func delete() throws {
    let status = SecItemDelete(query() as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw KeychainError(status: status)
    }
  }
}
