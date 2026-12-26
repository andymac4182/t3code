import CryptoKit
import Foundation
import Security

/// The phone's half of the alerts from one machine. Each machine has its own, so one that is removed
/// can no longer write an alert this phone opens, nor pass itself off as another. It lives in the
/// keychain group that the app shares with its notification extension, never leaves this phone, and
/// is readable once the phone has been unlocked after a restart, since most alerts arrive while it is
/// locked.
struct SealedAlertKeys {
  /// The machine's environment ID.
  let machine: String
  let privateKey: P256.KeyAgreement.PrivateKey
  let auth: Data

  struct KeychainError: Error, CustomStringConvertible {
    let status: OSStatus
    var description: String {
      "The keychain refused an alert key: \(SecCopyErrorMessageString(status, nil) as String? ?? "error") (\(status))"
    }
  }

  fileprivate static let authLength = 16

  static var group: String? {
    Bundle.main.object(forInfoDictionaryKey: "T3SealedAlertsGroup") as? String
  }

  /// Every machine's item, or one machine's.
  private static func query(_ machine: String? = nil) -> [CFString: Any] {
    var query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: "t3-sealed-alerts",
    ]
    if let machine { query[kSecAttrAccount] = machine }
    if let group { query[kSecAttrAccessGroup] = group }
    return query
  }

  static func load(_ machine: String? = nil) throws -> [SealedAlertKeys] {
    var query = query(machine)
    query[kSecReturnData] = true
    query[kSecReturnAttributes] = true
    query[kSecMatchLimit] = kSecMatchLimitAll
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess, let items = found as? [[CFString: Any]] else {
      throw KeychainError(status: status)
    }
    return items.compactMap(SealedAlertKeys.init)
  }

  static func loadOrCreate(_ machine: String) throws -> SealedAlertKeys {
    if let keys = try load(machine).first { return keys }
    try delete(machine)
    let keys = SealedAlertKeys(machine: machine)
    var item = query(machine)
    item[kSecValueData] = keys.auth + keys.privateKey.rawRepresentation
    item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(item as CFDictionary, nil)
    guard status == errSecSuccess else { throw KeychainError(status: status) }
    return keys
  }

  /// One machine's, or every key when none is named.
  static func delete(_ machine: String?) throws {
    let status = SecItemDelete(query(machine) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw KeychainError(status: status)
    }
  }

  /// A push does not say which machine sent it, so whichever key opens the alert tells. Nil when none
  /// does, or when the alert names a machine other than the key's.
  static func open(_ sealed: String, with all: [SealedAlertKeys]) -> SealedAlertCrypto.Alert? {
    for keys in all {
      guard let alert = try? SealedAlertCrypto.open(sealed, privateKey: keys.privateKey, auth: keys.auth)
      else { continue }
      return alert.environmentId == keys.machine ? alert : nil
    }
    return nil
  }
}

extension SealedAlertKeys {
  fileprivate init(machine: String) {
    self.machine = machine
    privateKey = P256.KeyAgreement.PrivateKey()
    auth = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
  }

  fileprivate init?(_ item: [CFString: Any]) {
    guard let machine = item[kSecAttrAccount] as? String, let bytes = item[kSecValueData] as? Data,
      bytes.count > Self.authLength,
      let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: bytes.dropFirst(Self.authLength))
    else { return nil }
    self.machine = machine
    privateKey = key
    auth = bytes.prefix(Self.authLength)
  }
}
