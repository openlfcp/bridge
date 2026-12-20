import XCTest

@testable import BridgeShellCore

/// The E-035 entry point, recorded.
final class FakeDeparture: DepartureEntry {
  var asked: [DepartOp] = []
  func ask(_ op: DepartOp) { asked.append(op) }
}

/// U М2 (PLAN §E-008d): Disconnect from Obsidian… and Uninstall… call E-035.
final class MenuDepartureTests: XCTestCase {
  let allActions: [MenuAction] = [
    .pause, .resume, .pasteLink, .check, .exportDiagnostics, .toggleAutoUpdate,
    .toggleStartAtLogin, .openLoginItems, .checkForUpdates, .disconnect, .uninstall, .quit,
  ]

  func menu() -> [MenuItem] {
    var s = ShellState()
    s.apply(.status(state: .running, reason: nil, sections: []))
    return MenuModel.items(s)
  }

  /// The entry's own action, as the app's menu item carries it.
  func action(_ title: String) throws -> MenuAction {
    let item = try XCTUnwrap(menu().first { $0.title == title }, "no “\(title)” in the menu")
    XCTAssertTrue(item.enabled, title)
    return try XCTUnwrap(item.action, title)
  }

  func testDisconnectEntryCallsTheE035EntryPoint() throws {
    let fake = FakeDeparture()
    XCTAssertTrue(MenuModel.route(try action("Disconnect from Obsidian…"), to: fake))
    XCTAssertEqual(fake.asked, [.disconnect])
  }

  func testUninstallEntryCallsTheE035EntryPoint() throws {
    let fake = FakeDeparture()
    XCTAssertTrue(MenuModel.route(try action("Uninstall…"), to: fake))
    XCTAssertEqual(fake.asked, [.uninstall])
  }

  func testNoOtherActionReachesIt() {
    let fake = FakeDeparture()
    for a in allActions where a != .disconnect && a != .uninstall {
      XCTAssertFalse(MenuModel.route(a, to: fake), a.rawValue)
      XCTAssertNil(MenuModel.departure(a), a.rawValue)
    }
    XCTAssertEqual(fake.asked, [])
  }

  /// The confirmation each entry opens is U М4's (en), from the E-035 flow.
  func testEntriesOpenTheConfirmationOfU() throws {
    let disconnect = DepartureFlow()
    MenuModel.route(try action("Disconnect from Obsidian…"), to: disconnect)
    XCTAssertEqual(
      disconnect.text,
      "Disconnect this Mac from Obsidian? Your lists stay.\n"
        + "You can connect again later (also to another account).")
    XCTAssertEqual(disconnect.buttons.map(\.title), ["Cancel", "Disconnect"])

    let uninstall = DepartureFlow()
    MenuModel.route(try action("Uninstall…"), to: uninstall)
    XCTAssertEqual(
      uninstall.text,
      "Stop syncing and remove LFCP Bridge?\nYour lists in Reminders stay.\n"
        + "Obsidian will finish disconnecting this Mac the next time it's open on a computer "
        + "where you manage devices.")
    XCTAssertEqual(uninstall.buttons.map(\.title), ["Cancel", "Uninstall"])
  }

  /// L2 smoke: Disconnect from the menu runs the E-035 flow against a fake host, wired as the app
  /// wires it (host events into the flow, the flow's command through the supervisor).
  func testDisconnectFromTheMenuRunsTheE035FlowAgainstAFakeHost() throws {
    let launcher = FakeLauncher()
    let supervisor = HostSupervisor(launcher: launcher, scheduler: FakeScheduler(), log: RecordingLog())
    let flow = DepartureFlow()
    var hostDone: [DepartOp] = []
    flow.onHostDone = { hostDone.append($0) }
    supervisor.onEvent = { flow.apply($0) }
    supervisor.start()
    let host = launcher.last
    host.emit(#"{"v":1,"type":"status","state":"running","sections":[]}"#)

    XCTAssertTrue(MenuModel.route(try action("Disconnect from Obsidian…"), to: flow))
    XCTAssertEqual(flow.phase, .confirming(.disconnect))
    let command = try XCTUnwrap(flow.confirm())
    let id = try XCTUnwrap(supervisor.send(command))
    let sent = try XCTUnwrap(host.commands.last)
    XCTAssertEqual(sent["cmd"] as? String, "depart")
    XCTAssertEqual(sent["op"] as? String, "disconnect")
    XCTAssertNil(sent["ack"])
    XCTAssertNil(sent["anyway"])

    host.emit(#"{"v":1,"type":"reply","id":"\#(id)","ok":true}"#)
    host.emit(#"{"v":1,"type":"departure","op":"disconnect","state":"removing"}"#)
    XCTAssertEqual(flow.phase, .running(.disconnect, .removing))
    host.emit(#"{"v":1,"type":"departure","op":"disconnect","state":"lifecycle"}"#)
    XCTAssertTrue(flow.text?.contains("Waiting for the sync server…") == true)
    host.emit(#"{"v":1,"type":"departure","op":"disconnect","state":"done"}"#)

    XCTAssertEqual(flow.phase, .finished(.disconnect))
    XCTAssertEqual(
      flow.text, "Done. This Mac was disconnected from Obsidian. Your lists stay in Reminders.")
    XCTAssertEqual(hostDone, [.disconnect])
    // A disconnect leaves the app and its host running.
    XCTAssertFalse(flow.endsTheApp)
    XCTAssertEqual(host.terminated, 0)
    XCTAssertEqual(launcher.hosts.count, 1)
  }
}
