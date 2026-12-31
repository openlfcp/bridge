// The menu (U М2, mockups/menubar.md §2): what the status item shows, from what the shell knows —
// section rows, question cards, Pause/Resume, Check…, Export diagnostics…. Disconnect… and
// Uninstall… (E-035) and updates (E-056, off in a build without Sparkle's feed) work.

import Foundation

/// SMAppService.Status, without ServiceManagement (the app maps it).
public enum LoginItemState: String, Sendable {
  case enabled, requiresApproval, notRegistered, notFound
}

/// What the shell knows about the host and the system.
public struct ShellState: Equatable {
  /// The host's last status; nil while no host runs (starting or restarting).
  public var host: HostState?
  public var hostReason: String?
  public var sections: [SectionStatus] = []
  /// bindingId → needsAttention code.
  public var attention: [String: String] = [:]
  /// bindingId → open question ids.
  public var questions: [String: Set<String>] = [:]
  /// questionId → the open question, for its card.
  public var openQuestions: [String: Question] = [:]
  /// Certification test mode (A§9.4), from the Check report's manifest row: the menu's banner.
  public var certTestMode = false
  public var loginItem: LoginItemState = .notRegistered
  /// The host is being restarted after it exited.
  public var reconnecting = false

  public init() {}

  /// Applies one event of the host.
  public mutating func apply(_ event: HostEvent) {
    switch event {
    case .status(let state, let reason, let sections):
      host = state
      hostReason = reason
      self.sections = sections
      reconnecting = false
    case .needsAttention(let b, let code):
      attention[b] = code
    case .question(let q):
      var open = questions[q.bindingId] ?? []
      if q.resolved { open.remove(q.questionId) } else { open.insert(q.questionId) }
      questions[q.bindingId] = open.isEmpty ? nil : open
      openQuestions[q.questionId] = q.resolved ? nil : q
    case .check(_, let report):
      certTestMode = report.rows["manifest"]?.certTestMode ?? false
    case .hello, .reply, .codeCheck, .pairing, .callback, .legacy05, .departure, .unresolvedWork,
      .unknown:
      break
    }
  }
}

public struct SectionRow: Equatable {
  public let line: String
  /// The text of its submenu, if any.
  public let detail: String?
  public let buttons: [ShellButton]
  /// Its open questions, one card each.
  public let cards: [QuestionCard]
}

public enum MenuAction: String, Sendable {
  case pause, resume, pasteLink, check, exportDiagnostics, toggleAutoUpdate, toggleStartAtLogin
  case openLoginItems, checkForUpdates, disconnect, uninstall, quit
}

public struct MenuItem: Equatable {
  public var title: String
  public var action: MenuAction?
  public var enabled: Bool
  public var checked: Bool
  public var children: [MenuItem]
  public var isSeparator: Bool
  /// A card's or a section's button (U П3): its action instead of a MenuAction.
  public var button: ShellButton.Action?

  public init(
    _ title: String, action: MenuAction? = nil, enabled: Bool = true, checked: Bool = false,
    children: [MenuItem] = []
  ) {
    self.title = title
    self.action = action
    self.enabled = enabled
    self.checked = checked
    self.children = children
    self.isSeparator = false
  }

  public init(_ button: ShellButton) {
    self.init(button.title)
    self.button = button.action
  }

  public static let separator: MenuItem = {
    var s = MenuItem("")
    s.isSeparator = true
    s.enabled = false
    return s
  }()
}

/// The status item's icon: ◉ normal · ◉• needs attention · ⊘ stopped (U М2).
public enum IconState: String, Sendable {
  case normal, attention, stopped
}

public enum MenuModel {
  /// Actions that work in this build; the rest are shown disabled until their task.
  public static let working: Set<MenuAction> = [
    .pause, .resume, .pasteLink, .check, .exportDiagnostics, .toggleStartAtLogin, .openLoginItems,
    .disconnect, .uninstall, .quit, .toggleAutoUpdate, .checkForUpdates,
  ]
  /// The two that need Sparkle running: a build without its feed and key (development) shows them off.
  static let updateActions: Set<MenuAction> = [.toggleAutoUpdate, .checkForUpdates]

  public static func headline(_ s: ShellState) -> String {
    if s.reconnecting { return "Reconnecting…" }
    // A§3.5a: a `C` newer than this bridge knows is never run.
    if s.host == .running, s.hostReason == "update_bridge" { return "Update LFCP Bridge" }
    switch s.host {
    case nil, .starting?: return "Starting…"
    case .running?: return needsSomething(s) ? "Needs attention" : "Up to date"
    case .paused?: return "Paused"
    case .unavailable?: return "Not running"
    case .stopping?: return "Stopping…"
    }
  }

  public static func icon(_ s: ShellState) -> IconState {
    if s.host == .paused { return .stopped }
    if s.host == .unavailable || needsSomething(s) || s.hostReason == "update_bridge"
      || s.loginItem == .requiresApproval
    {
      return .attention
    }
    return .normal
  }

