// The shell's part of Uninstall (A§6.3, E-035): after the host reports the departure `done` — the
// removal from Reminders, the lifecycle record in every `C`, STOP — the shell unregisters its login
// item, shuts the host down, deletes the data directory, resets the Reminders access with
// `tccutil` and moves the app to the Trash. The system calls sit behind `RemovalSystem`, so the
// tests see the order and the calls; the marker lives outside the data directory (UserDefaults) so
// that an interrupted removal goes on at the next launch.

import Foundation

public enum RemovalStep: String, CaseIterable, Sendable {
  case unregisterLoginItem, shutdownHost, deleteData, resetRemindersAccess, moveToTrash
}

/// What the removal does to the system; the app implements it, the tests record it.
public protocol RemovalSystem: AnyObject {
  /// SMAppService.unregister (already unregistered is fine).
  func unregisterLoginItem() async throws
  /// shutdown{quit} to the host and the wait for its exit (nothing running is fine).
  func shutdownHost() async throws
  func deleteDirectory(_ url: URL) async throws
  /// Runs an executable with arguments; throws when it fails.
  func run(_ executable: String, _ arguments: [String]) async throws
  func moveToTrash(_ url: URL) async throws
}

/// The interrupted-removal marker and the steps already done. Not in the data directory: that is
/// one of the things the removal deletes.
public protocol RemovalMarker: AnyObject {
  var isSet: Bool { get }
  var done: Set<RemovalStep> { get }
  func begin()
  func markDone(_ step: RemovalStep)
  func clear()
}

public final class DefaultsRemovalMarker: RemovalMarker {
  public static let pendingKey = "removalPending"
  public static let doneKey = "removalDone"
  private let defaults: UserDefaults

  public init(_ defaults: UserDefaults = .standard) { self.defaults = defaults }

  public var isSet: Bool { defaults.bool(forKey: Self.pendingKey) }
  public var done: Set<RemovalStep> {
    Set((defaults.stringArray(forKey: Self.doneKey) ?? []).compactMap(RemovalStep.init(rawValue:)))
  }
  public func begin() {
    guard !isSet else { return }
    defaults.set([String](), forKey: Self.doneKey)
    defaults.set(true, forKey: Self.pendingKey)
  }
  public func markDone(_ step: RemovalStep) {
    defaults.set(Array(done.union([step])).map(\.rawValue).sorted(), forKey: Self.doneKey)
  }
  public func clear() {
    defaults.removeObject(forKey: Self.pendingKey)
    defaults.removeObject(forKey: Self.doneKey)
  }
}

public enum RemovalPaths {
  /// The host's data directory (packages/host/src/config.ts): LFCP_BRIDGE_HOME or
  /// ~/Library/Application Support/<bundle id>.
  public static func dataDirectory(
    environment: [String: String], home: URL, bundleId: String
  ) -> URL {
    if let dir = environment["LFCP_BRIDGE_HOME"], !dir.isEmpty {
      return URL(fileURLWithPath: dir, isDirectory: true)
    }
    return home.appendingPathComponent("Library/Application Support/\(bundleId)", isDirectory: true)
  }
}

public final class RemovalRunner {
  public enum Outcome: Equatable {
    case finished
    /// A step failed: the marker stays and the next launch goes on from it.
    case failed(RemovalStep, String)
  }

  public static let tccutil = "/usr/bin/tccutil"

  private let system: RemovalSystem
  private let marker: RemovalMarker
  private let bundleId: String
  private let dataDirectory: URL
  private let appURL: URL
  private let log: ShellLog

  public init(
    system: RemovalSystem, marker: RemovalMarker, bundleId: String, dataDirectory: URL,
    appURL: URL, log: ShellLog
  ) {
    self.system = system
    self.marker = marker
    self.bundleId = bundleId
    self.dataDirectory = dataDirectory
    self.appURL = appURL
    self.log = log
  }

  /// An earlier launch began a removal and did not end it.
  public var isInterrupted: Bool { marker.isSet }

  /// Sets the marker (the host reported the departure done) and runs the steps.
  public func start() async -> Outcome {
    marker.begin()
    return await run()
  }

  /// Runs the steps not yet done, in order; the marker is cleared at the end.
  public func run() async -> Outcome {
    for step in RemovalStep.allCases where !marker.done.contains(step) {
      do {
        try await perform(step)
      } catch {
        log.info("removal: \(step.rawValue) failed: \(error.localizedDescription)")
        return .failed(step, error.localizedDescription)
      }
      marker.markDone(step)
      log.info("removal: \(step.rawValue) done")
    }
    marker.clear()
    return .finished
  }

  private func perform(_ step: RemovalStep) async throws {
    switch step {
    case .unregisterLoginItem: try await system.unregisterLoginItem()
    case .shutdownHost: try await system.shutdownHost()
    case .deleteData: try await system.deleteDirectory(dataDirectory)
    case .resetRemindersAccess: try await system.run(Self.tccutil, ["reset", "Reminders", bundleId])
    case .moveToTrash: try await system.moveToTrash(appURL)
    }
  }
}
