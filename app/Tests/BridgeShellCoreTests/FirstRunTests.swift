import XCTest

@testable import BridgeShellCore

final class FakeReminderAccess: ReminderAccess {
  var current: ReminderAuthorization
  var answer: Bool?
  var pending: ((Bool) -> Void)?
  var requests = 0
  init(_ current: ReminderAuthorization) { self.current = current }
  func status() -> ReminderAuthorization { current }
  func request(_ completion: @escaping (Bool) -> Void) {
    requests += 1
    pending = completion
  }
  /// The person answers the system dialog.
  func decide(_ allow: Bool) {
    current = allow ? .fullAccess : .denied
    pending?(allow)
    pending = nil
  }
}

final class FirstRunTests: XCTestCase {
  func testWelcomeDeniedSettingsRecheckAppReady() {
    let access = FakeReminderAccess(.notDetermined)
    let f = FirstRun(access: access)
    XCTAssertEqual(f.state, .welcome)
    XCTAssertEqual(f.buttons.map(\.action), [.proceed])
    f.proceed()
    XCTAssertEqual(f.state, .asking)
    access.decide(false)
    XCTAssertEqual(f.state, .denied)
    XCTAssertEqual(f.text, "LFCP Bridge can't work without access to Reminders.")
    XCTAssertEqual(f.buttons.map(\.action), [.openSystemSettings])
    // Back from System Settings, still off: the denial stays.
    f.recheck()
    XCTAssertEqual(f.state, .denied)
    access.current = .fullAccess
    f.recheck()
    XCTAssertEqual(f.state, .granted)
    f.apply(.callback(url: "obsidian://openlfcp-bridge?event=request-ready"))
    XCTAssertEqual(f.state, .granted)
    f.apply(.callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    XCTAssertEqual(f.state, .done)
    XCTAssertEqual(access.requests, 1)
  }

  /// The host's app-ready may come while System Settings is in front, before the re-check.
  func testAppReadyBeforeTheShellSeesTheAccess() {
    let access = FakeReminderAccess(.denied)
    let f = FirstRun(access: access)
    XCTAssertEqual(f.state, .denied)
    access.current = .fullAccess
    f.apply(.callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    XCTAssertEqual(f.state, .denied)
    f.recheck()
    XCTAssertEqual(f.state, .done)

    let asked = FakeReminderAccess(.notDetermined)
    let g = FirstRun(access: asked)
    g.proceed()
    g.apply(.callback(url: "obsidian://openlfcp-bridge?event=app-ready"))
    asked.decide(true)
    XCTAssertEqual(g.state, .done)
  }

  func testAllowedAtOnceAndALaterLaunch() {
    let access = FakeReminderAccess(.notDetermined)
    let f = FirstRun(access: access)
    f.proceed()
    access.decide(true)
    XCTAssertEqual(f.state, .granted)
    XCTAssertEqual(FirstRun(access: FakeReminderAccess(.fullAccess)).state, .granted)
    XCTAssertEqual(FirstRun(access: FakeReminderAccess(.writeOnly)).state, .denied)
  }
}
