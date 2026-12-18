import XCTest

@testable import BridgeShellCore

final class QuestionCardTests: XCTestCase {
  private func q(_ kind: String, _ counts: [String: Int], _ options: [String], actor: String? = nil)
    -> Question
  {
    Question(
      questionId: "q1", bindingId: "w", kind: kind, counts: counts, items: ["a", "b", "c", "d", "e", "f"],
      options: options, actor: actor)
  }

  func testDeletedInRemindersSendsTheHostsOptions() throws {
    let c = try XCTUnwrap(QuestionCard.of(q("unlink-deleted", ["deleted_in_apple": 4], ["accept", "recreate"]), list: "LFCP · Work"))
    XCTAssertEqual(c.text, "4 reminders were deleted in Reminders. Their tasks stay in “Work”.")
    XCTAssertEqual(c.note, "New reminders won't have the old notes, alarms or repeat settings.")
    XCTAssertEqual(c.examples, ["a", "b", "c", "d", "e"])
    XCTAssertEqual(c.buttons, [
      ShellButton("Stop syncing them", .send(.answer(questionId: "q1", choice: "accept"))),
      ShellButton("Create new reminders from these tasks", .send(.answer(questionId: "q1", choice: "recreate"))),
      ShellButton("Decide later", .decideLater),
    ])
    XCTAssertEqual(c.footer, "“Work” waits until you answer. Other sections keep syncing.")
  }

  func testTheCommonCasesInTheWordsOfU() {
    let cases: [(Question, String, [String])] = [
      (q("unlink-moved", ["moved_out": 3], ["accept"]), "3 reminders were moved to another list and will stop syncing.", ["OK"]),
      (q("unlink-task-gone", ["task_gone": 4], ["accept"], actor: "Anna"), "Anna deleted 4 tasks from “Work”. Their reminders stay but stop syncing.", ["OK"]),
      (q("unlink-mixed", ["deleted_in_apple": 4, "moved_out": 2, "out_of_filter": 1], ["accept"]), "7 reminders will stop syncing: 4 deleted in Reminders · 2 moved · 1 no longer matching the filter.", ["Stop syncing them"]),
      (q("import", ["imports": 12], ["accept", "suppress"]), "12 new reminders in “LFCP · Work”. Add them to “Work”?", ["Add them", "Keep only in Reminders"]),
      (q("status-apple-completed", ["statusChanges": 8], ["accept", "prefer_lfcp_status"]), "8 reminders were completed in Reminders. Complete the tasks too?", ["Complete the tasks", "Reopen the reminders"]),
      (q("status-lfcp-completed", ["statusChanges": 8], ["accept", "reopen"], actor: "Anna"), "Anna completed 8 tasks in “Work”. Complete the reminders?", ["Complete the reminders", "Reopen the tasks for everyone"]),
      (q("status-mixed", ["statusChanges": 8], ["accept"]), "8 tasks changed status at once. Sync these changes?", ["Yes, sync them"]),
      (q("count-drop-apple", ["apple": 1, "appleBefore": 10], ["accept"]), "9 reminders are missing from “LFCP · Work”.", ["Stop syncing them"]),
      (q("count-drop-lfcp", ["lfcp": 12], ["accept"]), "12 tasks are no longer in “Work”.", ["Yes, they were removed"]),
      (q("backlog", ["backlog": 250], ["accept"]), "250 changes are waiting to sync to Reminders.", ["Sync them"]),
      (q("unlink-moved", ["moved_out": 1], ["accept"]), "1 reminder was moved to another list and will stop syncing.", ["OK"]),
    ]
    for (question, text, buttons) in cases {
      let c = QuestionCard.of(question, list: "LFCP · Work")
      XCTAssertEqual(c?.text, text, question.kind)
      XCTAssertEqual(c?.buttons.map(\.title), buttons + ["Decide later"], question.kind)
    }
  }

  func testARestoreTheHostDoesNotOfferHasNoButton() {
    let c = QuestionCard.of(q("unlink-deleted", ["deleted_in_apple": 4], ["accept"]), list: "LFCP · Work")
    XCTAssertEqual(c?.buttons.map(\.title), ["Stop syncing them", "Decide later"])
    XCTAssertNil(QuestionCard.of(q("from-a-newer-host", [:], ["accept"]), list: "LFCP · Work"))
  }

