// The shell ↔ host channel, version 1 (docs/reference/app-ipc-v1.md; the host side is
// packages/host/src/app/ipc.ts). stdio, one JSON object per line, UTF-8, "\n" at the end, at most
// IPC.maxLine bytes. The shell writes commands to the host's stdin and reads events and replies
// from its stdout.

import Foundation

public enum IPC {
  public static let version = 1
  /// The longest line either side accepts (bytes, without the "\n").
  public static let maxLine = 64 * 1024
}

public enum ShutdownReason: String, Sendable, CaseIterable {
  case update, quit, logout
}

/// The two departures of `depart` (A§6.3): Uninstall… and Disconnect from Obsidian….
public enum DepartOp: String, Sendable {
  case uninstall, disconnect
}

/// The phases of a departure the host reports (`departure` event).
public enum DepartState: String, Sendable {
  case removing, unresolved, lifecycle, done
}

/// One section's outcome of the Remove inside a departure (`departure.sections`, A§6.3): whether
/// the bridge's hidden service reminder was taken out of its list.
public struct DepartureSection: Equatable, Sendable {
  public let binding: String
  /// «LFCP · Home»; nil when the host does not know it.
  public let listTitle: String?
  public let markerRetired: Bool
  public let reason: String?

  public init(binding: String, listTitle: String?, markerRetired: Bool, reason: String? = nil) {
    self.binding = binding
    self.listTitle = listTitle
    self.markerRetired = markerRetired
    self.reason = reason
  }
}

/// What the shell asks of the host.
public enum ShellCommand: Equatable, Sendable {
  case pause
  case resume
  case answer(questionId: String, choice: String)
  /// The menu's [Try again] on a binding (op retry-helper, its limits on the host's side).
  case retry(bindingId: String)
  /// The Check window's rows, with the shell's SMAppService status (the autostart row, A§2.3);
  /// the reply comes as HostEvent.check.
  case check(autostart: LoginItemState?)
  case export(path: String)
  case remove(bindingId: String, ack: Bool)
  /// Uninstall… / Disconnect from Obsidian…: `ack` confirms the unresolved work, `anyway` ends the
  /// wait for the plugin ("Remove anyway").
  case depart(op: DepartOp, ack: Bool, anyway: Bool)
  case shutdown(ShutdownReason)
  /// The person closed the notice of 0.5's unbound bindings (U М1.5): not shown again.
  case legacyNoticeSeen
  /// A lfcp-bridge:// URL, handed over as it came. It may carry a link secret: never log it.
  case openURL(String)
  /// The answer to the host's codeCheck{id} (the write gate, A§9.1 (3)–(5)).
  case codeIdentity(requestId: String, CodeReport)

  public var name: String {
    switch self {
    case .pause: return "pause"
    case .resume: return "resume"
    case .legacyNoticeSeen: return "legacyNoticeSeen"
    case .answer: return "answer"
    case .retry: return "retry"
    case .check: return "check"
    case .export: return "export"
    case .remove: return "remove"
    case .depart: return "depart"
    case .shutdown: return "shutdown"
    case .openURL: return "openURL"
    case .codeIdentity: return "codeIdentity"
    }
  }

