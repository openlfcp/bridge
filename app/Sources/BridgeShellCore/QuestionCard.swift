// The question cards of the menu (U П3, mockups/menubar.md §2): one per open question of a
// section, worded from the host's kind and counts (packages/host/src/control/questions.ts), its
// buttons sending `answer` with the host's option, and "Decide later", which only closes it.
// Helper questions take [Try again], which sends `retry` (A§7.2, E-043 limits on the host).

import Foundation

/// A button of a card or window; what it does is the app's (AppKit) business.
public struct ShellButton: Equatable {
  public enum Action: Equatable {
    case send(ShellCommand)
    case decideLater, exportDiagnostics, contactSupport, openSystemSettings, openLoginItems
    case retryCheck, close, showInFinder, proceed, acknowledgeLegacy05
    /// The departure window (U М4): [Uninstall] / [Disconnect] / [… anyway], [Cancel], [Remove anyway].
    case departureConfirm, departureCancel, departureRemoveAnyway
  }
  public let title: String
  public let action: Action

  public init(_ title: String, _ action: Action) {
    self.title = title
    self.action = action
  }
}

public struct QuestionCard: Equatable {
  public let text: String
  /// A note under the text (U П3 italics), if any.
  public let note: String?
  /// Up to 5 example titles.
  public let examples: [String]
  public let buttons: [ShellButton]
  public let footer: String?

  /// The card of `q` on the list titled `list` (the host's section title, "LFCP · Work"); nil for a
  /// kind this shell does not word (a newer host: the row still says "Needs your answer", and the
  /// plugin can answer it).
  public static func of(_ q: Question, list title: String) -> QuestionCard? {
    let s = "“\(sectionName(title))”"
    let list = "“\(title)”"
    let n = q.counts.values.reduce(0, +)
    let by = q.actor
    var note: String?
    let text: String
    let labels: [String: String]
    switch q.kind {
    case "unlink-deleted":
      text = "\(counted(n, "reminder")) \(were(n)) deleted in Reminders. Their tasks stay in \(s)."
      note = "New reminders won't have the old notes, alarms or repeat settings."
      labels = ["accept": "Stop syncing them", "recreate": "Create new reminders from these tasks"]
    case "unlink-moved":
      text = "\(counted(n, "reminder")) \(were(n)) moved to another list and will stop syncing."
      labels = ["accept": "OK"]
    case "unlink-task-gone":
      let what = "\(counted(n, "task")) from \(s)"
      text = (by.map { "\($0) deleted \(what)." } ?? "\(what.capitalizedFirst) \(were(n)) deleted.")
        + " Their reminders stay but stop syncing."
      labels = ["accept": "OK"]
    case "unlink-out-of-filter":
      text = "\(counted(n, "task")) no longer \(n == 1 ? "matches" : "match") this list's filter"
        + " (for example, they lost their due date or were assigned to someone else). Stop syncing"
        + " their reminders? The reminders stay, but they no longer update; their alarms still fire."
      labels = ["accept": "Stop syncing them"]
    case "unlink-mixed":
      let causes: [(String, String)] = [
        ("deleted_in_apple", "deleted in Reminders"), ("moved_out", "moved"),
        ("task_gone", "deleted in \(s)"), ("out_of_filter", "no longer matching the filter"),
      ]
      let parts = causes.compactMap { k, v in q.counts[k].map { "\($0) \(v)" } }
      text = "\(counted(n, "reminder")) will stop syncing"
        + (parts.isEmpty ? "." : ": " + parts.joined(separator: " · ") + ".")
      labels = ["accept": "Stop syncing them"]
    case "import":
      text = "\(n) new \(n == 1 ? "reminder" : "reminders") in \(list). Add them to \(s)?"
      labels = ["accept": "Add them", "suppress": "Keep only in Reminders"]
    case "status-apple-completed":
      text = "\(counted(n, "reminder")) \(were(n)) completed in Reminders. Complete the tasks too?"
      labels = ["accept": "Complete the tasks", "prefer_lfcp_status": "Reopen the reminders"]
    case "status-apple-reopened":
      text = "\(counted(n, "reminder")) \(were(n)) reopened in Reminders. Reopen the tasks too?"
      note = "Completion dates come back without the time."
      labels = ["accept": "Reopen the tasks", "prefer_lfcp_status": "Complete the reminders again"]
    case "status-lfcp-completed":
      let what = "\(counted(n, "task")) in \(s)"
      text = (by.map { "\($0) completed \(what)." } ?? "\(what.capitalizedFirst) \(were(n)) completed.")
        + " Complete the reminders?"
      labels = ["accept": "Complete the reminders", "reopen": "Reopen the tasks for everyone"]
    case "status-mixed":
      text = "\(counted(n, "task")) changed status at once. Sync these changes?"
      labels = ["accept": "Yes, sync them"]
    case "count-drop-apple", "count-drop-lfcp":
      let apple = q.kind == "count-drop-apple"
      let side = apple ? "apple" : "lfcp"
      let gone = q.counts["\(side)Before"].map { max(0, $0 - (q.counts[side] ?? 0)) }
        ?? q.counts[side] ?? 0
      text = apple
        ? "\(counted(gone, "reminder")) \(gone == 1 ? "is" : "are") missing from \(list)."
        : "\(counted(gone, "task")) \(gone == 1 ? "is" : "are") no longer in \(s)."
      labels = ["accept": apple ? "Stop syncing them" : "Yes, they were removed"]
    case "backlog":
      text = "\(counted(n, "change")) \(n == 1 ? "is" : "are") waiting to sync to Reminders."
      labels = ["accept": "Sync them"]
    case "helper-unavailable", "helper-stall":
      // No "Decide later": nothing waits on a choice, only on Reminders (U М3).
      return QuestionCard(
        text: q.kind == "helper-stall"
          ? "Reminders got stuck reading \(list) (often a repeating reminder)."
          : "Reminders isn't responding.",
        note: nil, examples: [],
        buttons: [
          ShellButton("Try again", .send(.retry(bindingId: q.bindingId))),
          ShellButton("Export diagnostics", .exportDiagnostics),
        ], footer: nil)
    default:
      return nil
    }
    // The host's options, in its order; one this shell has no words for is left to the plugin.
    let buttons = q.options.compactMap { o in
      labels[o].map { ShellButton($0, .send(.answer(questionId: q.questionId, choice: o))) }
    }
    return QuestionCard(
      text: text, note: note, examples: Array(q.items.prefix(5)),
      buttons: buttons + [ShellButton("Decide later", .decideLater)],
      footer: "\(s) waits until you answer. Other sections keep syncing.")
  }
}

/// The section of a list title: the host names the list "LFCP · <section>" (bootstrap.ts).
func sectionName(_ list: String) -> String {
  for p in ["LFCP Verify · ", "LFCP · "] where list.hasPrefix(p) { return String(list.dropFirst(p.count)) }
  return list
}

/// "1 reminder", "4 reminders".
func counted(_ n: Int, _ noun: String) -> String { "\(n) \(noun)\(n == 1 ? "" : "s")" }
func were(_ n: Int) -> String { n == 1 ? "was" : "were" }

extension String {
  var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
