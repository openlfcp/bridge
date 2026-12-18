import XCTest

@testable import BridgeShellCore

/// U М1.5 (E17): the screen for a person who comes from 0.5.
final class LegacyNoticeTests: XCTestCase {
  func testNothingUntilTheHostUnbindsTheOldBindings() {
    let n = LegacyNotice()
    XCTAssertFalse(n.isVisible)
    XCTAssertEqual(n.buttons, [])
    n.apply(.callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    n.apply(.status(state: .running, reason: nil, sections: []))
    XCTAssertFalse(n.isVisible)
    XCTAssertNil(n.acknowledge())
  }

  func testTheScreenOfM1Point5() {
    let n = LegacyNotice()
    n.apply(.legacy05(lists: 2))
    XCTAssertTrue(n.isVisible)
    XCTAssertEqual(n.lists, 2)
    XCTAssertEqual(
      n.text,
      "LFCP Bridge 0.6 connects differently.\n"
        + "Your old synced lists stay in Reminders. Connect again in Obsidian and turn sections on.")
    XCTAssertEqual(n.buttons.map(\.title), ["OK"])
    XCTAssertEqual(n.buttons.map(\.action), [.acknowledgeLegacy05])
  }

  func testOKClosesItAndTellsTheHost() {
    let n = LegacyNotice()
    n.apply(.legacy05(lists: 1))
    XCTAssertEqual(n.acknowledge(), .legacyNoticeSeen)
    XCTAssertFalse(n.isVisible)
    XCTAssertEqual(n.buttons, [])
    XCTAssertNil(n.acknowledge())
  }

  /// The host repeats the event at every start until the person has pressed OK.
  func testTheHostShowsItAgainAfterARestart() {
    let n = LegacyNotice()
    n.apply(.legacy05(lists: 3))
    n.apply(.legacy05(lists: 3))
    XCTAssertTrue(n.isVisible)
    XCTAssertEqual(n.lists, 3)
  }
}
