import XCTest

@testable import BridgeShellCore

/// Records the system calls of the removal; `failing` makes one step throw.
final class FakeRemovalSystem: RemovalSystem {
  struct Boom: Error {}
  var calls: [String] = []
  var failing: Set<String> = []

  private func record(_ call: String) throws {
    if failing.contains(call) { throw Boom() }
    calls.append(call)
  }
  func unregisterLoginItem() async throws { try record("unregister") }
  func shutdownHost() async throws { try record("shutdown") }
  func deleteDirectory(_ url: URL) async throws { try record("delete \(url.path)") }
  func run(_ executable: String, _ arguments: [String]) async throws {
    try record("run \(executable) \(arguments.joined(separator: " "))")
  }
  func moveToTrash(_ url: URL) async throws { try record("trash \(url.path)") }
}

final class MemoryMarker: RemovalMarker {
  var isSet = false
  var done: Set<RemovalStep> = []
  func begin() { isSet = true }
  func markDone(_ step: RemovalStep) { done.insert(step) }
  func clear() {
    isSet = false
    done = []
  }
}

final class RemovalTests: XCTestCase {
  let data = URL(fileURLWithPath: "/Users/x/Library/Application Support/org.openlfcp.bridge")
  let app = URL(fileURLWithPath: "/Applications/LFCP Bridge.app")

  private func runner(_ system: FakeRemovalSystem, _ marker: MemoryMarker) -> RemovalRunner {
    RemovalRunner(
      system: system, marker: marker, bundleId: "org.openlfcp.bridge", dataDirectory: data,
      appURL: app, log: RecordingLog())
  }

  private let all = [
    "unregister", "shutdown", "delete /Users/x/Library/Application Support/org.openlfcp.bridge",
    "run /usr/bin/tccutil reset Reminders org.openlfcp.bridge", "trash /Applications/LFCP Bridge.app",
  ]

  func testTheStepsRunInOrderThroughTheSystemLayer() async {
    let system = FakeRemovalSystem()
    let marker = MemoryMarker()
    let outcome = await runner(system, marker).start()
    XCTAssertEqual(outcome, .finished)
    XCTAssertEqual(system.calls, all)
    XCTAssertFalse(marker.isSet, "the marker goes with the last step")
  }

  func testAnInterruptedRemovalResumesAtTheNextLaunch() async {
    let system = FakeRemovalSystem()
    let marker = MemoryMarker()
    // The first launch: the data is gone, the tccutil call fails (or the app is killed there).
    system.failing = ["run /usr/bin/tccutil reset Reminders org.openlfcp.bridge"]
    let first = await runner(system, marker).start()
    guard case .failed(let step, _) = first else { return XCTFail("\(first)") }
    XCTAssertEqual(step, .resetRemindersAccess)
    XCTAssertTrue(marker.isSet)
    XCTAssertEqual(marker.done, [.unregisterLoginItem, .shutdownHost, .deleteData])
    XCTAssertEqual(system.calls, Array(all.prefix(3)))

    // The next launch finds the marker and does only what is left.
    let next = FakeRemovalSystem()
    let again = runner(next, marker)
    XCTAssertTrue(again.isInterrupted)
    let outcome = await again.run()
    XCTAssertEqual(outcome, .finished)
    XCTAssertEqual(Array(next.calls), Array(all.suffix(2)))
    XCTAssertFalse(marker.isSet)
  }

  func testNoMarkerNothingToResume() {
    XCTAssertFalse(runner(FakeRemovalSystem(), MemoryMarker()).isInterrupted)
  }

  func testTheMarkerLivesInUserDefaults() {
    let suite = "removal-marker-test"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let m = DefaultsRemovalMarker(defaults)
    XCTAssertFalse(m.isSet)
    m.begin()
    m.markDone(.shutdownHost)
    let other = DefaultsRemovalMarker(defaults)
    XCTAssertTrue(other.isSet)
    XCTAssertEqual(other.done, [.shutdownHost])
    other.begin()  // a second begin keeps what is done
    XCTAssertEqual(other.done, [.shutdownHost])
    other.clear()
    XCTAssertFalse(m.isSet)
    XCTAssertEqual(m.done, [])
  }

  func testTheDataDirectory() {
    let home = URL(fileURLWithPath: "/Users/x")
    XCTAssertEqual(
      RemovalPaths.dataDirectory(environment: [:], home: home, bundleId: "org.openlfcp.bridge").path,
      "/Users/x/Library/Application Support/org.openlfcp.bridge")
    XCTAssertEqual(
      RemovalPaths.dataDirectory(
        environment: ["LFCP_BRIDGE_HOME": "/tmp/h"], home: home, bundleId: "b").path, "/tmp/h")
  }
}
