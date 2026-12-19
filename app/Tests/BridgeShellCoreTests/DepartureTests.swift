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
    XCTAssertEqual(f.buttons, [])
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
}
