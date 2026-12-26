import CryptoKit
import Foundation

/// Opens an alert the machine encrypted for this phone: Web Push's `aes128gcm` (RFC 8291). The
/// other half is `packages/shared/src/sealedPush.ts`. Shared by the app and its notification
/// extension, so it uses nothing but the system.
enum SealedAlertCrypto {
  struct Alert: Decodable {
    let version: Int
    let id: String
    /// Unix milliseconds.
    let sentAt: Double
    let expiresAt: Double
    let title: String
    let body: String
    let environmentId: String
    let threadId: String?
    let deepLink: String?

    /// Tells one alert from every other on the phone.
    var name: String { "\(environmentId):\(id)" }
  }

  enum Failure: Error { case malformed, unsupportedVersion }

  private static let publicKeyLength = 65
  private static let headerLength = 16 + 4 + 1 + publicKeyLength
  private static let tagLength = 16
  /// One record of 2048 bytes of text, its end mark and the tag.
  private static let maximumLength = 4096

  static func open(_ sealed: String, privateKey: P256.KeyAgreement.PrivateKey, auth: Data) throws -> Alert {
    let alert = try JSONDecoder().decode(
      Alert.self, from: openBytes(sealed, privateKey: privateKey, auth: auth))
    guard alert.version == 1 else { throw Failure.unsupportedVersion }
    return alert
  }

  static func openBytes(_ sealed: String, privateKey: P256.KeyAgreement.PrivateKey, auth: Data) throws -> Data {
    guard sealed.utf8.count <= maximumLength, let message = decode(sealed),
      message.count > headerLength + tagLength, message[20] == UInt8(publicKeyLength)
    else { throw Failure.malformed }
    let salt = message[0..<16]
    let senderKeyBytes = message[21..<headerLength]
    let senderKey = try P256.KeyAgreement.PublicKey(x963Representation: senderKeyBytes)
    let shared = try privateKey.sharedSecretFromKeyAgreement(with: senderKey)
    let input = shared.hkdfDerivedSymmetricKey(
      using: SHA256.self, salt: auth,
      sharedInfo: Data("WebPush: info\0".utf8) + privateKey.publicKey.x963Representation + senderKeyBytes,
      outputByteCount: 32)
    func expand(_ info: String, _ length: Int) -> SymmetricKey {
      HKDF<SHA256>.deriveKey(
        inputKeyMaterial: input, salt: salt, info: Data("Content-Encoding: \(info)\0".utf8),
        outputByteCount: length)
    }
    let nonce = expand("nonce", 12).withUnsafeBytes { Data($0) }
    let text = try AES.GCM.open(
      AES.GCM.SealedBox(
        nonce: AES.GCM.Nonce(data: nonce),
        ciphertext: message[headerLength..<(message.count - tagLength)],
        tag: message.suffix(tagLength)),
      using: expand("aes128gcm", 16))
    // The text ends at the last byte that is not padding, which marks the last record.
    guard let end = text.lastIndex(where: { $0 != 0 }), text[end] == 2 else { throw Failure.malformed }
    return text[..<end]
  }

  static func decode(_ text: String) -> Data? {
    let base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    return Data(base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4))
  }

  static func encode(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
}
