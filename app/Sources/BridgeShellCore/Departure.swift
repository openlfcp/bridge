// Uninstall… and Disconnect from Obsidian… (U М2, М4, mockups/menubar.md §4), the shell's side: the
// window's texts and buttons from what the host reports (`departure` events, the refusal
// `unresolved_work`), and the one command each button sends. The host does the removal from
// Reminders and the lifecycle record (control/depart-op.ts); after `done` an uninstall goes on in
// the shell (Removal.swift). A disconnect leaves the app installed and running.

import Foundation

public final class DepartureFlow {
  public enum Phase: Equatable {
    case idle
    /// "Stop syncing and remove LFCP Bridge?" / "Disconnect this Mac from Obsidian?"
    case confirming(DepartOp)
    /// The depart command is out; the host's admission has not come yet.
    case sending(DepartOp)
    /// The host refused for work that is not confirmed (the sum of its counts; 0: not known).
    case unresolved(DepartOp, changes: Int)
    case running(DepartOp, DepartState)
    /// The host is done with an uninstall; the shell removes the app (Removal.swift).
    case removingApp
    case failed(DepartOp, String)
    /// Finished: a disconnect, or the removed app.
    case finished(DepartOp)
  }

  public private(set) var phase: Phase = .idle
  /// Called when the host reports an uninstall or a disconnect `done`.
  public var onHostDone: ((DepartOp) -> Void)?

  public init() {}

  public static let couldNotStart = "LFCP Bridge could not start this. Try again."
  public static let couldNotFinish =
    "LFCP Bridge could not finish removing itself. It will continue the next time it opens."

  public var isVisible: Bool { phase != .idle }

  /// A departure that has started and not ended: a second menu choice does not start another.
  public var isBusy: Bool {
    switch phase {
    case .sending, .running, .removingApp: return true
    default: return false
    }
  }

  // MARK: the person

  /// Uninstall… / Disconnect from Obsidian… in the menu.
  public func ask(_ op: DepartOp) {
    guard !isBusy else { return }
    phase = .confirming(op)
  }

  /// [Uninstall] / [Disconnect], or [… anyway] after the unresolved-work notice.
  public func confirm() -> ShellCommand? {
    switch phase {
    case .confirming(let op), .failed(let op, _):
      if isAppRemovalFailure { return nil }
      phase = .sending(op)
      return .depart(op: op, ack: false, anyway: false)
    case .unresolved(let op, _):
      phase = .sending(op)
      return .depart(op: op, ack: true, anyway: false)
    default: return nil
    }
  }

  private var isAppRemovalFailure: Bool {
    if case .failed(_, let m) = phase { return m == Self.couldNotFinish }
    return false
  }

  /// [Cancel] (or [OK] after the end).
  public func cancel() {
    switch phase {
    case .confirming, .unresolved, .failed, .finished: phase = .idle
    default: break
    }
  }

  /// [Remove anyway]: do not wait for the plugin any longer.
  public func removeAnyway() -> ShellCommand? {
    guard case .running(let op, .lifecycle) = phase else { return nil }
    return .depart(op: op, ack: false, anyway: true)
  }

  /// The command did not reach a host (none runs now).
  public func sendFailed() {
    if case .sending(let op) = phase { phase = .failed(op, Self.couldNotStart) }
  }

  // MARK: the shell's own removal (Removal.swift)

  public func appRemovalStarted() { phase = .removingApp }
  public func appRemovalFinished() { phase = .finished(.uninstall) }
  public func appRemovalFailed() { phase = .failed(.uninstall, Self.couldNotFinish) }

  // MARK: the host

