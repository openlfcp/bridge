// The shell's main process (A§1, A§2.3): the status item and its menu (section rows, question
// cards), the Check, Export diagnostics and first-run windows, the stop notice, the host under the
// supervisor, SMAppService.agent, lfcp-bridge:// and the shutdown reasons (quit, logout; update
// goes through Sparkle, Updater.swift).

import AppKit
import BridgeShellCore
import ServiceManagement
import UniformTypeIdentifiers

let agentPlist = "org.openlfcp.bridge.agent.plist"

/// ~/Library/Logs/org.openlfcp.bridge (LFCP_BRIDGE_LOGS overrides, as for the host).
func logsDirectory() -> URL {
  if let dir = ProcessInfo.processInfo.environment["LFCP_BRIDGE_LOGS"] {
    return URL(fileURLWithPath: dir, isDirectory: true)
  }
  return FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/org.openlfcp.bridge", isDirectory: true)
}

final class FileLog: ShellLog {
  private let url: URL
  private let formatter = ISO8601DateFormatter()

  init(_ url: URL) {
    self.url = url
    try? FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
  }

  func info(_ message: String) {
    let data = Data("\(formatter.string(from: Date())) \(message)\n".utf8)
    if let h = try? FileHandle(forWritingTo: url) {
      _ = try? h.seekToEnd()
      try? h.write(contentsOf: data)
      try? h.close()
    } else {
      FileManager.default.createFile(
        atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600])
    }
  }
}

