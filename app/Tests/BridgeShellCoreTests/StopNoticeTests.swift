import XCTest

@testable import BridgeShellCore

final class FakeCertState: CertStateSource {
  var state: String?
  init(_ state: String?) { self.state = state }
  func certState() -> String? { state }
}

final class StopNoticeTests: XCTestCase {
  func testAtOnceThenWeeklyUntilCertified() {
    let cert = FakeCertState("uncertified")
    let clock = FakeScheduler()
    var sent: [TimeInterval] = []
    let n = StopNotice(source: cert, clock: clock, osVersion: "26.3") { _ in sent.append(clock.now()) }
    n.evaluate()
    XCTAssertEqual(sent, [0])
    XCTAssertEqual(n.message, "Syncing to Reminders is paused until we check macOS 26.3. Your reminders stay as they are.")
    // Another cert.state signal within the week does not notify again.
    clock.advance(24 * 3600)
    n.evaluate()
    XCTAssertEqual(sent, [0])
    clock.advance(6 * 24 * 3600)
    XCTAssertEqual(sent, [0, StopNotice.interval])
    clock.advance(StopNotice.interval)
    XCTAssertEqual(sent, [0, StopNotice.interval, 2 * StopNotice.interval])
    cert.state = "certified"
    n.evaluate()
    XCTAssertTrue(clock.pending.isEmpty)
    clock.advance(4 * StopNotice.interval)
    XCTAssertEqual(sent.count, 3)
    // Withdrawn later: at once again.
    cert.state = "withdrawn"
    n.evaluate()
    XCTAssertEqual(sent.count, 4)
  }

  func testAWeekSpansLaunchesAndOnlyTheOSStops() {
    let clock = FakeScheduler()
    clock.time = 10 * 24 * 3600
    var count = 0
    let n = StopNotice(source: FakeCertState("uncertified"), clock: clock, osVersion: "26.3",
                       lastNotifiedAt: clock.time - 3 * 24 * 3600) { _ in count += 1 }
    n.evaluate()
    XCTAssertEqual(count, 0)
    XCTAssertEqual(clock.pending, [TimeInterval(4 * 24 * 3600)])
    let m = StopNotice(source: FakeCertState("mismatch"), clock: clock, osVersion: "26.3") { _ in count += 1 }
    m.evaluate()
    XCTAssertEqual(count, 0)
  }

  func testUnknownKeepsTheWeekAndEveryChangeIsReported() {
    let cert = FakeCertState(nil)
    let clock = FakeScheduler()
    var saved: [TimeInterval?] = []
    let n = StopNotice(source: cert, clock: clock, osVersion: "26.3", lastNotifiedAt: -24 * 3600) { _ in }
    n.onChange = { saved.append($0) }
    n.evaluate()
    XCTAssertEqual(n.lastNotifiedAt, -24 * 3600)
    XCTAssertTrue(clock.pending.isEmpty)
    cert.state = "uncertified"
    n.evaluate()
    XCTAssertTrue(saved.isEmpty)
    clock.advance(6 * 24 * 3600)
    XCTAssertEqual(saved, [TimeInterval(6 * 24 * 3600)])
  }
}
