// The system calls of the shell's uninstall steps (BridgeShellCore/Removal.swift) on the real
// system: SMAppService, the supervisor's shutdown, the file manager, Process, the Trash.

import AppKit
import BridgeShellCore
import ServiceManagement

final class AppRemovalSystem: RemovalSystem {
  struct ToolFailed: LocalizedError {
    let executable: String
    let status: Int32
    var errorDescription: String? { "\(executable) exited with \(status)" }
  }

  private let supervisor: HostSupervisor
  private let loginItem: SMAppService

  init(supervisor: HostSupervisor, loginItem: SMAppService) {
    self.supervisor = supervisor
    self.loginItem = loginItem
  }

  func unregisterLoginItem() async throws {
    switch loginItem.status {
    case .notRegistered, .notFound: return
    default: try await loginItem.unregister()
    }
  }

  func shutdownHost() async throws {
    // The supervisor lives on the main queue. It answers at once when no host runs.
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      DispatchQueue.main.async {
        self.supervisor.shutdown(.quit) { _ in done.resume() }
      }
    }
  }

  func deleteDirectory(_ url: URL) async throws {
    guard FileManager.default.fileExists(atPath: url.path) else { return }
    try FileManager.default.removeItem(at: url)
  }

  func run(_ executable: String, _ arguments: [String]) async throws {
    #if LFCP_TEST_HOOKS
      TestHooks.recordRun(executable, arguments)
    #endif
    let p = Process()
    p.executableURL = URL(fileURLWithPath: executable)
    p.arguments = arguments
    try p.run()
    p.waitUntilExit()
    if p.terminationStatus != 0 {
      throw ToolFailed(executable: executable, status: p.terminationStatus)
    }
  }

  func moveToTrash(_ url: URL) async throws {
    try FileManager.default.trashItem(at: url, resultingItemURL: nil)
  }
}