  func testHelperTryAgainSendsRetry() {
    let c = QuestionCard.of(q("helper-unavailable", [:], ["retry"]), list: "LFCP · Work")
    XCTAssertEqual(c?.text, "Reminders isn't responding.")
    XCTAssertEqual(c?.buttons, [
      ShellButton("Try again", .send(.retry(bindingId: "w"))),
      ShellButton("Export diagnostics", .exportDiagnostics),
    ])
    XCTAssertEqual(ShellCommand.retry(bindingId: "w").line(id: "1"), #"{"bindingId":"w","cmd":"retry","id":"1","v":1}"#)
  }
}

final class SectionRowTests: XCTestCase {
  private func state(_ sections: [(String, String)]) -> ShellState {
    var s = ShellState()
    s.apply(.status(state: .running, reason: nil, sections: sections.map {
      SectionStatus(bindingId: $0.0, title: "LFCP · \($0.0.capitalized)", state: $0.1)
    }))
    return s
  }

  func testOffAttentionPartlySyncedAndHelper() {
    var s = state([("work", "off"), ("home", "active"), ("club", "partly_synced"), ("misc", "active")])
    s.apply(.needsAttention(bindingId: "home", code: "safe_mode"))
    s.apply(.question(Question(questionId: "h1", bindingId: "misc", kind: "helper-stall", options: ["retry"])))
    let rows = s.sections.map { MenuModel.sectionRow($0, s) }
    XCTAssertEqual(rows.map(\.line), [
      "LFCP · Work · Off", "LFCP · Home · Needs attention", "LFCP · Club · Partly synced",
      "LFCP · Misc · Reminders isn't responding",
    ])
    XCTAssertEqual(rows[0].detail, "Turn on again to continue with “LFCP · Work”. These reminders no longer update; their alarms still fire.")
    XCTAssertEqual(rows[1].detail, "“Home” needs attention: something needs a check by support. Other tasks and sections keep syncing where possible.")
    // E19: no button but these two.
    XCTAssertEqual(rows[1].buttons.map(\.action), [.exportDiagnostics, .contactSupport])
    XCTAssertEqual(rows[2].buttons.map(\.action), [.exportDiagnostics])
    XCTAssertEqual(rows[3].cards.first?.buttons.first?.action, .send(.retry(bindingId: "misc")))
    s.apply(.question(Question(questionId: "h1", bindingId: "misc", kind: "helper-stall", resolved: true)))
    XCTAssertEqual(MenuModel.sectionRow(s.sections[3], s).line, "LFCP · Misc · Up to date")
    XCTAssertTrue(s.openQuestions.isEmpty)
  }

  func testTheMenuShowsRowsWithTheirDetailAndCardsWithTheirButtons() {
    var s = state([("work", "partly_synced"), ("home", "active")])
    s.apply(.question(Question(
      questionId: "q1", bindingId: "home", kind: "import", counts: ["new": 2], items: ["Milk", "Eggs"],
      options: ["accept", "suppress"])))
    let items = MenuModel.items(s)
    let work = items.first { $0.title == "LFCP · Work · Partly synced" }
    XCTAssertEqual(work?.children.map(\.title), ["A change to “Work” couldn't be saved.", "Export diagnostics"])
    XCTAssertEqual(work?.children.last?.button, .exportDiagnostics)
    let titles = items.map(\.title)
    let home = titles.firstIndex(of: "LFCP · Home · Needs your answer")!
    XCTAssertEqual(
      Array(titles[(home + 1)...(home + 6)]),
      ["2 new reminders in “LFCP · Home”. Add them to “Home”?", "    • Milk", "    • Eggs", "Add them",
       "Keep only in Reminders", "Decide later"])
    XCTAssertEqual(items[home + 4].button, .send(.answer(questionId: "q1", choice: "accept")))
    XCTAssertEqual(items[home + 4].enabled, true)
  }

  func testPauseResumeAndTheCheckModeBanner() {
    var s = state([])
    XCTAssertEqual(MenuModel.items(s).first { $0.action == .pause }?.enabled, true)
    s.apply(.status(state: .paused, reason: nil, sections: []))
    XCTAssertEqual(MenuModel.items(s).first { $0.action == .resume }?.title, "Resume syncing")
    XCTAssertFalse(MenuModel.items(s).contains { $0.title == MenuModel.certTestBanner })
    s.apply(.check(id: "1", report: checkReport(["manifest": CheckRow(state: .ok, certState: "certified", certTestMode: true)])))
    XCTAssertEqual(MenuModel.items(s)[1].title, "Certification test mode — syncs only to “LFCP Verify” lists")
  }
}

/// A Check report: every row ok but `over`.
func checkReport(_ over: [String: CheckRow]) -> CheckReport {
  var rows: [String: CheckRow] = [:]
  for n in CheckReport.rows { rows[n] = over[n] ?? CheckRow(state: .ok) }
  return CheckReport(rows: rows)
}
