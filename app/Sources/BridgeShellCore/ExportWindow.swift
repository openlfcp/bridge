// Export diagnostics… (U «Диагностика», mockups/menubar.md §5, A§11, E-045): the person picks
// where to save, the host writes the zip (`export`), the window says where it is and what it
// holds. The path is shown to the person, never logged.

import Foundation

public final class ExportWindow {
  public enum State: Equatable {
    case closed
    case saving(requestId: String, path: String)
    case saved(path: String)
    case failed(String)
  }

  public private(set) var state: State = .closed
  let home: String

  public init(home: String = NSHomeDirectory()) { self.home = home }

  /// The save panel's suggested name: LFCP-Bridge-diagnostics-2026-11-15.zip (local date).
  public static func suggestedName(_ date: Date, calendar: Calendar = .current) -> String {
    let d = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "LFCP-Bridge-diagnostics-%04d-%02d-%02d.zip", d.year!, d.month!, d.day!)
  }

  public static let failure = "Couldn't save the diagnostics. Try again, or choose another folder."

  /// The path the person chose; `send` is HostSupervisor.send (nil: no host runs).
  public func save(to path: String, send: (ShellCommand) -> String?) {
    guard let id = send(.export(path: path)) else {
      state = .failed(Self.failure)
      return
    }
    state = .saving(requestId: id, path: path)
  }

  public func apply(_ event: HostEvent) {
    guard case .saving(let id, let path) = state, case .reply(let rid?, let ok, _) = event,
      rid == id
    else { return }
    state = ok ? .saved(path: path) : .failed(Self.failure)
  }

  public func hostLost() {
    if case .saving = state { state = .failed(Self.failure) }
  }

  public func close() { state = .closed }

  public var text: String? {
    switch state {
    case .closed: return nil
    case .saving: return "Saving diagnostics…"
    case .saved(let path):
      let shown = path.hasPrefix(home + "/") ? String(path.dropFirst(home.count + 1)) : path
      return "Saved to \(shown)\nIt contains no task names, list names, links or keys."
        + " Send it to support yourself."
    case .failed(let message): return message
    }
  }

  public var buttons: [ShellButton] {
    switch state {
    case .saved: return [ShellButton("Show in Finder", .showInFinder), ShellButton("OK", .close)]
    case .failed: return [ShellButton("OK", .close)]
    case .closed, .saving: return []
    }
  }
}