  /// The command as one line (without the "\n").
  public func line(id: String) -> String {
    var o: [String: Any] = ["v": IPC.version, "id": id, "cmd": name]
    switch self {
    case .pause, .resume, .legacyNoticeSeen: break
    case .check(let a): o["autostart"] = a?.rawValue
    case .retry(let b): o["bindingId"] = b
    case .answer(let q, let c):
      o["questionId"] = q
      o["choice"] = c
    case .export(let path): o["path"] = path
    case .remove(let b, let ack):
      o["bindingId"] = b
      o["ack"] = ack
    case .depart(let op, let ack, let anyway):
      o["op"] = op.rawValue
      if ack { o["ack"] = true }
      if anyway { o["anyway"] = true }
    case .shutdown(let r): o["reason"] = r.rawValue
    case .openURL(let url): o["url"] = url
    case .codeIdentity(let requestId, let report):
      o["requestId"] = requestId
      switch report {
      case .failed(let error): o["error"] = error
      case .identity(let i):
        o["arch"] = i.arch
        o["valid"] = i.valid
        if let d = i.detail { o["detail"] = d }
        o["shell"] = i.shell
        o["nested"] = i.nested.map { ["path": $0.path, "cdhash": $0.cdhash] }
      }
    }
    // Only strings, an Int, a Bool and arrays of string maps: serialization cannot fail.
    let data = (try? JSONSerialization.data(
      withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
    return String(decoding: data, as: UTF8.self)
  }
}

public enum HostState: String, Sendable {
  case starting, running, paused, unavailable, stopping
}

public struct SectionStatus: Equatable, Sendable {
  public let bindingId: String
  public let title: String
  public let state: String

  public init(bindingId: String, title: String, state: String) {
    self.bindingId = bindingId
    self.title = title
    self.state = state
  }
}

/// A question of the host (U П3 card): counts and up to 5 item titles, its answer options.
public struct Question: Equatable, Sendable {
  public let questionId: String
  public let bindingId: String
  public let kind: String
  public let counts: [String: Int]
  public let items: [String]
  public let options: [String]
  /// Who made the change, when not the person.
  public let actor: String?
  /// It went away (answered, resolved by itself, superseded).
  public let resolved: Bool

  public init(
    questionId: String, bindingId: String, kind: String, counts: [String: Int] = [:],
    items: [String] = [], options: [String] = [], actor: String? = nil, resolved: Bool = false
  ) {
    self.questionId = questionId
    self.bindingId = bindingId
    self.kind = kind
    self.counts = counts
    self.items = items
    self.options = options
    self.actor = actor
    self.resolved = resolved
  }
}

/// One row of the Check window: ok, error (with its code) or unknown (the host cannot tell).
public struct CheckRow: Equatable, Sendable {
  public enum State: String, Sendable { case ok, error, unknown }
  public let state: State
  public let code: String?
  /// signature: the artifact slice.
  public let artifactSliceId: String?
  /// manifest: the certification state and whether it is a test certification.
  public let certState: String?
  public let certTestMode: Bool?
  /// control: the last write to `C` (ms since 1970).
  public let at: Int?

  public init(
    state: State, code: String? = nil, artifactSliceId: String? = nil, certState: String? = nil,
    certTestMode: Bool? = nil, at: Int? = nil
  ) {
    self.state = state
    self.code = code
    self.artifactSliceId = artifactSliceId
    self.certState = certState
    self.certTestMode = certTestMode
    self.at = at
  }
}

/// The reply to `check`: one row per name in `CheckReport.rows`.
public struct CheckReport: Equatable, Sendable {
  public static let rows = ["tcc", "signature", "server", "clock", "manifest", "autostart", "control"]
  public let rows: [String: CheckRow]

  public init(rows: [String: CheckRow]) { self.rows = rows }

  /// A reply's result that has every row; a row of an unknown state reads as unknown.
  init?(_ result: [String: Any]) {
    var rows: [String: CheckRow] = [:]
    for name in Self.rows {
      guard let r = result[name] as? [String: Any], let raw = r["state"] as? String else {
        return nil
      }
      let flag = r["certTestMode"] as? NSNumber
      rows[name] = CheckRow(
        state: CheckRow.State(rawValue: raw) ?? .unknown, code: r["code"] as? String,
        artifactSliceId: r["artifactSliceId"] as? String, certState: r["certState"] as? String,
        certTestMode: flag.flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : nil },
        at: (r["at"] as? NSNumber)?.intValue)
    }
    self.rows = rows
  }
}

/// What the host tells the shell.
public enum HostEvent: Equatable, Sendable {
  case hello(version: String, pid: Int)
  case status(state: HostState, reason: String?, sections: [SectionStatus])
  case question(Question)
  /// code nil: the binding no longer needs attention.
  case needsAttention(bindingId: String, code: String?)
  /// id nil: the host could not read the line far enough to know its id.
  case reply(id: String?, ok: Bool, errorCode: String?)
  /// A departure's phase (E-035). The host sends it again after a restart that resumes the departure.
  /// `counts`: the work behind `unresolved`; `sections`: from `lifecycle` on, nil when absent.
  case departure(
    op: DepartOp, state: DepartState, counts: [String: Int] = [:],
    sections: [DepartureSection]? = nil)
  /// The refusal `failed{detail: "unresolved_work", data: counts}` (of `depart` or `remove`).
  case unresolvedWork(id: String?, counts: [String: Int])
  /// The ok reply to `check`.
  case check(id: String, report: CheckReport)
  /// The write gate asks for the code checks of A§9.1 (3)–(5); paths are bundle-relative Mach-O.
  case codeCheck(id: String, paths: [String])
  /// The base connection (A§4.1): state code (with code), waiting, connected, failed (with reason).
  case pairing(state: String, code: String?, reason: String?)
  /// A bridge of 0.5 was found and its `lists` bindings were unbound (E-036): U М1.5.
  case legacy05(lists: Int)
  /// An obsidian://openlfcp-bridge callback for the shell to open (no secrets).
  case callback(url: String)
  /// A v1 line of a type (or a status state) this shell does not know: a newer host.
  case unknown(type: String)