  /// The banner of certification test mode (U П3, A§9.4).
  public static let certTestBanner = "Certification test mode — syncs only to “LFCP Verify” lists"

  public static func sectionLine(_ section: SectionStatus, _ s: ShellState) -> String {
    sectionRow(section, s).line
  }

  /// A section's row and what opens from it (U П2/П4, mockups/menubar.md §2). The off and
  /// partly-synced states are the host's `off` and `partly_synced`; E19 cases have no buttons but
  /// Export diagnostics and Contact support.
  public static func sectionRow(_ section: SectionStatus, _ s: ShellState) -> SectionRow {
    let t = "“\(sectionName(section.title))”"
    let asked = s.openQuestions.values.filter { $0.bindingId == section.bindingId }
      .sorted { $0.questionId < $1.questionId }
    let row = { (what: String, detail: String?, buttons: [ShellButton], cards: [QuestionCard]) in
      SectionRow(line: "\(section.title) · \(what)", detail: detail, buttons: buttons, cards: cards)
    }
    if s.attention[section.bindingId] != nil {
      return row(
        "Needs attention",
        "\(t) needs attention: something needs a check by support. Other tasks and sections keep"
          + " syncing where possible.",
        [ShellButton("Export diagnostics", .exportDiagnostics),
         ShellButton("Contact support", .contactSupport)], [])
    }
    if s.questions[section.bindingId] != nil {
      let cards = asked.compactMap { QuestionCard.of($0, list: section.title) }
      let helper = asked.contains { $0.kind.hasPrefix("helper-") }
      return row(helper ? "Reminders isn't responding" : "Needs your answer", nil, [], cards)
    }
    switch section.state {
    case "active": return row("Up to date", nil, [], [])
    case "bootstrapping", "pending_dry_run": return row("Setting up", nil, [], [])
    case "off":
      return row(
        "Off",
        "Turn on again to continue with “\(section.title)”. These reminders no longer"
          + " update; their alarms still fire.", [], [])
    case "partly_synced":
      return row(
        "Partly synced", "A change to \(t) couldn't be saved.",
        [ShellButton("Export diagnostics", .exportDiagnostics)], [])
    default: return row(section.state, nil, [], [])
    }
  }

  public static func items(
    _ s: ShellState, autoUpdate: Bool = true, updatesAvailable: Bool = true
  ) -> [MenuItem] {
    func item(_ title: String, _ action: MenuAction, checked: Bool = false) -> MenuItem {
      MenuItem(
        title, action: action,
        enabled: working.contains(action) && (updatesAvailable || !updateActions.contains(action)),
        checked: checked)
    }
    var out: [MenuItem] = [MenuItem("LFCP Bridge · \(headline(s))", enabled: false)]
    if s.certTestMode { out.append(MenuItem(certTestBanner, enabled: false)) }
    out.append(.separator)
    if !s.sections.isEmpty {
      for section in s.sections { out += sectionItems(sectionRow(section, s)) }
      out.append(.separator)
    }
    if s.loginItem == .requiresApproval {
      out.append(item("Allow LFCP Bridge to start at login…", .openLoginItems))
    }
    var pause = s.host == .paused ? item("Resume syncing", .resume) : item("Pause syncing", .pause)
    pause.enabled = s.host == .running || s.host == .paused
    out += [
      pause,
      item("Paste connection link…", .pasteLink),
      item("Check…", .check),
      item("Export diagnostics…", .exportDiagnostics),
      MenuItem(
        "Settings",
        children: [
          item("Install updates automatically", .toggleAutoUpdate, checked: autoUpdate),
          item(
            "Start at login", .toggleStartAtLogin,
            checked: s.loginItem == .enabled || s.loginItem == .requiresApproval),
        ]),
      item("Check for Updates…", .checkForUpdates),
      item("Disconnect from Obsidian…", .disconnect),
      item("Uninstall…", .uninstall),
      item("Quit LFCP Bridge", .quit),
    ]
    return out
  }

  /// A section's row (its detail and buttons in a submenu), then its question cards in place.
  static func sectionItems(_ row: SectionRow) -> [MenuItem] {
    var detail = row.detail.map { [MenuItem($0, enabled: false)] } ?? []
    detail += row.buttons.map(MenuItem.init)
    var out = [MenuItem(row.line, enabled: false, children: detail)]
    for card in row.cards {
      out.append(MenuItem(card.text, enabled: false))
      if let note = card.note { out.append(MenuItem(note, enabled: false)) }
      out += card.examples.map { MenuItem("    • \($0)", enabled: false) }
      out += card.buttons.map(MenuItem.init)
      if let footer = card.footer { out.append(MenuItem(footer, enabled: false)) }
    }
    return out
  }

  private static func needsSomething(_ s: ShellState) -> Bool {
    !s.attention.isEmpty || !s.questions.isEmpty
  }
}
