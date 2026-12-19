import XCTest

@testable import BridgeShellCore

final class IPCTests: XCTestCase {
  private func decode(_ line: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]
  }

  func testEveryCommandOfV1() {
    let cases: [(ShellCommand, [String: Any])] = [
      (.pause, ["cmd": "pause"]),
      (.resume, ["cmd": "resume"]),
      (.answer(questionId: "q1", choice: "later"), ["cmd": "answer", "questionId": "q1", "choice": "later"]),
      (.retry(bindingId: "b1"), ["cmd": "retry", "bindingId": "b1"]),
      (.legacyNoticeSeen, ["cmd": "legacyNoticeSeen"]),
      (.check(autostart: nil), ["cmd": "check"]),
      (.check(autostart: .requiresApproval), ["cmd": "check", "autostart": "requiresApproval"]),
      (.export(path: "/Users/x/Desktop/d.zip"), ["cmd": "export", "path": "/Users/x/Desktop/d.zip"]),
      (.remove(bindingId: "b1", ack: true), ["cmd": "remove", "bindingId": "b1", "ack": true]),
      (.depart(op: .uninstall, ack: false, anyway: false), ["cmd": "depart", "op": "uninstall"]),
      (.depart(op: .disconnect, ack: true, anyway: false), ["cmd": "depart", "op": "disconnect", "ack": true]),
      (.depart(op: .uninstall, ack: false, anyway: true), ["cmd": "depart", "op": "uninstall", "anyway": true]),
      (.shutdown(.update), ["cmd": "shutdown", "reason": "update"]),
      (.shutdown(.quit), ["cmd": "shutdown", "reason": "quit"]),
      (.shutdown(.logout), ["cmd": "shutdown", "reason": "logout"]),
      (.openURL("lfcp-bridge://connect#k=s"), ["cmd": "openURL", "url": "lfcp-bridge://connect#k=s"]),
    ]
    for (command, fields) in cases {
      let line = command.line(id: "7")
      XCTAssertFalse(line.contains("\n"))
      let expected = fields.merging(["v": 1, "id": "7"]) { a, _ in a }
      XCTAssertEqual(NSDictionary(dictionary: decode(line)), NSDictionary(dictionary: expected), line)
    }
  }

  func testDepartureEventsAndTheUnresolvedWorkRefusal() {
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"departure","op":"uninstall","state":"lifecycle"}"#),
      .departure(op: .uninstall, state: .lifecycle))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"departure","op":"disconnect","state":"done"}"#),
      .departure(op: .disconnect, state: .done))
    XCTAssertEqual(
      HostEvent.parse(
        #"{"v":1,"type":"departure","op":"uninstall","state":"unresolved","counts":{"effecting":1}}"#),
      .departure(op: .uninstall, state: .unresolved, counts: ["effecting": 1]))
    XCTAssertEqual(
      HostEvent.parse(
        #"{"v":1,"type":"departure","op":"uninstall","state":"done","sections":["#
          + #"{"binding":"b1","listTitle":"LFCP · Home","markerRetired":false,"reason":"no_marker"},"#
          + #"{"binding":"b2","listTitle":null,"markerRetired":true}]}"#),
      .departure(
        op: .uninstall, state: .done,
        sections: [
          DepartureSection(
            binding: "b1", listTitle: "LFCP · Home", markerRetired: false, reason: "no_marker"),
          DepartureSection(binding: "b2", listTitle: nil, markerRetired: true),
        ]))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"departure","op":"later","state":"done"}"#),
      .unknown(type: "departure"))
    XCTAssertEqual(
      HostEvent.parse(
        #"{"v":1,"type":"reply","id":"4","ok":false,"error":{"code":"failed","detail":"unresolved_work","data":{"a":1,"b":1}}}"#),
      .unresolvedWork(id: "4", counts: ["a": 1, "b": 1]))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"reply","id":"5","ok":false,"error":{"code":"failed","detail":"x"}}"#),
      .reply(id: "5", ok: false, errorCode: "failed"))
  }

  func testCodeIdentityLines() {
    let i = CodeIdentity(
      arch: "arm64", valid: false, detail: "a sealed resource is missing", shell: String(repeating: "0c", count: 20),
      nested: [.init(path: "Contents/MacOS/lfcp-reminders-helper", cdhash: String(repeating: "30", count: 20))])
    XCTAssertEqual(
      NSDictionary(dictionary: decode(ShellCommand.codeIdentity(requestId: "c1", .identity(i)).line(id: "9"))),
      NSDictionary(dictionary: [
        "v": 1, "id": "9", "cmd": "codeIdentity", "requestId": "c1", "arch": "arm64", "valid": false,
        "detail": "a sealed resource is missing", "shell": i.shell,
        "nested": [["path": "Contents/MacOS/lfcp-reminders-helper", "cdhash": i.nested[0].cdhash]],
      ]))
    XCTAssertEqual(
      NSDictionary(dictionary: decode(ShellCommand.codeIdentity(requestId: "c2", .failed("no")).line(id: "10"))),
      NSDictionary(dictionary: ["v": 1, "id": "10", "cmd": "codeIdentity", "requestId": "c2", "error": "no"]))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"codeCheck","id":"c1","paths":["Contents/Resources/node/bin/node"]}"#),
      .codeCheck(id: "c1", paths: ["Contents/Resources/node/bin/node"]))
    XCTAssertNil(HostEvent.parse(#"{"v":1,"type":"codeCheck","id":"c1"}"#))
  }

  func testParsesEveryEvent() {
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"hello","version":"0.6.0","pid":12}"#),
      .hello(version: "0.6.0", pid: 12))
    XCTAssertEqual(
      HostEvent.parse(
        #"{"v":1,"type":"status","state":"running","sections":[{"bindingId":"b1","title":"Work","state":"active"}]}"#
      ),
      .status(
        state: .running, reason: nil,
        sections: [SectionStatus(bindingId: "b1", title: "Work", state: "active")]))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"status","state":"unavailable","reason":"start_failed","sections":[]}"#),
      .status(state: .unavailable, reason: "start_failed", sections: []))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"question","questionId":"q","bindingId":"b","kind":"guard_mass_unlink"}"#),
      .question(Question(questionId: "q", bindingId: "b", kind: "guard_mass_unlink")))
    XCTAssertEqual(
      HostEvent.parse(
        #"{"v":1,"type":"question","questionId":"q","bindingId":"b","kind":"guard_mass_unlink","counts":{"unlinked":12},"items":["Milk"],"options":["accept","recreate"],"actor":"Anna","resolved":true}"#
      ),
      .question(
        Question(
          questionId: "q", bindingId: "b", kind: "guard_mass_unlink", counts: ["unlinked": 12],
          items: ["Milk"], options: ["accept", "recreate"], actor: "Anna", resolved: true)))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"needsAttention","bindingId":"b","code":"safe_mode"}"#),
      .needsAttention(bindingId: "b", code: "safe_mode"))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"needsAttention","bindingId":"b","code":null}"#),
      .needsAttention(bindingId: "b", code: nil))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"pairing","state":"code","code":"ABCD-1234"}"#),
      .pairing(state: "code", code: "ABCD-1234", reason: nil))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"pairing","state":"failed","reason":"other_account"}"#),
      .pairing(state: "failed", code: nil, reason: "other_account"))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"callback","url":"obsidian://openlfcp-bridge?event=app-ready"}"#),
      .callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"legacy05","lists":2}"#), .legacy05(lists: 2))
    XCTAssertNil(HostEvent.parse(#"{"v":1,"type":"legacy05"}"#))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"reply","id":"3","ok":true,"result":{"handled":false}}"#),
      .reply(id: "3", ok: true, errorCode: nil))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"reply","id":null,"ok":false,"error":{"code":"bad_line"}}"#),
      .reply(id: nil, ok: false, errorCode: "bad_line"))
  }

  func testCheckReplyRowsWithTheirErrors() {
    let line =
      #"{"v":1,"type":"reply","id":"k","ok":true,"result":{"#
      + #""tcc":{"state":"error","code":"tcc_denied"},"#
      + #""signature":{"state":"error","code":"nested-cdhash","artifactSliceId":"s1"},"#
      + #""server":{"state":"error","code":"server_429"},"#
      + #""clock":{"state":"error","code":"clock_behind"},"#
      + #""manifest":{"state":"error","code":"withdrawn","certState":"withdrawn","certTestMode":false},"#
      + #""autostart":{"state":"unknown","code":"not_checked"},"#
      + #""control":{"state":"ok","at":1765886400000}}}"#
    XCTAssertEqual(
      HostEvent.parse(line),
      .check(
        id: "k",
        report: CheckReport(rows: [
          "tcc": CheckRow(state: .error, code: "tcc_denied"),
          "signature": CheckRow(state: .error, code: "nested-cdhash", artifactSliceId: "s1"),
          "server": CheckRow(state: .error, code: "server_429"),
          "clock": CheckRow(state: .error, code: "clock_behind"),
          "manifest": CheckRow(state: .error, code: "withdrawn", certState: "withdrawn", certTestMode: false),
          "autostart": CheckRow(state: .unknown, code: "not_checked"),
          "control": CheckRow(state: .ok, at: 1_765_886_400_000),
        ])))
    // A reply without every row is a plain reply; a refused check too.
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"reply","id":"k","ok":true,"result":{"tcc":{"state":"ok"}}}"#),
      .reply(id: "k", ok: true, errorCode: nil))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"reply","id":"k","ok":false,"error":{"code":"not_implemented"}}"#),
      .reply(id: "k", ok: false, errorCode: "not_implemented"))
  }

  func testNewerAndBrokenLines() {
    XCTAssertEqual(HostEvent.parse(#"{"v":1,"type":"progress"}"#), .unknown(type: "progress"))
    XCTAssertEqual(
      HostEvent.parse(#"{"v":1,"type":"status","state":"hibernating","sections":[]}"#),
      .unknown(type: "status"))
    XCTAssertNil(HostEvent.parse("not json"))
    XCTAssertNil(HostEvent.parse(#"{"v":2,"type":"hello","version":"x","pid":1}"#))
    XCTAssertNil(HostEvent.parse(#"{"v":true,"type":"hello","version":"x","pid":1}"#))
    XCTAssertNil(HostEvent.parse(#"{"v":1,"type":"hello"}"#))
    XCTAssertNil(HostEvent.parse(#"[1]"#))
  }

  func testLineBufferSplitsAndDropsOverlongLines() {
    var b = LineBuffer()
    XCTAssertEqual(b.push(Data(#"{"a":"#.utf8)).lines, [])
    XCTAssertEqual(b.push(Data("1}\r\n\n{\"b\":2}\n{\"c\"".utf8)).lines, [#"{"a":1}"#, #"{"b":2}"#])
    XCTAssertEqual(b.push(Data(":3}\n".utf8)).lines, [#"{"c":3}"#])
    let r1 = b.push(Data(String(repeating: "x", count: IPC.maxLine + 1).utf8))
    XCTAssertEqual(r1.lines, [])
    XCTAssertEqual(r1.overlong, 1)
    let r2 = b.push(Data("tail of it\n{\"d\":4}\n".utf8))
    XCTAssertEqual(r2.lines, [#"{"d":4}"#])
    XCTAssertEqual(r2.overlong, 0)
  }

  /// The same overlong line, split three ways, is always dropped; the next line always arrives.
  func testTheLimitHoldsHoweverThePipeSplitsALine() {
    let long = "{\"v\":1,\"type\":\"hello\",\"pad\":\"" + String(repeating: "x", count: IPC.maxLine) + "\"}"
    let next = #"{"v":1,"type":"hello","version":"t","pid":1}"#
    let whole = Data((long + "\n" + next + "\n").utf8)
    let cuts = [
      whole.count,  // the long line and its "\n" in one chunk
      IPC.maxLine - 10,  // the buffer just under the limit, then the rest with the "\n"
      IPC.maxLine + 10,  // past the limit without a "\n", then the rest
    ]
    for cut in cuts {
      var b = LineBuffer()
      let r1 = b.push(whole.subdata(in: 0..<cut))
      let r2 = cut < whole.count ? b.push(whole.subdata(in: cut..<whole.count)) : (lines: [String](), overlong: 0)
      XCTAssertEqual(r1.lines + r2.lines, [next], "cut \(cut)")
      XCTAssertEqual(r1.overlong + r2.overlong, 1, "cut \(cut)")
    }
  }

  func testALineOfExactlyTheLimitPasses() {
    var b = LineBuffer()
    let line = String(repeating: "y", count: IPC.maxLine)
    XCTAssertEqual(b.push(Data((line + "\n").utf8)).lines, [line])
  }
}

