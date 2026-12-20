// The L5 smoke's hooks (scripts/app/smoke.sh). Compiled only with -DLFCP_TEST_HOOKS: a release
// build has none of this (E-005 checks for the symbols).
//
// The smoke creates a file in <logs>/test-hooks/; the app polls the directory, removes the file
// and acts:
//   report           write <logs>/test-hooks/report.json (status item, host, URLs, login item)
//   pause, resume    the menu's Pause syncing / Resume syncing
//   shutdown-update  quit with shutdown{reason:update}, as Sparkle's install will (E-056)
//   check-updates    a background check, as the scheduled one (scripts/app/update-test.sh)
//   helper-status    app → node → helper `status` (the TCC chain of S-1): helper-status.json
//   uninstall        Uninstall… and its [Uninstall] button (scripts/app/uninstall-test.sh)
//   remove-anyway    the window's [Remove anyway] (no plugin is present in CI)
// The removal's external tool calls (tccutil) are appended to <logs>/test-hooks/removal-run.log
// (TestHooks.recordRun) before they run.
// A fake-host.mjs put there before the start replaces the host (scripts/app/ax-test.sh).

#if LFCP_TEST_HOOKS
  import AppKit
  import BridgeShellCore

  enum TestHooks {
    static var timer: Timer?

    static func directory(_ d: AppDelegate) -> URL {
      d.logs.appendingPathComponent("test-hooks", isDirectory: true)
    }

    /// node <logs>/test-hooks/fake-host.mjs instead of bridge.mjs, when the test put it there.
    static func host(_ d: AppDelegate, _ config: ProcessHostLauncher.Config)
      -> ProcessHostLauncher.Config
    {
      let fake = directory(d).appendingPathComponent("fake-host.mjs")
      guard FileManager.default.fileExists(atPath: fake.path) else { return config }
      var c = config
      c.arguments = [fake.path]
      return c
    }

    static func start(_ d: AppDelegate) {
      let dir = directory(d)
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let t = Timer(timeInterval: 0.5, repeats: true) { _ in poll(d, dir) }
      RunLoop.main.add(t, forMode: .common)
      timer = t
      // Over 15 bytes, so a C string in the binary (scripts/app/check-no-test-hooks.sh).
      d.log.info("test hooks: on (L5 smoke build)")
    }

    /// One line per external tool the removal runs: «<executable> <arguments>».
    static func recordRun(_ executable: String, _ arguments: [String]) {
      let dir = logsDirectory().appendingPathComponent("test-hooks", isDirectory: true)
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let file = dir.appendingPathComponent("removal-run.log")
      let line = Data(([executable] + arguments).joined(separator: " ").appending("\n").utf8)
      if let handle = try? FileHandle(forWritingTo: file) {
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: line)
      } else {
        try? line.write(to: file)
      }
    }

    static func poll(_ d: AppDelegate, _ dir: URL) {
      for name in [
        "report", "pause", "resume", "shutdown-update", "uninstall", "remove-anyway",
        "check-updates", "helper-status",
      ] {
        let file = dir.appendingPathComponent(name)
        guard FileManager.default.fileExists(atPath: file.path) else { continue }
        try? FileManager.default.removeItem(at: file)
        d.log.info("test hook: \(name)")
        switch name {
        case "report": report(d)
        case "pause": d.perform(.pause)
        case "resume": d.perform(.resume)
        case "uninstall":
          d.perform(.uninstall)
          d.press(.departureConfirm, from: d.departPanel)
        case "remove-anyway": d.press(.departureRemoveAnyway, from: d.departPanel)
        case "check-updates": d.updates.checkInBackground()
        case "helper-status": helperStatus(d)
        default:
          d.terminateReason = .update
          NSApp.terminate(nil)
        }
      }
    }

    /// The helper's `status` through node, both children of this app: TCC attributes the access to
    /// the app (A§2.2). The answer, a JSON line, goes to helper-status.json.
    static func helperStatus(_ d: AppDelegate) {
      let c = Bundle.main.bundleURL.appendingPathComponent("Contents")
      let p = Process()
      p.executableURL = c.appendingPathComponent("Resources/node/bin/node")
      p.arguments = [
        "-e",
        "process.stdout.write(require('child_process').execFileSync(process.argv[1], ['status'], {encoding: 'utf8'}))",
        c.appendingPathComponent("MacOS/lfcp-reminders-helper").path,
      ]
      let pipe = Pipe()
      p.standardOutput = pipe
      do { try p.run() } catch { return d.log.info("test hook: helper-status: \(error)") }
      DispatchQueue.global().async {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        try? data.write(
          to: directory(d).appendingPathComponent("helper-status.json"), options: .atomic)
      }
    }

    static func report(_ d: AppDelegate) {
      let item = d.statusItem
      let window = item?.button?.window
      let phase: String
      switch d.supervisor.phase {
      case .idle: phase = "idle"
      case .running: phase = "running"
      case .backingOff: phase = "backingOff"
      case .shuttingDown: phase = "shuttingDown"
      case .stopped: phase = "stopped"
      }
      var o: [String: Any] = [
        "pid": Int(getpid()),
        "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
        "updates": [
          "running": d.updates.running, "automatic": d.updates.automaticallyInstalls,
        ] as [String: Bool],
        "statusItem": [
          "exists": item != nil,
          "visible": item?.isVisible ?? false,
          "hasImage": item?.button?.image != nil,
          "hasWindow": window != nil,
          "width": Double(window?.frame.width ?? 0),
        ] as [String: Any],
        "menu": MenuModel.items(d.state).filter { !$0.isSeparator }.map { $0.title },
        "icon": MenuModel.icon(d.state).rawValue,
        "host": [
          "phase": phase,
          "pid": d.supervisor.hostPid.map { Int($0) } ?? 0,
          "launches": d.supervisor.launches,
          "hello": d.helloVersion ?? "",
          "state": d.state.host?.rawValue ?? "",
          "reason": d.state.hostReason ?? "",
        ] as [String: Any],
        "replies": ["ok": d.replies.ok, "failed": d.replies.failed] as [String: Int],
        "codeChecks": d.codeChecks,
        "urls": ["forwarded": d.handoff.forwarded, "waiting": d.handoff.waiting] as [String: Int],
        "loginItem": d.loginItemState().rawValue,
      ]
      if let exit = d.hostExit {
        o["shutdown"] = [
          "reason": d.terminateReason.rawValue,
          "hostExit": exit.map { Int($0) as Any } ?? NSNull(),
        ] as [String: Any]
      }
      guard
        let data = try? JSONSerialization.data(
          withJSONObject: o, options: [.prettyPrinted, .sortedKeys])
      else { return }
      try? data.write(to: directory(d).appendingPathComponent("report.json"), options: .atomic)
    }
  }
#endif
