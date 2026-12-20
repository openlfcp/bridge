import XCTest

@testable import BridgeShellCore

final class CheckWindowTests: XCTestCase {
  private func shown(_ over: [String: CheckRow]) -> (lines: [CheckLine], banner: String?) {
    let w = CheckWindow(osVersion: "15.7")
    w.open(autostart: .enabled) { _ in "7" }
    w.apply(.check(id: "7", report: checkReport(over)))
    guard case .shown(let lines, let banner) = w.state else {
      XCTFail("not shown: \(w.state)")
      return ([], nil)
    }
    return (lines, banner)
  }

  func testAllGood() {
    let (lines, banner) = shown([:])
    XCTAssertEqual(lines.map { "\($0.mark.rawValue) \($0.text)" }, [
      "✓ Access to Reminders", "✓ App signature verified", "✓ Sync server reachable",
      "✓ Clock is correct", "✓ macOS 15.7 — checked by us", "✓ Starts at login", "✓ Connected to Obsidian",
    ])
    XCTAssertNil(banner)
  }

  /// Every error state the host reports, injected one at a time.
  func testEveryErrorState() {
    let cases: [(String, String, String, ShellButton.Action?)] = [
      ("tcc", "tcc_denied", "LFCP Bridge needs access to Reminders.", .openSystemSettings),
      ("tcc", "tcc_write_only", "LFCP Bridge needs access to Reminders.", .openSystemSettings),
      ("tcc", "helper_missing", "Part of LFCP Bridge is missing. Download LFCP Bridge again.", nil),
      ("tcc", "helper_crashed", "Reminders isn't responding.", nil),
      ("signature", "no-identity", "The app's signature couldn't be read. Nothing is changed in Reminders until then. Download LFCP Bridge again.", nil),
      ("signature", "nested-cdhash", "Code inside the app doesn't match the copy we checked. Nothing is changed in Reminders until then. Download LFCP Bridge again.", nil),
      ("server", "unreachable", "Can't reach the sync server. Changes are kept and will sync later.", nil),
      ("server", "server_429", "Can't reach the sync server. Changes are kept and will sync later.", nil),
      ("clock", "clock_behind", "This Mac's clock is behind. Set the date and time automatically in System Settings.", nil),
      ("manifest", "uncertified", "macOS 15.7 — not checked by us yet. Nothing is changed in Reminders until then.", nil),
      ("manifest", "withdrawn", "macOS 15.7 — no longer passes our checks. Nothing is changed in Reminders until then.", nil),
      ("manifest", "no-certification-manifest", "macOS 15.7 — our list of checked versions hasn't loaded yet. Nothing is changed in Reminders until then.", nil),
      ("manifest", "no-artifact-manifest", "The app's signed artifact manifest is missing. Nothing is changed in Reminders until then. Download LFCP Bridge again.", nil),
      ("autostart", "requiresApproval", "Allow LFCP Bridge to start at login.", .openLoginItems),
      ("autostart", "notRegistered", "LFCP Bridge doesn't start at login.", nil),
      ("control", "commit_failed", "Couldn't save changes for Obsidian. We'll try again.", nil),
      ("control", "rejected", "Couldn't save changes for Obsidian. We'll try again.", nil),
      ("clock", "probe_failed", "Clock — couldn't check", nil),
    ]
    for (row, code, text, action) in cases {
      let (lines, _) = shown([row: CheckRow(state: .error, code: code)])
      let line = lines[CheckReport.rows.firstIndex(of: row)!]
      XCTAssertEqual(line.mark, .error, code)
      XCTAssertEqual(line.text, text, code)
      XCTAssertEqual(line.button?.action, action, code)
      XCTAssertEqual(lines.filter { $0.mark == .ok }.count, 6, code)
    }
  }

  func testTheSignatureRowNamesTheArtifactSlice() {
    let ok = shown(["signature": CheckRow(state: .ok, artifactSliceId: "c0ffee")]).lines[1]
    XCTAssertEqual(ok.text, "App signature verified (artifact slice c0ffee)")
    let bad = shown(["signature": CheckRow(state: .error, code: "shell-cdhash", artifactSliceId: "c0ffee")]).lines[1]
    XCTAssertEqual(bad.text, "This copy of the app isn't the one we checked. Nothing is changed in Reminders until then."
      + " Download LFCP Bridge again. (artifact slice c0ffee)")
    let none = shown(["signature": CheckRow(state: .unknown, code: "no-artifact-manifest")]).lines[1]
    XCTAssertEqual(none.text, "App signature — can't check without the app's signed artifact manifest")
  }

  func testUnknownRowsAndTheBanner() {
    let (lines, banner) = shown([
      "control": CheckRow(state: .unknown, code: "write_pending"),
      "tcc": CheckRow(state: .unknown, code: "not_running"),
      "manifest": CheckRow(state: .unknown, code: "signature", certTestMode: true),
    ])
    XCTAssertEqual(lines[0].text, "Access to Reminders — not checked yet")
    XCTAssertEqual(lines[4].text, "macOS 15.7 — can't check until the app signature is verified")
    XCTAssertEqual(lines[6].text, "Connected to Obsidian — sending changes…")
    XCTAssertEqual(banner, MenuModel.certTestBanner)
  }

  func testNoHostAFailedReplyAndTryAgain() {
    let w = CheckWindow(osVersion: "15.7")
    w.open(autostart: nil) { _ in nil }
    XCTAssertEqual(w.state, .failed(CheckWindow.noHost))
    XCTAssertEqual(w.buttons.map(\.title), ["Try again", "Export diagnostics…", "Close"])
    var sent: [ShellCommand] = []
    w.open(autostart: .requiresApproval) { sent.append($0); return "9" }
    XCTAssertEqual(sent, [.check(autostart: .requiresApproval)])
    w.apply(.reply(id: "8", ok: false, errorCode: "failed"))
    XCTAssertEqual(w.state, .checking(requestId: "9"))
    w.apply(.reply(id: "9", ok: false, errorCode: "failed"))
    XCTAssertEqual(w.state, .failed(CheckWindow.notAnswered))
    w.open(autostart: nil) { _ in "10" }
    w.hostLost()
    XCTAssertEqual(w.state, .failed(CheckWindow.noHost))
  }
}

final class ExportWindowTests: XCTestCase {
  func testSavedFailedAndTheSuggestedName() {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(identifier: "UTC")!
    XCTAssertEqual(ExportWindow.suggestedName(Date(timeIntervalSince1970: 1_763_164_800), calendar: cal),
                   "LFCP-Bridge-diagnostics-2025-11-15.zip")
    let w = ExportWindow(home: "/Users/a")
    var sent: [ShellCommand] = []
    w.save(to: "/Users/a/Desktop/d.zip") { sent.append($0); return "3" }
    XCTAssertEqual(sent, [.export(path: "/Users/a/Desktop/d.zip")])
    XCTAssertEqual(w.text, "Saving diagnostics…")
    w.apply(.reply(id: "3", ok: true, errorCode: nil))
    XCTAssertEqual(w.text, "Saved to Desktop/d.zip\nIt contains no task names, list names, links or keys. Send it to support yourself.")
    XCTAssertEqual(w.buttons.map(\.action), [.showInFinder, .close])
    w.save(to: "/tmp/d.zip") { _ in "4" }
    w.apply(.reply(id: "4", ok: false, errorCode: "bad_arguments"))
    XCTAssertEqual(w.state, .failed(ExportWindow.failure))
    w.save(to: "/tmp/d.zip") { _ in nil }
    XCTAssertEqual(w.state, .failed(ExportWindow.failure))
  }
}
