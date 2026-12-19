// The notice for a person who comes from 0.5 (U М1.5, E17, A§5.3): the host found a bridge of 0.5,
// unbound its bindings once Reminders access was granted (`legacy05` event) and says so here — the
// old synced lists stay in Reminders, the person connects again in Obsidian and turns sections on.
// Nothing is revoked automatically. The host repeats the event at every start until the person
// closes the notice with [OK] (`legacyNoticeSeen`).

import Foundation

public final class LegacyNotice {
  public static let title = "LFCP Bridge 0.6 connects differently."
  public static let body =
    "Your old synced lists stay in Reminders. Connect again in Obsidian and turn sections on."

  /// How many of 0.5's lists were unbound; nil when there is nothing to show.
  public private(set) var lists: Int?

  public init() {}

  public var isVisible: Bool { lists != nil }

  /// The window's text (mockups/menubar.md §1).
  public var text: String { Self.title + "\n" + Self.body }

  public var buttons: [ShellButton] {
    isVisible ? [ShellButton("OK", .acknowledgeLegacy05)] : []
  }

  public func apply(_ event: HostEvent) {
    if case .legacy05(let lists) = event { self.lists = lists }
  }

  /// [OK]: the notice is gone; the command tells the host not to show it again.
  public func acknowledge() -> ShellCommand? {
    guard isVisible else { return nil }
    lists = nil
    return .legacyNoticeSeen
  }
}
