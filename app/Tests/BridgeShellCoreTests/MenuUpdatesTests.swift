import XCTest

@testable import BridgeShellCore

/// U М2 (PLAN §E-056): the two update entries work when Sparkle runs and are off when it does not.
final class MenuUpdatesTests: XCTestCase {
  func entries(autoUpdate: Bool = true, updatesAvailable: Bool = true) -> [MenuItem] {
    var s = ShellState()
    s.apply(.status(state: .running, reason: nil, sections: []))
    let items = MenuModel.items(s, autoUpdate: autoUpdate, updatesAvailable: updatesAvailable)
    // "Install updates automatically" is in the Settings submenu.
    var all: [MenuItem] = []
    for item in items {
      all.append(item)
      all.append(contentsOf: item.children)
    }
    let wanted: Set<MenuAction> = [.toggleAutoUpdate, .checkForUpdates]
    return all.filter { item in
      guard let action = item.action else { return false }
      return wanted.contains(action)
    }
  }

  func testBothEntriesWorkWhenSparkleRuns() {
    let items = entries()
    XCTAssertEqual(items.map(\.title), ["Install updates automatically", "Check for Updates…"])
    XCTAssertTrue(items.allSatisfy(\.enabled))
  }

  func testBothEntriesAreOffWithoutSparkle() {
    let items = entries(updatesAvailable: false)
    XCTAssertEqual(items.count, 2)
    XCTAssertTrue(items.allSatisfy { !$0.enabled })
  }

  func testTheToggleShowsTheCurrentChoice() {
    XCTAssertEqual(entries(autoUpdate: true).first?.checked, true)
    XCTAssertEqual(entries(autoUpdate: false).first?.checked, false)
  }
}