  /// Reads one line; nil when it is not a v1 event line.
  public static func parse(_ line: String) -> HostEvent? {
    guard let data = line.data(using: .utf8),
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let v = o["v"] as? NSNumber, CFGetTypeID(v) != CFBooleanGetTypeID(),
      v.intValue == IPC.version,
      let type = o["type"] as? String
    else { return nil }
    let str = { (k: String) in o[k] as? String }
    switch type {
    case "hello":
      guard let version = str("version"), let pid = o["pid"] as? Int else { return nil }
      return .hello(version: version, pid: pid)
    case "status":
      guard let raw = str("state") else { return nil }
      guard let state = HostState(rawValue: raw) else { return .unknown(type: "status") }
      let sections = (o["sections"] as? [[String: Any]] ?? []).compactMap { s -> SectionStatus? in
        guard let b = s["bindingId"] as? String, let st = s["state"] as? String else { return nil }
        return SectionStatus(bindingId: b, title: s["title"] as? String ?? "", state: st)
      }
      return .status(state: state, reason: str("reason"), sections: sections)
    case "question":
      guard let q = str("questionId"), let b = str("bindingId"), let k = str("kind") else {
        return nil
      }
      let counts = (o["counts"] as? [String: Any] ?? [:]).compactMapValues {
        ($0 as? NSNumber)?.intValue
      }
      return .question(
        Question(
          questionId: q, bindingId: b, kind: k, counts: counts, items: o["items"] as? [String] ?? [],
          options: o["options"] as? [String] ?? [], actor: str("actor"),
          resolved: o["resolved"] as? Bool ?? false))
    case "needsAttention":
      guard let b = str("bindingId") else { return nil }
      return .needsAttention(bindingId: b, code: str("code"))
    case "codeCheck":
      guard let id = str("id"), let paths = o["paths"] as? [String] else { return nil }
      return .codeCheck(id: id, paths: paths)
    case "pairing":
      guard let state = str("state") else { return nil }
      return .pairing(state: state, code: str("code"), reason: str("reason"))
    case "legacy05":
      guard let lists = o["lists"] as? Int else { return nil }
      return .legacy05(lists: lists)
    case "callback":
      guard let url = str("url") else { return nil }
      return .callback(url: url)
    case "departure":
      guard let op = str("op").flatMap(DepartOp.init(rawValue:)),
        let state = str("state").flatMap(DepartState.init(rawValue:))
      else { return .unknown(type: type) }
      let counts = (o["counts"] as? [String: Any] ?? [:]).compactMapValues {
        ($0 as? NSNumber)?.intValue
      }
      let sections = (o["sections"] as? [[String: Any]])?.compactMap { e -> DepartureSection? in
        guard let binding = e["binding"] as? String, let retired = e["markerRetired"] as? Bool
        else { return nil }
        return DepartureSection(
          binding: binding, listTitle: e["listTitle"] as? String, markerRetired: retired,
          reason: e["reason"] as? String)
      }
      return .departure(op: op, state: state, counts: counts, sections: sections)
    case "reply":
      guard let ok = o["ok"] as? Bool else { return nil }
      if ok, let id = str("id"), let result = o["result"] as? [String: Any],
        let report = CheckReport(result)
      {
        return .check(id: id, report: report)
      }
      let error = o["error"] as? [String: Any]
      if !ok, error?["detail"] as? String == "unresolved_work" {
        let counts = (error?["data"] as? [String: Any] ?? [:]).compactMapValues {
          ($0 as? NSNumber)?.intValue
        }
        return .unresolvedWork(id: str("id"), counts: counts)
      }
      return .reply(id: str("id"), ok: ok, errorCode: error?["code"] as? String)
    default:
      return .unknown(type: type)
    }
  }
}

/// Splits the host's stdout into lines. A line longer than IPC.maxLine is dropped up to its "\n".
public struct LineBuffer {
  private var buffer = Data()
  private var skipping = false

  public init() {}

  /// The complete lines in what has come so far, and how many overlong lines were dropped.
  public mutating func push(_ chunk: Data) -> (lines: [String], overlong: Int) {
    buffer.append(chunk)
    var lines: [String] = []
    var overlong = 0
    while let nl = buffer.firstIndex(of: 0x0A) {
      let lineData = buffer.subdata(in: buffer.startIndex..<nl)
      buffer = buffer.subdata(in: buffer.index(after: nl)..<buffer.endIndex)
      if skipping {
        skipping = false
        continue
      }
      // The limit holds for every line, however the pipe split it.
      if lineData.count > IPC.maxLine {
        overlong += 1
        continue
      }
      var s = String(decoding: lineData, as: UTF8.self)
      if s.hasSuffix("\r") { s.removeLast() }
      if !s.trimmingCharacters(in: .whitespaces).isEmpty { lines.append(s) }
    }
    if buffer.count > IPC.maxLine {
      if !skipping { overlong += 1 }
      skipping = true
      buffer = Data()
    }
    return (lines, overlong)
  }
}
