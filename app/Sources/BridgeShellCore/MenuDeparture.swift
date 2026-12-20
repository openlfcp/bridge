// Disconnect from Obsidian… and Uninstall… in the menu (U М2, PLAN §E-008d): each entry hands its
// departure to the E-035 flow (Departure.swift) through one entry point. The menu holds no
// departure logic of its own; the confirmation texts (U М4) are the flow's.

import Foundation

/// The E-035 entry point the menu calls: `DepartureFlow` in the app, a fake in the tests.
public protocol DepartureEntry: AnyObject {
  /// Opens the departure's confirmation (or brings back a pending one).
  func ask(_ op: DepartOp)
}

extension DepartureFlow: DepartureEntry {}

extension MenuModel {
  /// The departure a menu action starts; nil for every other action.
  public static func departure(_ action: MenuAction) -> DepartOp? {
    switch action {
    case .disconnect: return .disconnect
    case .uninstall: return .uninstall
    default: return nil
    }
  }

  /// Hands Disconnect from Obsidian… / Uninstall… to E-035; false (and nothing asked) for any
  /// other action.
  @discardableResult
  public static func route(_ action: MenuAction, to entry: DepartureEntry) -> Bool {
    guard let op = departure(action) else { return false }
    entry.ask(op)
    return true
  }
}
