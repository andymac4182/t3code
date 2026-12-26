import CryptoKit
import Foundation

// `opener keys` prints a private key, its public key and a secret. `opener open <private> <secret>
// <sealed…>` prints one line for each message. `opener news <private> <secret> <time sealed…>` says
// which alerts are news to one phone that gets them in that order, at those times.
let arguments = CommandLine.arguments
if arguments[1] == "keys" {
  let key = P256.KeyAgreement.PrivateKey()
  let auth = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
  let parts = [key.rawRepresentation, key.publicKey.x963Representation, auth]
  print(parts.map(SealedAlertCrypto.encode).joined(separator: " "))
} else {
  let news = arguments[1] == "news"
  var seen: [String] = []
  let key = try P256.KeyAgreement.PrivateKey(
    rawRepresentation: SealedAlertCrypto.decode(arguments[2]) ?? Data())
  let auth = SealedAlertCrypto.decode(arguments[3]) ?? Data()
  if news {
    for index in stride(from: 4, to: arguments.count, by: 2) {
      let alert = try SealedAlertCrypto.open(arguments[index + 1], privateKey: key, auth: auth)
      let now = Date(timeIntervalSince1970: Double(arguments[index])! / 1_000)
      print(SealedAlertHistory.isNews(alert, at: now, seen: &seen) ? "news" : "old")
    }
    exit(0)
  }
  for sealed in arguments[4...] {
    let text = try? SealedAlertCrypto.openBytes(sealed, privateKey: key, auth: auth)
    print(text.map { "opened \(SealedAlertCrypto.encode($0))" } ?? "refused")
  }
}
