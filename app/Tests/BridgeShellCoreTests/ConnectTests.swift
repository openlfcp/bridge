import XCTest

@testable import BridgeShellCore

final class ConnectTests: XCTestCase {
  func testPasteAcceptsOnlyAConnectionLink() {
    let link = "lfcp-bridge://connect?attempt=a&vault=V&c=00&root=11&j=22#link=lfcp%3A%2F%2Fpair"
    XCTAssertEqual(Connect.pasted("  \(link)\n")?.absoluteString, link)
    XCTAssertNil(Connect.pasted(nil))
    XCTAssertNil(Connect.pasted(""))
    XCTAssertNil(Connect.pasted("https://example.org/#link=x"))
    XCTAssertNil(Connect.pasted("lfcp-bridge://connect?attempt=a"))
    XCTAssertNil(Connect.pasted("lfcp-bridge://other?x#link=y"))
  }

  func testOnlyThePluginsCallbacksAreOpened() {
    XCTAssertNotNil(Connect.callback("obsidian://openlfcp-bridge?event=app-ready"))
    XCTAssertNil(Connect.callback("obsidian://open?vault=x"))
    XCTAssertNil(Connect.callback("https://example.org"))
  }

  func testTheCodeWindowsText() {
    XCTAssertEqual(
      Connect.message(state: "code", code: "ABCD-1234", reason: nil),
      "Your code: ABCD-1234. Confirm it in Obsidian.")
    XCTAssertEqual(Connect.message(state: "connected", code: nil, reason: nil), "Connected.")
    XCTAssertEqual(
      Connect.message(state: "failed", code: nil, reason: "already_connected"),
      "This Mac is already connected.")
    XCTAssertNotNil(Connect.message(state: "failed", code: nil, reason: "other_account"))
    XCTAssertNil(Connect.message(state: "code", code: nil, reason: nil))
    XCTAssertNil(Connect.message(state: "later", code: nil, reason: nil))
  }

  func testPairingEventsDoNotChangeTheMenusState() {
    var s = ShellState()
    s.apply(.status(state: .running, reason: nil, sections: []))
    let before = s
    s.apply(.pairing(state: "connected", code: nil, reason: nil))
    s.apply(.callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    XCTAssertEqual(s, before)
  }
}
