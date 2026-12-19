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
  /// The outcome of each section's Remove, as the host last told it (A§6.3).
  /// Late unresolved work of an admitted departure: the host still waits for the acknowledgement,
  /// so dismissing the prompt does not end it and the same menu choice restores it.
  private var pending: (op: DepartOp, changes: Int)?
  public private(set) var sections: [DepartureSection] = []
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
    // The host still waits for the admitted operation's acknowledgement: either menu choice
    // brings back that operation's confirmation (another depart would be refused).
    if let p = pending {
      sections = []
      phase = .unresolved(p.op, changes: p.changes)
      return
    }
    sections = []
    phase = .confirming(op)
  }

  /// [Uninstall] / [Disconnect], or [… anyway] after the unresolved-work notice.
  public func confirm() -> ShellCommand? {
    switch phase {
    case .confirming(let op), .failed(let op, _):
      if isAppRemovalFailure { return nil }
      phase = .sending(op)
      return .depart(op: op, ack: pending?.op == op, anyway: false)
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
    case .confirming, .unresolved, .failed: phase = .idle
    case .finished: pending = nil; phase = .idle
    default: break
    }
  }

  /// [Remove anyway]: do not wait for the plugin any longer.
  /// The host may wait for the plugin or an unreadable control unit in `removing` (after the
  /// unbinding) as well as in `lifecycle`, for both operations.
  public func removeAnyway() -> ShellCommand? {
    guard case .running(let op, let state) = phase, state == .removing || state == .lifecycle
    else { return nil }
    return .depart(op: op, ack: false, anyway: true)
  }

  /// The window's end closes the app: a finished uninstall, or a removal that stopped halfway (its
  /// marker stays, so the next launch continues).
  public var endsTheApp: Bool {
    switch phase {
    case .finished(.uninstall): return true
    default: return isAppRemovalFailure
    }
  }

  /// Sections whose hidden service reminder stayed: the person reads them before the window goes.
  public var hasPartialOutcome: Bool { sections.contains { !$0.markerRetired } }

  /// The command did not reach a host (none runs now).
  public func sendFailed() {
    if case .sending(let op) = phase { phase = .failed(op, Self.couldNotStart) }
  }

  // MARK: the shell's own removal (Removal.swift)

  public func appRemovalStarted() { pending = nil; phase = .removingApp }
  public func appRemovalFinished() { phase = .finished(.uninstall) }
  public func appRemovalFailed() { phase = .failed(.uninstall, Self.couldNotFinish) }

  // MARK: the host

  public func apply(_ event: HostEvent) {
    switch event {
    case .unresolvedWork(_, let counts):
      switch phase {
      case .sending(let op), .running(let op, _), .unresolved(let op, _):
        let n = counts.values.reduce(0, +)
        var late = pending != nil
        if case .running = phase { late = true }
        if late { pending = (op, n) }
        phase = .unresolved(op, changes: n)
      case .idle:
        if let p = pending { pending = (p.op, counts.values.reduce(0, +)) }
      default: break
      }
    case .reply(_, let ok, _):
      // A refusal other than unresolved work (another departure is open, …).
      if !ok, case .sending(let op) = phase { phase = .failed(op, Self.couldNotStart) }
    case .departure(let op, let state, let counts, let outcomes):
      switch phase {
      case .removingApp, .finished: return
      default: break
      }
      if let outcomes { sections = outcomes }
      if state == .unresolved {
        let n = counts.values.reduce(0, +)
        // Without counts the refusal of the next depart brings the number; keep a known one.
        if n == 0, case .unresolved = phase { return }
        if n == 0, let p = pending, p.op == op {
          if case .idle = phase { return }
          phase = .unresolved(op, changes: p.changes)
          return
        }
        pending = (op, n)
        phase = .unresolved(op, changes: n)
        return
      }
      pending = nil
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
      case .removing, .unresolved:
        return Self.steps(op, active: 1) + "\n" + Self.removeAnywayNote
      case .lifecycle:
        return Self.steps(op, active: 2) + "\nWaiting for the sync server…\n" + Self.removeAnywayNote
          + partialText
      case .done: return Self.steps(op, active: 3) + partialText
      }
    case .removingApp:
      return Self.steps(.uninstall, active: 3) + "\nRemoving LFCP Bridge…" + partialText
    case .failed(_, let message): return message
    case .finished(let op):
      return (op == .uninstall
        ? "Done. LFCP Bridge was moved to the Trash."
        : "Done. This Mac was disconnected from Obsidian. Your lists stay in Reminders.")
        + partialText
    }
  }

  static let removeAnywayNote =
    "Remove anyway: disconnect this Mac in Obsidian later (Settings → Apple Reminders)."

  /// U М4: a partial result by section, "hidden service reminder stays in “LFCP · Home”".
  var partialText: String {
    sections.filter { !$0.markerRetired }.map {
      "\nThe bridge's hidden service reminder stays in “\($0.listTitle ?? $0.binding)”; "
        + "you can delete it."
    }.joined()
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
    case .running(_, .removing), .running(_, .lifecycle):
      return [ShellButton("Remove anyway", .departureRemoveAnyway)]
    case .failed:
      return isAppRemovalFailure
        ? [ShellButton("OK", .departureCancel)]
        : [ShellButton("Cancel", .departureCancel), ShellButton("Try again", .departureConfirm)]
    case .finished(.disconnect): return [ShellButton("OK", .departureCancel)]
    case .finished(.uninstall), .removingApp:
      return hasPartialOutcome && phase != .removingApp ? [ShellButton("OK", .departureCancel)] : []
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
