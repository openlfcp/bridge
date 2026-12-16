// The first run (U М1, mockups/menubar.md §1): Welcome → [Continue] → the shell asks macOS for
// access to Reminders (EKEventStore.requestFullAccessToReminders, behind ReminderAccess) →
// denied: why, [Open System Settings], and a re-check when the app is active again → granted:
// the host's transport starts and it sends the `app-ready` callback, which opens Obsidian.

import Foundation

public enum ReminderAuthorization: Sendable {
  case notDetermined, denied, restricted, fullAccess, writeOnly
}

/// The TCC side of EventKit; the app's is EKEventStore, tests pass a fake.
public protocol ReminderAccess: AnyObject {
  func status() -> ReminderAuthorization
  /// Asks once (the system dialog when not determined); completion on main.
  func request(_ completion: @escaping (Bool) -> Void)
}

public final class FirstRun {
  public enum State: Equatable {
    case welcome, asking, denied
    /// Access granted; waiting for the host's `app-ready` callback.
    case granted
    /// The callback came: Obsidian is opened by the shell.
    case done
  }

  public static let welcome =
    "LFCP Bridge keeps your shared Obsidian tasks in Apple Reminders.\n\nNext, macOS will ask for access to Reminders."
  public static let denied = "LFCP Bridge can't work without access to Reminders."
  public static let openObsidian =
    "Now open Obsidian → Settings → Shared Tasks → Connect Apple Reminders."
  /// System Settings → Privacy & Security → Reminders.
  public static let settingsURL =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders"

  public private(set) var state: State
  let access: ReminderAccess
  /// The host sends app-ready on its own timer: it may come before the shell sees the access.
  private var appReady = false

  /// Starts where the access already is: a later launch skips what is done.
  public init(access: ReminderAccess) {
    self.access = access
    state = .welcome
    recheck()
  }

  /// [Continue] on the welcome screen.
  public func proceed() {
    guard state == .welcome else { return }
    state = .asking
    access.request { [weak self] granted in
      guard let self, self.state == .asking else { return }
      self.state = granted ? self.grantedState : .denied
    }
  }

  /// The app became active again (back from System Settings): the access as it is now.
  public func recheck() {
    switch (state, access.status()) {
    case (.welcome, .notDetermined), (.asking, _), (.done, _), (.granted, .fullAccess): return
    case (_, .fullAccess): state = grantedState
    case (_, .notDetermined): state = .welcome
    default: state = .denied
    }
  }

  private var grantedState: State { appReady ? .done : .granted }

  /// The host's callback: app-ready finishes the first run, now or once access is seen.
  public func apply(_ event: HostEvent) {
    if case .callback(let url) = event, url.hasPrefix(Connect.callbackPrefix),
      url.contains("event=app-ready")
    {
      appReady = true
      if state == .granted { state = .done }
    }
  }

  public var text: String {
    switch state {
    case .welcome: return Self.welcome
    case .asking: return "Next, macOS will ask for access to Reminders."
    case .denied: return Self.denied
    case .granted, .done: return "✓ Access to Reminders\n" + Self.openObsidian
    }
  }

  public var buttons: [ShellButton] {
    switch state {
    case .welcome: return [ShellButton("Continue", .proceed)]
    case .denied: return [ShellButton("Open System Settings", .openSystemSettings)]
    case .asking, .granted, .done: return []
    }
  }
}