/// A card's or a row's button on its NSMenuItem.
final class ButtonBox: NSObject {
  let action: ShellButton.Action
  init(_ action: ShellButton.Action) { self.action = action }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, CertStateSource {
  let logs = logsDirectory()
  lazy var log = FileLog(logs.appendingPathComponent("shell.log"))
  var supervisor: HostSupervisor!
  var handoff: URLHandoff!
  var statusItem: NSStatusItem?
  var state = ShellState()
  var helloVersion: String?
  var replies = (ok: 0, failed: 0)
  /// The write gate's code checks answered (codeIdentity sent; the L5 smoke reads it).
  var codeChecks = 0
  /// Why the app is quitting: the host's shutdown reason.
  var terminateReason: ShutdownReason = .quit
  /// Set when the host has ended at termination (the L5 smoke reads it).
  var hostExit: Int32??
  let loginItem = SMAppService.agent(plistName: agentPlist)
  let codeWindow = PanelWindow(title: "LFCP Bridge", id: "code")
  let checkPanel = PanelWindow(title: "Check", id: "check")
  let exportPanel = PanelWindow(title: "Export diagnostics", id: "export")
  let firstRunPanel = PanelWindow(title: "Welcome to LFCP Bridge", id: "first-run")
  let legacyPanel = PanelWindow(title: "LFCP Bridge", id: "legacy-05")
  let legacyNotice = LegacyNotice()
  let departPanel = PanelWindow(title: "LFCP Bridge", id: "departure")
  let departure = DepartureFlow()
  var removal: RemovalRunner!
  private var shownDeparture = DepartureFlow.Phase.idle
  let osVersion: String = {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\(v.majorVersion).\(v.minorVersion)"
  }()
  lazy var check = CheckWindow(osVersion: osVersion)
  let export = ExportWindow()
  let reminders = EventKitAccess()
  var firstRun: FirstRun?
  var stopNotice: StopNotice?
  var updates: UpdateController!
  /// cert.state from the last check report's manifest row: Check's or the hourly hidden one.
  var lastCertState: String?
  var certProbe: Timer?
  private var shownCheck = CheckWindow.State.closed
  private var shownExport = ExportWindow.State.closed

  func applicationWillFinishLaunching(_ notification: Notification) {
    var config = ProcessHostLauncher.Config.bundled(
      bundle: Bundle.main.bundleURL, inherited: ProcessInfo.processInfo.environment,
      stderrPath: logs.appendingPathComponent("host.log").path)
    #if LFCP_TEST_HOOKS
      config = TestHooks.host(self, config)
    #endif
    let launcher = ProcessHostLauncher(config)
    supervisor = HostSupervisor(launcher: launcher, scheduler: MainQueueScheduler(), log: log)
    // URLs can come before didFinishLaunching: they wait in the handoff until the host runs.
    handoff = URLHandoff(send: { [weak self] in self?.supervisor.send($0) }, log: log)
    removal = RemovalRunner(
      system: AppRemovalSystem(supervisor: supervisor, loginItem: loginItem),
      marker: DefaultsRemovalMarker(), bundleId: Bundle.main.bundleIdentifier ?? "org.openlfcp.bridge",
      dataDirectory: RemovalPaths.dataDirectory(
        environment: ProcessInfo.processInfo.environment,
        home: FileManager.default.homeDirectoryForCurrentUser,
        bundleId: Bundle.main.bundleIdentifier ?? "org.openlfcp.bridge"),
      appURL: Bundle.main.bundleURL, log: log)
    supervisor.onEvent = { [weak self] in self?.hostEvent($0) }
    supervisor.onPhase = { [weak self] in self?.hostPhase($0) }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    if let other = olderInstance() {
      // Opened while running (Finder, or SMAppService's RunAtLoad after register): one is enough.
      // Exit 0, so that the agent's KeepAlive {SuccessfulExit:false} does not start us again.
      log.info("shell: already running (pid \(other)); exiting")
      exit(0)
    }
    departPanel.onPress = { [weak self] in self?.press($0, from: self?.departPanel) }
    if removal.isInterrupted {
      // An uninstall was cut short (a crash, a power loss): finish it, start nothing else.
      log.info("shell: an interrupted removal; continuing")
      runRemoval(resume: true)
      return
    }
    departure.onHostDone = { [weak self] op in
      if op == .uninstall { self?.runRemoval(resume: false) }
    }
    log.info("shell: started \(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?")")
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    menu.autoenablesItems = false
    menu.delegate = self
    item.menu = menu
    statusItem = item
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(willPowerOff(_:)), name: NSWorkspace.willPowerOffNotification,
      object: nil)
    setUpLoginItem()
    refresh()
    supervisor.start()
    updates = UpdateController(self)
    updates.start()
    checkPanel.onPress = { [weak self] in self?.press($0, from: self?.checkPanel) }
    exportPanel.onPress = { [weak self] in self?.press($0, from: self?.exportPanel) }
    firstRunPanel.onPress = { [weak self] in self?.press($0, from: self?.firstRunPanel) }
    legacyPanel.onPress = { [weak self] in self?.press($0, from: self?.legacyPanel) }
    reminders.onAnswer = { [weak self] in self?.showFirstRun() }
    let run = FirstRun(access: reminders)
    firstRun = run
    // A later launch with access already granted shows nothing.
    if run.state != .granted && run.state != .done { showFirstRun() }
    let notice = StopNotice(
      source: self, clock: WallClock(), osVersion: osVersion,
      lastNotifiedAt: UserDefaults.standard.object(forKey: "stopNotifiedAt") as? Double,
      notify: postNotification)
    notice.onChange = { UserDefaults.standard.set($0, forKey: "stopNotifiedAt") }
    stopNotice = notice
    // The stop notice must not wait for someone to open Check (A§9.3a): ask the host hourly.
    certProbe = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { [weak self] _ in
      self?.probeCertState()
    }
    #if LFCP_TEST_HOOKS
      TestHooks.start(self)
    #endif
  }

  func application(_ application: NSApplication, open urls: [URL]) {
    handoff.open(urls)
  }

  /// Back from System Settings: the first run looks at the access again.
  func applicationDidBecomeActive(_ notification: Notification) { recheckFirstRun() }

