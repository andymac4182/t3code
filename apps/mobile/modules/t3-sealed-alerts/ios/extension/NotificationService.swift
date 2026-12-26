import UserNotifications
import os

/// Shows a sealed alert's own text. Whatever goes wrong, the alert still appears with the text the
/// relay wrote, "An agent needs your attention".
final class NotificationService: UNNotificationServiceExtension {
  private static let log = Logger(subsystem: "com.t3tools.t3code", category: "sealed-alerts")
  /// Two alerts can arrive at once, each in an instance of its own.
  private static let judging = NSLock()
  private var finish: ((UNNotificationContent) -> Void)?
  private var content = UNNotificationContent()

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    finish = contentHandler
    content = request.content
    guard let sealed = request.content.userInfo["sealed"] as? String else { return complete() }
    do {
      guard let keys = try SealedAlertKeys.load() else {
        Self.log.error("No alert key on this phone; open T3 Code once to set alerts up again")
        return complete()
      }
      let alert = try SealedAlertCrypto.open(sealed, privateKey: keys.privateKey, auth: keys.auth)
      let isNews = Self.isNews(alert)
      content = opened(alert, isNews: isNews, over: request.content)
      if isNews { return complete() }
      Self.log.notice("An alert came late or again")
      removeEarlierCopies(of: alert) { self.complete() }
    } catch {
      // The error names a cause, never the text or the key.
      Self.log.error("Could not open an alert: \(String(describing: error), privacy: .public)")
      complete()
    }
  }

  override func serviceExtensionTimeWillExpire() { complete() }

  private func complete() {
    finish?(content)
    finish = nil
  }

  private static func isNews(_ alert: SealedAlertCrypto.Alert) -> Bool {
    judging.withLock {
      let key = "judged-alerts"
      var seen = UserDefaults.standard.stringArray(forKey: key) ?? []
      let isNews = SealedAlertHistory.isNews(alert, at: Date(), seen: &seen)
      UserDefaults.standard.set(seen, forKey: key)
      return isNews
    }
  }

  private func removeEarlierCopies(of alert: SealedAlertCrypto.Alert, then done: @escaping () -> Void) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let copies = delivered.map(\.request).filter { $0.content.userInfo["alert"] as? String == alert.name }
      center.removeDeliveredNotifications(withIdentifiers: copies.map(\.identifier))
      done()
    }
  }

  private func opened(
    _ alert: SealedAlertCrypto.Alert, isNews: Bool, over original: UNNotificationContent
  ) -> UNNotificationContent {
    guard let shown = original.mutableCopy() as? UNMutableNotificationContent else { return original }
    shown.title = alert.title
    shown.body = alert.body
    shown.threadIdentifier = alert.threadId.map { "\(alert.environmentId):\($0)" } ?? "t3-agent-alerts"
    // The app reads `body` when the alert is tapped, as it does for a readable push.
    var target = ["environmentId": alert.environmentId]
    target["threadId"] = alert.threadId
    target["deepLink"] = alert.deepLink
    shown.userInfo = ["body": target, "alert": alert.name]
    if !isNews {
      // iOS lets no ordinary app drop an alert, so this one waits in Notification Center, unheard.
      let sent = Date(timeIntervalSince1970: alert.sentAt / 1_000)
      shown.subtitle = "Sent \(sent.formatted(date: .abbreviated, time: .shortened))"
      shown.sound = nil
      shown.interruptionLevel = .passive
    }
    return shown
  }
}
