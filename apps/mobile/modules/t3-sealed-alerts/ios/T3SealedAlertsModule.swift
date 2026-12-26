import ExpoModulesCore

public class T3SealedAlertsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3SealedAlerts")

    // Only the public half and the secret that the machine needs; the private key stays in the keychain.
    AsyncFunction("keysFor") { (machine: String) throws -> [String: String] in
      let keys = try SealedAlertKeys.loadOrCreate(machine)
      return [
        "p256dh": SealedAlertCrypto.encode(keys.privateKey.publicKey.x963Representation),
        "auth": SealedAlertCrypto.encode(keys.auth),
      ]
    }

    AsyncFunction("deleteKeys") { (machine: String?) throws in try SealedAlertKeys.delete(machine) }
  }
}
