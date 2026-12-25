import UserNotifications
import os

/// Shows a sealed alert's own text. Whatever goes wrong, the alert still appears with the text the
/// relay wrote, "An agent needs your attention".
final class NotificationService: UNNotificationServiceExtension {
  private static let log = Logger(subsystem: "com.t3tools.t3code", category: "sealed-alerts")
  private var finish: ((UNNotificationContent) -> Void)?
  private var content = UNNotificationContent()

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    finish = contentHandler
    content = request.content
    if let sealed = request.content.userInfo["sealed"] as? String {
      do {
        guard let keys = try SealedAlertKeys.load() else {
          Self.log.error("No alert key on this phone; open T3 Code once to set alerts up again")
          return complete()
        }
        let alert = try SealedAlertCrypto.open(sealed, privateKey: keys.privateKey, auth: keys.auth)
        content = opened(alert, over: request.content)
      } catch {
        // The error names a cause, never the text or the key.
        Self.log.error("Could not open an alert: \(String(describing: error), privacy: .public)")
      }
    }
    complete()
  }

  override func serviceExtensionTimeWillExpire() { complete() }

  private func complete() {
    finish?(content)
    finish = nil
  }

  private func opened(_ alert: SealedAlertCrypto.Alert, over original: UNNotificationContent) -> UNNotificationContent {
    guard let shown = original.mutableCopy() as? UNMutableNotificationContent else { return original }
    shown.title = alert.title
    shown.body = alert.body
    shown.threadIdentifier = alert.threadId.map { "\(alert.environmentId):\($0)" } ?? "t3-agent-alerts"
    // The app reads `body` when the alert is tapped, as it does for a readable push.
    var target = ["environmentId": alert.environmentId]
    target["threadId"] = alert.threadId
    target["deepLink"] = alert.deepLink
    shown.userInfo = ["body": target]
    return shown
  }
}
