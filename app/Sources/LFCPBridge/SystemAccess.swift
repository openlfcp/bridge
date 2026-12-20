// What the shell asks of macOS for its models: Reminders access through EventKit (the first run,
// A§2.2: the shell is the responsible process), a wall clock for the weekly stop notice, and the
// notification itself (UNUserNotificationCenter).

import BridgeShellCore
import EventKit
import Foundation
import UserNotifications

/// The real TCC side of FirstRun: EKEventStore.requestFullAccessToReminders.
final class EventKitAccess: ReminderAccess {
  private let store = EKEventStore()
  /// The person (or TCC) answered; on main, after FirstRun has its state.
  var onAnswer: () -> Void = {}

  func status() -> ReminderAuthorization {
    switch EKEventStore.authorizationStatus(for: .reminder) {
    case .notDetermined: return .notDetermined
    case .restricted: return .restricted
    case .fullAccess: return .fullAccess
    case .writeOnly: return .writeOnly
    default: return .denied
    }
  }

  func request(_ completion: @escaping (Bool) -> Void) {
    store.requestFullAccessToReminders { granted, _ in
      DispatchQueue.main.async {
        completion(granted)
        self.onAnswer()
      }
    }
  }
}

/// Wall-clock seconds and timers on the main queue: a week of the stop notice spans sleep.
final class WallClock: Scheduler {
  private final class Item: Cancellable {
    let work: DispatchWorkItem
    init(_ work: DispatchWorkItem) { self.work = work }
    func cancel() { work.cancel() }
  }

  func now() -> TimeInterval { Date().timeIntervalSince1970 }

  func after(_ seconds: TimeInterval, _ block: @escaping () -> Void) -> Cancellable {
    let work = DispatchWorkItem(block: block)
    DispatchQueue.main.asyncAfter(wallDeadline: .now() + seconds, execute: work)
    return Item(work)
  }
}

/// A macOS notification with `text` (asks for permission the first time).
func postNotification(_ text: String) {
  let center = UNUserNotificationCenter.current()
  center.requestAuthorization(options: [.alert]) { granted, _ in
    guard granted else { return }
    let content = UNMutableNotificationContent()
    content.title = "LFCP Bridge"
    content.body = text
    center.add(UNNotificationRequest(identifier: "cert-stop", content: content, trigger: nil))
  }
}
