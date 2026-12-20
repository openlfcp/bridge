// Updates (A§2.3, PLAN §E-056): Sparkle 2 with Sparkle's own standard user driver. The feed
// (SUFeedURL) and the EdDSA public key (SUPublicEDKey) come from Info.plist; a build without them
// (development) has no updater and the menu's two entries are off.
//
// Installation goes through the host's orderly shutdown, never through a pause: Sparkle ends the
// app with NSApp.terminate, and AppDelegate.applicationShouldTerminate sends shutdown{reason}
// first. This delegate only makes that reason `update`. With automatic updates (the menu's
// "Install updates automatically", Info.plist SUAutomaticallyUpdate) a downloaded update is
// installed at once (immediateInstallationBlock) instead of at the next Quit, and Sparkle asks
// nothing. The write gate (E-051) is not Sparkle's business, but the feed item carries the signed
// artifact manifest of the build it offers (lfcp:artifactManifest, A§9.1): it is kept in the data
// directory (update-manifest.json), so that it outlives the relaunch, and the relaunched app's
// host compares the installed code with it before it turns writes on (write-gate.ts), which
// scripts/app/update-test.sh checks.

import AppKit
import BridgeShellCore
import Sparkle

final class UpdateController: NSObject, SPUUpdaterDelegate {
  private unowned let app: AppDelegate
  private var controller: SPUStandardUpdaterController!
  private(set) var running = false

  /// Both keys present: Sparkle refuses to start (and shows an alert) without them.
  static var configured: Bool {
    let info = Bundle.main
    return info.object(forInfoDictionaryKey: "SUFeedURL") is String
      && info.object(forInfoDictionaryKey: "SUPublicEDKey") is String
  }

  init(_ app: AppDelegate) {
    self.app = app
    super.init()
    controller = SPUStandardUpdaterController(
      startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
  }

  func start() {
    guard Self.configured else {
      app.log.info("updates: no feed or key in Info.plist; off")
      return
    }
    controller.startUpdater()
    running = true
    app.log.info("updates: on, automatic install \(automaticallyInstalls)")
  }

  /// The menu's "Install updates automatically": Sparkle keeps it in the user's defaults, over
  /// Info.plist's SUAutomaticallyUpdate.
  var automaticallyInstalls: Bool {
    get { controller.updater.automaticallyDownloadsUpdates }
    set { controller.updater.automaticallyDownloadsUpdates = newValue }
  }

  func checkForUpdates() { controller.checkForUpdates(nil) }

  /// A check as the scheduled one does it: silent when updates install automatically.
  func checkInBackground() { controller.updater.checkForUpdatesInBackground() }

  // MARK: SPUUpdaterDelegate

  func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    app.log.info("updates: found \(item.displayVersionString) (\(item.versionString))")
    keepFeedManifest(of: item)
  }

  /// The item's artifact manifest, as the host reads it (FEED_MANIFEST_FILE in write-gate.ts).
  /// Sparkle may key a foreign-namespace element with or without its prefix.
  private func keepFeedManifest(of item: SUAppcastItem) {
    let properties = item.propertiesDictionary
    let text = (properties["lfcp:artifactManifest"] ?? properties["artifactManifest"]) as? String
    let file = RemovalPaths.dataDirectory(
      environment: ProcessInfo.processInfo.environment,
      home: FileManager.default.homeDirectoryForCurrentUser,
      bundleId: Bundle.main.bundleIdentifier ?? "org.openlfcp.bridge"
    ).appendingPathComponent("update-manifest.json")
    do {
      guard let text, !text.isEmpty else {
        try? FileManager.default.removeItem(at: file)
        app.log.info("updates: the item carries no artifact manifest")
        return
      }
      try FileManager.default.createDirectory(
        at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try text.write(to: file, atomically: true, encoding: .utf8)
      app.log.info("updates: kept the item's artifact manifest")
    } catch {
      app.log.info("updates: could not keep the item's artifact manifest: \(error)")
    }
  }

  func updater(
    _ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
    immediateInstallationBlock immediateInstallHandler: @escaping () -> Void
  ) -> Bool {
    app.log.info("updates: installing \(item.versionString) now (shutdown update)")
    app.terminateReason = .update
    immediateInstallHandler()
    return true
  }

  /// Also the path of "Check for Updates…" and Install: the same reason.
  func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
    app.terminateReason = .update
  }

  func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
    app.log.info("updates: aborted: \((error as NSError).localizedDescription)")
  }
}
