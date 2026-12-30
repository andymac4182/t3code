import ExpoModulesCore
import Foundation

public final class T3ManagedConfigModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3ManagedConfig")

    Function("read") { () -> [String: Any] in
      T3ManagedConfig.read(from: .standard)
    }
  }
}

enum T3ManagedConfig {
  // iOS writes the dictionary device management sends for this app under this key.
  static let key = "com.apple.configuration.managed"

  static func read(from defaults: UserDefaults) -> [String: Any] {
    (defaults.dictionary(forKey: key) ?? [:]).mapValues(scalar)
  }

  /// Settings are flat. Another type becomes an empty list, which the app reports as invalid.
  private static func scalar(_ value: Any) -> Any {
    switch value {
    case let text as String: return text
    case let number as NSNumber:
      return CFGetTypeID(number) == CFBooleanGetTypeID() ? number.boolValue : number.doubleValue
    default: return [String]()
    }
  }
}
