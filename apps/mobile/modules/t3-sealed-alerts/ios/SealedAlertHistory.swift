import Foundation

/// Whoever carries a sealed alert can hold it back or send it again without opening it. The alert's
/// own time and id, which they cannot change, tell the phone.
enum SealedAlertHistory {
  /// An alert is past its expiry long before this many more push it out.
  private static let limit = 500

  /// Whether an alert is neither late nor one the phone already showed. `seen` holds the names of
  /// those it judged, oldest first.
  static func isNews(_ alert: SealedAlertCrypto.Alert, at now: Date, seen: inout [String]) -> Bool {
    guard !seen.contains(alert.name) else { return false }
    seen = (seen + [alert.name]).suffix(limit)
    return now.timeIntervalSince1970 * 1_000 <= alert.expiresAt
  }
}