  /// Opened again (Finder, Launchpad) while running: the same re-check, and a first run that
  /// was closed before access comes back.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    recheckFirstRun(reopen: true)
    return true
  }

  private func recheckFirstRun(reopen: Bool = false) {
    guard let run = firstRun else { return }
    let pending = run.state != .granted && run.state != .done
    guard firstRunPanel.isOpen || (reopen && pending) else { return }
    run.recheck()
    showFirstRun()
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let supervisor, supervisor.phase != .stopped else { return .terminateNow }
    let reason = terminateReason
    supervisor.shutdown(reason) { [weak self] status in
      guard let self else { return }
      self.hostExit = .some(status)
      self.log.info("shell: host ended (\(status.map(String.init) ?? "none")); quitting (\(reason.rawValue))")
      #if LFCP_TEST_HOOKS
        TestHooks.report(self)
      #endif
      DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) }
    }
    return .terminateLater
  }

  @objc func willPowerOff(_ notification: Notification) {
    terminateReason = .logout
  }

  // MARK: host

  func hostEvent(_ event: HostEvent) {
    switch event {
    case .hello(let version, _):
      helloVersion = version
      // A new host has no gate decision yet: the kept cert.state is a past run's (A§9.3a).
      lastCertState = nil
    case .codeCheck(let id, let paths):
      // The write gate (A§9.1): Security.framework reads the bundle, off the main queue.
      let bundle = Bundle.main.bundleURL
      DispatchQueue.global(qos: .utility).async { [weak self] in
        let report = CodeCheck.run(bundle: bundle, paths: paths)
        DispatchQueue.main.async {
          if case .failed(let why) = report { self?.log.info("shell: code check failed: \(why)") }
          if self?.supervisor.send(.codeIdentity(requestId: id, report)) != nil {
            self?.codeChecks += 1
            // The gate decides right after this answer: read the new cert.state then, not an
            // hour later (A§9.3a: the stop notice comes when the state takes effect).
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self?.probeCertState() }
          }
        }
      }
    case .status(let st, _, _):
      // The run process has its gate decision once the host settles (started, resumed).
      if st != state.host && (st == .running || st == .paused) { probeCertState() }
    case .pairing(let st, let code, let reason):
      log.info("connect: \(st) \(reason ?? "")")
      if let text = Connect.message(state: st, code: code, reason: reason) { codeWindow.show(text) }
    case .callback(let raw):
      // request-ready, app-ready, already-connected, other-account: hints for the plugin.
      if let url = Connect.callback(raw) {
        NSWorkspace.shared.open(url)
        log.info("connect: callback opened")
      } else {
        log.info("connect: callback ignored (not the plugin's)")
      }
    case .reply(let id, let ok, let code):
      if ok {
        replies.ok += 1
      } else {
        replies.failed += 1
        log.info("host: command \(id ?? "?") refused: \(code ?? "?")")
      }
    case .check(_, let report):
      // Before the host settles, the manifest row holds the previous run's decision: a stop
      // notice from it could be false (A§9.3a: notices follow the effective gate decision).
      if state.host == .running || state.host == .paused {
        lastCertState = report.rows["manifest"]?.certState
        evaluateStopNotice()
      }
    default: break
    }
    state.apply(event)
    departure.apply(event)
    handoff.hostEvent(event)
    check.apply(event)
    export.apply(event)
    firstRun?.apply(event)
    if case .legacy05 = event {
      legacyNotice.apply(event)
      legacyPanel.show(legacyNotice.text, legacyNotice.buttons)
    }
    renderWindows()
    renderDeparture()
    refresh()
  }

  func hostPhase(_ phase: HostSupervisor.Phase) {
    handoff.hostPhase(phase)
    if case .backingOff = phase {
      state.host = nil
      state.reconnecting = true
      check.hostLost()
      export.hostLost()
      renderWindows()
    }
    refresh()
  }

  // MARK: login item (A§2.3, U М1.6)

  func setUpLoginItem() {
    let wanted = UserDefaults.standard.object(forKey: "startAtLogin") as? Bool ?? true
    // Not registered yet reads as .notFound on macOS 15 (not only .notRegistered): register both.
    let before = loginItem.status
    if wanted && before != .enabled && before != .requiresApproval {
      do {
        try loginItem.register()
        log.info("login item: registered")
      } catch {
        log.info("login item: register failed: \(error.localizedDescription)")
      }
    }
    state.loginItem = loginItemState()
  }

  func loginItemState() -> LoginItemState {
    switch loginItem.status {
    case .enabled: return .enabled
    case .requiresApproval: return .requiresApproval
    case .notFound: return .notFound
    case .notRegistered: return .notRegistered
    @unknown default: return .notFound
    }
  }

  func toggleStartAtLogin() {
    let on = state.loginItem == .enabled || state.loginItem == .requiresApproval
    UserDefaults.standard.set(!on, forKey: "startAtLogin")
    do {
      if on { try loginItem.unregister() } else { try loginItem.register() }
      log.info("login item: \(on ? "unregistered" : "registered")")
    } catch {
      log.info("login item: change failed: \(error.localizedDescription)")
    }
    state.loginItem = loginItemState()
    refresh()
  }

  // MARK: menu

  func refresh() {
    guard let button = statusItem?.button else { return }
    let symbol: String
    switch MenuModel.icon(state) {
    case .normal: symbol = "circle.circle"
    case .attention: symbol = "circle.circle.fill"
    case .stopped: symbol = "circle.slash"
    }
    button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "LFCP Bridge")
    button.image?.isTemplate = true
    button.toolTip = "LFCP Bridge · \(MenuModel.headline(state))"
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    state.loginItem = loginItemState()
    menu.removeAllItems()
    let items = MenuModel.items(
      state, autoUpdate: updates?.automaticallyInstalls ?? false,
      updatesAvailable: updates?.running ?? false)
    for item in items { menu.addItem(nsItem(item)) }
  }

  private func nsItem(_ m: MenuItem) -> NSMenuItem {
    if m.isSeparator { return .separator() }
    let item = NSMenuItem(title: m.title, action: nil, keyEquivalent: "")
    if let button = m.button {
      item.action = #selector(buttonAction(_:))
      item.target = self
      item.representedObject = ButtonBox(button)
    } else if let action = m.action, m.enabled {
      item.action = #selector(menuAction(_:))
      item.target = self
      item.representedObject = action.rawValue
    }
    item.isEnabled = m.enabled && (m.action != nil || m.button != nil)
    item.state = m.checked ? .on : .off
    if !m.children.isEmpty {
      let sub = NSMenu()
      sub.autoenablesItems = false
      m.children.forEach { sub.addItem(nsItem($0)) }
      item.submenu = sub
      item.isEnabled = true
    }
    return item
  }

  @objc func menuAction(_ sender: NSMenuItem) {
    guard let raw = sender.representedObject as? String, let action = MenuAction(rawValue: raw)
    else { return }
    perform(action)
  }

  @objc func buttonAction(_ sender: NSMenuItem) {
    guard let box = sender.representedObject as? ButtonBox else { return }
    press(box.action, from: nil)
  }

  func perform(_ action: MenuAction) {
    switch action {
    case .pause: supervisor.send(.pause)
    case .resume: supervisor.send(.resume)
    case .check: openCheck()
    case .exportDiagnostics: exportDiagnostics()
    case .pasteLink: pasteLink()
    case .toggleStartAtLogin: toggleStartAtLogin()
    case .openLoginItems: SMAppService.openSystemSettingsLoginItems()
    case .toggleAutoUpdate: updates.automaticallyInstalls.toggle()
    case .checkForUpdates: updates.checkForUpdates()
    case .disconnect, .uninstall:
      MenuModel.route(action, to: departure)
      // An explicit choice brings the window forward, also one that was closed during a wait.
      renderDeparture(force: true)
    case .quit:
      terminateReason = .quit
      NSApp.terminate(nil)
    default:
      log.info("menu: \(action.rawValue) is not available in this build")
    }
  }

  /// A button of a card, a row or a window.
  func press(_ action: ShellButton.Action, from panel: PanelWindow?) {
    switch action {
    case .send(let command):
      if supervisor.send(command) == nil { log.info("menu: \(command.name) not sent: no host") }
    case .decideLater: break  // The card stays; the menu has closed.
    case .exportDiagnostics: exportDiagnostics()
    case .contactSupport: log.info("menu: contact support is not available in this build")
    case .openSystemSettings:
      if let url = URL(string: FirstRun.settingsURL) { NSWorkspace.shared.open(url) }
    case .openLoginItems: SMAppService.openSystemSettingsLoginItems()
    case .retryCheck: openCheck()
    case .proceed:
      firstRun?.proceed()
      showFirstRun()
    case .acknowledgeLegacy05:
      if let command = legacyNotice.acknowledge() { _ = supervisor.send(command) }
      legacyPanel.close()
    case .departureConfirm:
      if let command = departure.confirm(), supervisor.send(command) == nil {
        departure.sendFailed()
      }
      renderDeparture()
    case .departureCancel:
      let endsTheApp = departure.endsTheApp
      departure.cancel()
      renderDeparture()
      // After the result of an uninstall, or a removal that stopped halfway (its marker stays and
      // the next launch continues): nothing is left to run.
      if endsTheApp { NSApp.terminate(nil) }
    case .departureRemoveAnyway:
      if let command = departure.removeAnyway() { _ = supervisor.send(command) }
    case .showInFinder:
      if case .saved(let path) = export.state {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      }
    case .close:
      if panel === checkPanel { check.close() } else if panel === exportPanel { export.close() }
      panel?.close()
    }
  }

  // MARK: windows

  func showFirstRun() {
    guard let run = firstRun else { return }
    firstRunPanel.show(run.text, run.buttons)
  }

  func openCheck() {
    check.open(autostart: loginItemState()) { supervisor.send($0) }
    renderWindows()
  }

  func exportDiagnostics() {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = ExportWindow.suggestedName(Date())
    panel.allowedContentTypes = [.zip]
    NSApp.activate()
    guard panel.runModal() == .OK, let url = panel.url else { return }
    export.save(to: url.path) { supervisor.send($0) }
    renderWindows()
  }

  /// The Check and Export windows as their models are, when they changed (showing activates).
  func renderWindows() {
    if check.state != shownCheck {
      shownCheck = check.state
      renderCheck()
    }
    if export.state != shownExport, let text = export.text {
      exportPanel.show(text, export.buttons)
    }
    shownExport = export.state
  }

  private func renderCheck() {
    switch check.state {
    case .closed: break
    case .checking: checkPanel.show("Checking…", check.buttons)
    case .failed(let message): checkPanel.show(message, check.buttons)
    case .shown(let lines, let banner):
      let text = ([banner].compactMap { $0 } + lines.map { "\($0.mark.rawValue) \($0.text)" })
      checkPanel.show(text.joined(separator: "\n"), lines.compactMap(\.button) + check.buttons)
    }
  }

  // MARK: Uninstall… and Disconnect from Obsidian… (E-035)

  /// The departure window as its model is, when it changed (showing activates).
  func renderDeparture(force: Bool = false) {
    guard force || departure.phase != shownDeparture else { return }
    shownDeparture = departure.phase
    if let text = departure.text {
      departPanel.show(text, departure.buttons)
    } else {
      departPanel.close()
    }
  }

  /// The shell's steps of an uninstall (Removal.swift), then the app ends.
  func runRemoval(resume: Bool) {
    departure.appRemovalStarted()
    renderDeparture()
    Task { @MainActor [weak self] in
      guard let self else { return }
      let outcome = await (resume ? self.removal.run() : self.removal.start())
      switch outcome {
      case .finished:
        self.departure.appRemovalFinished()
        self.renderDeparture()
        // A partial result stays until the person has read it ([OK] ends the app).
        if !self.departure.hasPartialOutcome {
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) { NSApp.terminate(nil) }
        }
      case .failed:
        self.departure.appRemovalFailed()
        self.renderDeparture()
      }
    }
  }

  // MARK: stop notice (A§9.3a)

  func certState() -> String? { lastCertState }

  func evaluateStopNotice() { stopNotice?.evaluate() }

  /// A check nobody sees: its manifest row carries cert.state (the host has no push of it).
  func probeCertState() { supervisor.send(.check(autostart: loginItemState())) }

  /// Paste connection link… (A§4.1): the plugin's Copy link, handed over as if it were opened.
  func pasteLink() {
    guard let url = Connect.pasted(NSPasteboard.general.string(forType: .string)) else {
      log.info("menu: paste connection link: not a connection link")
      codeWindow.show(Connect.notALink)
      return
    }
    handoff.open([url])
  }

  /// Another copy of this app that was launched before us, if any.
  private func olderInstance() -> pid_t? {
    guard let id = Bundle.main.bundleIdentifier else { return nil }
    let me = NSRunningApplication.current
    let mine = me.launchDate ?? Date()
    return NSRunningApplication.runningApplications(withBundleIdentifier: id).first { other in
      guard other.processIdentifier != me.processIdentifier, !other.isTerminated else { return false }
      let theirs = other.launchDate ?? .distantFuture
      return theirs < mine || (theirs == mine && other.processIdentifier < me.processIdentifier)
    }?.processIdentifier
  }
}
