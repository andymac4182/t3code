import ExpoModulesCore

public class T3SealedAlertsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3SealedAlerts")

    // Only the public half and the secret that agents need; the private key stays in the keychain.
    AsyncFunction("keys") { () throws -> [String: String] in
      let keys = try SealedAlertKeys.loadOrCreate()
      return [
        "p256dh": SealedAlertCrypto.encode(keys.privateKey.publicKey.x963Representation),
        "auth": SealedAlertCrypto.encode(keys.auth),
      ]
    }

    AsyncFunction("deleteKeys") { () throws in try SealedAlertKeys.delete() }
  }
}
