import XCTest

@testable import BridgeShellCore

/// U М4: Uninstall… and Disconnect from Obsidian… in the shell.
final class DepartureTests: XCTestCase {
  func testTheMenuActionsWork() {
    var s = ShellState()
    s.apply(.status(state: .running, reason: nil, sections: []))
    let items = MenuModel.items(s)
    for (title, action) in [("Disconnect from Obsidian…", MenuAction.disconnect), ("Uninstall…", .uninstall)] {
      let item = items.first { $0.title == title }
      XCTAssertEqual(item?.action, action)
      XCTAssertEqual(item?.enabled, true)
    }
  }

  func testUninstallConfirmationTextOfM4() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    XCTAssertEqual(
      f.text,
      "Stop syncing and remove LFCP Bridge?\nYour lists in Reminders stay.\n"
        + "Obsidian will finish disconnecting this Mac the next time it's open on a computer "
        + "where you manage devices.")
    XCTAssertEqual(f.buttons.map(\.title), ["Cancel", "Uninstall"])
  }

  func testDisconnectSendsDepartDisconnectAndDoesNotRemoveTheApp() {
    let f = DepartureFlow()
    var done: [DepartOp] = []
    f.onHostDone = { done.append($0) }
    f.ask(.disconnect)
    XCTAssertEqual(
      f.text,
      "Disconnect this Mac from Obsidian? Your lists stay.\n"
        + "You can connect again later (also to another account).")
    XCTAssertEqual(f.buttons.map(\.title), ["Cancel", "Disconnect"])
    XCTAssertEqual(f.confirm(), .depart(op: .disconnect, ack: false, anyway: false))
    f.apply(.departure(op: .disconnect, state: .removing))
    f.apply(.departure(op: .disconnect, state: .lifecycle))
    f.apply(.departure(op: .disconnect, state: .done))
    XCTAssertEqual(f.phase, .finished(.disconnect))
    // The caller runs the removal steps only for an uninstall.
    XCTAssertEqual(done, [.disconnect])
    f.cancel()
    XCTAssertFalse(f.isVisible)
  }

  func testCancelSendsNothing() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    f.cancel()
    XCTAssertEqual(f.phase, .idle)
    XCTAssertNil(f.confirm())
  }

  func testUnresolvedWorkIsConfirmedOnceWithAck() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    XCTAssertEqual(f.confirm(), .depart(op: .uninstall, ack: false, anyway: false))
    f.apply(.unresolvedWork(id: "1", counts: ["pending": 1, "unconfirmed": 1]))
    XCTAssertEqual(f.phase, .unresolved(.uninstall, changes: 2))
    XCTAssertTrue(f.text?.contains("2 changes weren't confirmed.") == true)
    XCTAssertEqual(f.buttons.map(\.title), ["Export diagnostics first", "Cancel", "Uninstall anyway"])
    XCTAssertEqual(f.confirm(), .depart(op: .uninstall, ack: true, anyway: false))
  }

  func testOneUnconfirmedChange() {
    XCTAssertEqual(DepartureFlow.unconfirmed(1), "1 change wasn't confirmed.")
  }

  func testRemoveAnywayWhileWaitingForThePlugin() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    _ = f.confirm()
    XCTAssertNil(f.removeAnyway())
    f.apply(.departure(op: .uninstall, state: .removing))
    f.apply(.departure(op: .uninstall, state: .lifecycle))
    XCTAssertTrue(f.text?.contains("Waiting for the sync server…") == true)
    XCTAssertEqual(f.buttons.map(\.title), ["Remove anyway"])
    XCTAssertEqual(f.removeAnyway(), .depart(op: .uninstall, ack: false, anyway: true))
  }

  func testTheHostDoneStartsTheShellsRemovalOfAnUninstallOnlyOnce() {
    let f = DepartureFlow()
    var done: [DepartOp] = []
    f.onHostDone = { done.append($0) }
    // A host restart resumed the departure: the flow adopts it without a menu choice.
    f.apply(.departure(op: .uninstall, state: .lifecycle))
    f.apply(.departure(op: .uninstall, state: .done))
    f.appRemovalStarted()
    f.apply(.departure(op: .uninstall, state: .done))
    XCTAssertEqual(done, [.uninstall])
    f.appRemovalFinished()
    XCTAssertEqual(f.text, "Done. LFCP Bridge was moved to the Trash.")
  }

  func testNoHostIsAFailureWithTryAgain() {
    let f = DepartureFlow()
    f.ask(.disconnect)
    _ = f.confirm()
    f.sendFailed()
    XCTAssertEqual(f.buttons.map(\.title), ["Cancel", "Try again"])
    XCTAssertEqual(f.confirm(), .depart(op: .disconnect, ack: false, anyway: false))
  }

  /// The host waits in `removing` after the unbinding for a control unit it cannot read; for either
  /// operation the person can end the wait there (depart-op.test.ts: «Remove anyway does not wait
  /// for an unreadable C»).
  func testRemoveAnywayWhileRemovingAfterUnbinding() {
    for op in [DepartOp.uninstall, .disconnect] {
      let f = DepartureFlow()
      f.ask(op)
      _ = f.confirm()
      XCTAssertNil(f.removeAnyway())
      f.apply(.departure(op: op, state: .removing))
      XCTAssertEqual(f.buttons.map(\.title), ["Remove anyway"])
      XCTAssertEqual(f.removeAnyway(), .depart(op: op, ack: false, anyway: true))
      f.apply(.departure(op: op, state: .done))
      XCTAssertNil(f.removeAnyway())
    }
  }

  func testLateUnresolvedWorkShowsTheCountOfTheEvent() {
    let f = DepartureFlow()
    f.ask(.disconnect)
    _ = f.confirm()
    f.apply(.departure(op: .disconnect, state: .removing))
    f.apply(.departure(op: .disconnect, state: .unresolved, counts: ["effecting": 1]))
    XCTAssertEqual(f.phase, .unresolved(.disconnect, changes: 1))
    XCTAssertTrue(f.text?.contains("1 change wasn't confirmed.") == true)
    // The same event without counts (a resend) keeps the number.
    f.apply(.departure(op: .disconnect, state: .unresolved))
    XCTAssertEqual(f.phase, .unresolved(.disconnect, changes: 1))
    XCTAssertEqual(f.confirm(), .depart(op: .disconnect, ack: true, anyway: false))
  }

  func testReopeningLateUnresolvedWorkRestoresTheConfirmation() {
    for op in [DepartOp.uninstall, .disconnect] {
      let f = DepartureFlow()
      f.ask(op)
      _ = f.confirm()
      f.apply(.departure(op: op, state: .removing))
      f.apply(.departure(op: op, state: .unresolved, counts: ["effecting": 2]))
      f.cancel()
      XCTAssertEqual(f.phase, .idle)
      f.ask(op)
      XCTAssertEqual(f.phase, .unresolved(op, changes: 2))
      XCTAssertEqual(f.confirm(), .depart(op: op, ack: true, anyway: false))
      f.apply(.departure(op: op, state: .lifecycle))
      XCTAssertEqual(f.phase, .running(op, .lifecycle))
    }
  }

  func testOpeningTheOtherActionRestoresTheAdmittedConfirmation() {
    for (op, other) in [(DepartOp.uninstall, DepartOp.disconnect), (.disconnect, .uninstall)] {
      let f = DepartureFlow()
      f.ask(op)
      _ = f.confirm()
      f.apply(.departure(op: op, state: .removing))
      f.apply(.departure(op: op, state: .unresolved, counts: ["effecting": 2]))
      f.cancel()
      f.ask(other)
      XCTAssertEqual(f.phase, .unresolved(op, changes: 2))
      f.cancel()
      f.ask(op)
      XCTAssertEqual(f.phase, .unresolved(op, changes: 2))
      XCTAssertEqual(f.confirm(), .depart(op: op, ack: true, anyway: false))
    }
  }

  func testCancelledAdmissionRefusalIsNotPending() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    _ = f.confirm()
    f.apply(.unresolvedWork(id: "1", counts: ["pending": 1]))
    f.cancel()
    f.ask(.uninstall)
    XCTAssertEqual(f.phase, .confirming(.uninstall))
    XCTAssertEqual(f.confirm(), .depart(op: .uninstall, ack: false, anyway: false))
  }

  func testPartialOutcomesAreNamedBySection() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    _ = f.confirm()
    let sections = [
      DepartureSection(binding: "b1", listTitle: "LFCP · Home", markerRetired: false, reason: "no_marker"),
      DepartureSection(binding: "b2", listTitle: "LFCP · Work", markerRetired: true),
      DepartureSection(binding: "b3", listTitle: nil, markerRetired: false),
    ]
    f.apply(.departure(op: .uninstall, state: .lifecycle, sections: sections))
    let note = "The bridge's hidden service reminder stays in “LFCP · Home”; you can delete it."
    XCTAssertTrue(f.text?.contains(note) == true)
    XCTAssertTrue(f.text?.contains("stays in “b3”") == true)
    XCTAssertFalse(f.text?.contains("LFCP · Work") == true)
    f.apply(.departure(op: .uninstall, state: .done, sections: sections))
    XCTAssertTrue(f.text?.contains(note) == true)
    f.appRemovalStarted()
    f.appRemovalFinished()
    XCTAssertTrue(f.text?.hasPrefix("Done. LFCP Bridge was moved to the Trash.") == true)
    XCTAssertTrue(f.text?.contains(note) == true)
    XCTAssertTrue(f.hasPartialOutcome)
    XCTAssertEqual(f.buttons.map(\.title), ["OK"])
    XCTAssertTrue(f.endsTheApp)
  }

  func testFullSuccessHasNoPartialText() {
    let f = DepartureFlow()
    f.ask(.disconnect)
    _ = f.confirm()
    let ok = [DepartureSection(binding: "b1", listTitle: "LFCP · Home", markerRetired: true)]
    f.apply(.departure(op: .disconnect, state: .done, sections: ok))
    XCTAssertEqual(
      f.text, "Done. This Mac was disconnected from Obsidian. Your lists stay in Reminders.")
    XCTAssertFalse(f.hasPartialOutcome)
  }

  func testAMenuChoiceDuringAWaitKeepsTheOperationAndItsButton() {
    let f = DepartureFlow()
    f.ask(.uninstall)
    _ = f.confirm()
    f.apply(.departure(op: .uninstall, state: .lifecycle))
    let before = f.phase
    f.ask(.disconnect)
    XCTAssertEqual(f.phase, before)
    XCTAssertEqual(f.buttons.map(\.title), ["Remove anyway"])
  }

  func testAFailedRemovalEndsTheAppOnOK() {
    let f = DepartureFlow()
    f.appRemovalStarted()
    f.appRemovalFailed()
    XCTAssertEqual(f.buttons.map(\.title), ["OK"])
    XCTAssertTrue(f.endsTheApp)
    let g = DepartureFlow()
    g.ask(.uninstall)
    _ = g.confirm()
    g.sendFailed()
    XCTAssertFalse(g.endsTheApp)
  }
}