  public func apply(_ event: HostEvent) {
    switch event {
    case .unresolvedWork(_, let counts):
      switch phase {
      case .sending(let op), .running(let op, _), .unresolved(let op, _):
        phase = .unresolved(op, changes: counts.values.reduce(0, +))
      default: break
      }
    case .reply(_, let ok, _):
      // A refusal other than unresolved work (another departure is open, …).
      if !ok, case .sending(let op) = phase { phase = .failed(op, Self.couldNotStart) }
    case .departure(let op, let state):
      switch phase {
      case .removingApp, .finished: return
      case .unresolved where state == .unresolved: return
      default: break
      }
      if state == .unresolved {
        // The counts come with the refusal of the next depart; the number is not known here.
        phase = .unresolved(op, changes: 0)
        return
      }
      phase = .running(op, state)
      if state == .done {
        if op == .disconnect { phase = .finished(.disconnect) }
        onHostDone?(op)
      }
    default: break
    }
  }

  // MARK: the window

  public var text: String? {
    switch phase {
    case .idle: return nil
    case .confirming(let op): return Self.question(op)
    case .sending(let op): return Self.steps(op, active: 0)
    case .unresolved(let op, let n):
      let what = n > 0 ? Self.unconfirmed(n) : "Some changes weren't confirmed."
      return "\(Self.heading(op))\n\(what) Export diagnostics first if you want support to check them."
    case .running(let op, let state):
      switch state {
      case .removing, .unresolved: return Self.steps(op, active: 1)
      case .lifecycle:
        return Self.steps(op, active: 2) + "\nWaiting for the sync server…\n"
          + "Remove anyway: disconnect this Mac in Obsidian later (Settings → Apple Reminders)."
      case .done: return Self.steps(op, active: 3)
      }
    case .removingApp: return Self.steps(.uninstall, active: 3) + "\nRemoving LFCP Bridge…"
    case .failed(_, let message): return message
    case .finished(let op):
      return op == .uninstall
        ? "Done. LFCP Bridge was moved to the Trash."
        : "Done. This Mac was disconnected from Obsidian. Your lists stay in Reminders."
    }
  }

  public var buttons: [ShellButton] {
    switch phase {
    case .confirming(let op):
      return [
        ShellButton("Cancel", .departureCancel),
        ShellButton(op == .uninstall ? "Uninstall" : "Disconnect", .departureConfirm),
      ]
    case .unresolved(let op, _):
      return [
        ShellButton("Export diagnostics first", .exportDiagnostics),
        ShellButton("Cancel", .departureCancel),
        ShellButton(op == .uninstall ? "Uninstall anyway" : "Disconnect anyway", .departureConfirm),
      ]
    case .running(_, .lifecycle): return [ShellButton("Remove anyway", .departureRemoveAnyway)]
    case .failed:
      return isAppRemovalFailure
        ? [ShellButton("OK", .departureCancel)]
        : [ShellButton("Cancel", .departureCancel), ShellButton("Try again", .departureConfirm)]
    case .finished(.disconnect): return [ShellButton("OK", .departureCancel)]
    default: return []
    }
  }

  static func heading(_ op: DepartOp) -> String {
    op == .uninstall ? "Stop syncing and remove LFCP Bridge?" : "Disconnect this Mac from Obsidian?"
  }

  /// U М4 and mockups/menubar.md §4 word for word.
  static func question(_ op: DepartOp) -> String {
    switch op {
    case .uninstall:
      return "Stop syncing and remove LFCP Bridge?\nYour lists in Reminders stay.\n"
        + "Obsidian will finish disconnecting this Mac the next time it's open on a computer "
        + "where you manage devices."
    case .disconnect:
      return "Disconnect this Mac from Obsidian? Your lists stay.\n"
        + "You can connect again later (also to another account)."
    }
  }

  static func unconfirmed(_ n: Int) -> String {
    n == 1 ? "1 change wasn't confirmed." : "\(n) changes weren't confirmed."
  }

  /// The progress lines (U М4): the first `active` ones are done, the next is under way.
  static func steps(_ op: DepartOp, active: Int) -> String {
    let lines = [
      "Finishing current changes…", "Removing the bridge from your Reminders lists…",
      "Asking Obsidian to disconnect this Mac…",
    ]
    var out = lines.enumerated().map { i, line in (i < active ? "✓ " : "◌ ") + line }
    if op == .disconnect, active >= 3 { out.append("✓ Done.") }
    return out.joined(separator: "\n")
  }
}
