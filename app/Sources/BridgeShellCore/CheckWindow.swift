// The Check… window (mockups/menubar.md §3, A§11 — a person's `doctor`): it asks the host for
// `check` and shows each row as ✓ ok, ✗ error or ◌ not known, in words. The rows and codes are
// the host's (docs/reference/app-ipc-v1.md, packages/host/src/app/check.ts).

import Foundation

public struct CheckLine: Equatable {
  public enum Mark: String { case ok = "✓", error = "✗", unknown = "◌" }
  public let mark: Mark
  public let text: String
  /// What the person can do about it, if anything.
  public let button: ShellButton?
}

public final class CheckWindow {
  public enum State: Equatable {
    case closed
    case checking(requestId: String)
    case shown(lines: [CheckLine], banner: String?)
    case failed(String)
  }

  public private(set) var state: State = .closed
  /// macOS major.minor, for the manifest row ("macOS 15.7 — checked by us").
  let osVersion: String

  public init(osVersion: String) { self.osVersion = osVersion }

  public static let noHost =
    "LFCP Bridge isn't running its sync service right now. Try again in a minute."
  public static let notAnswered = "Couldn't run the check. Try again."

  /// [Close] and [Export diagnostics…] always; [Try again] after a failure.
  public var buttons: [ShellButton] {
    var b = [ShellButton("Export diagnostics…", .exportDiagnostics), ShellButton("Close", .close)]
    if case .failed = state { b.insert(ShellButton("Try again", .retryCheck), at: 0) }
    return b
  }

  /// Opens (or re-runs) the check; `send` is HostSupervisor.send (nil: no host runs).
  public func open(autostart: LoginItemState?, send: (ShellCommand) -> String?) {
    if let id = send(.check(autostart: autostart)) {
      state = .checking(requestId: id)
    } else {
      state = .failed(Self.noHost)
    }
  }

  public func close() { state = .closed }

  /// The host exited or did not answer in time.
  public func hostLost() {
    if case .checking = state { state = .failed(Self.noHost) }
  }

  public func apply(_ event: HostEvent) {
    guard case .checking(let id) = state else { return }
    switch event {
    case .check(let rid, let report) where rid == id:
      let banner = report.rows["manifest"]?.certTestMode == true ? MenuModel.certTestBanner : nil
      state = .shown(lines: CheckReport.rows.compactMap { n in report.rows[n].map { line(n, $0) } },
                     banner: banner)
    case .reply(let rid?, _, _) where rid == id:
      state = .failed(Self.notAnswered)
    default: break
    }
  }

  /// One row in words.
  func line(_ name: String, _ r: CheckRow) -> CheckLine {
    let os = "macOS \(osVersion)"
    let label: String = [
      "tcc": "Access to Reminders", "signature": "App signature", "server": "Sync server",
      "clock": "Clock", "manifest": os, "autostart": "Starts at login",
      "control": "Connected to Obsidian",
    ][name] ?? name
    switch r.state {
    case .ok:
      let ok = [
        "signature": "App signature verified", "server": "Sync server reachable",
        "clock": "Clock is correct", "manifest": "\(os) — checked by us",
      ]
      return CheckLine(mark: .ok, text: ok[name] ?? label, button: nil)
    case .unknown:
      if name == "manifest", r.code == "signature" {
        return CheckLine(mark: .unknown, text: "\(os) — can't check until the app signature is verified", button: nil)
      }
      let why = ["write_pending": "sending changes…", "no_write": "nothing sent yet"][r.code ?? ""]
      return CheckLine(mark: .unknown, text: "\(label) — \(why ?? "not checked yet")", button: nil)
    case .error:
      let (text, button) = errorText(name, r.code, os: os)
      return CheckLine(mark: .error, text: text ?? "\(label) — couldn't check", button: button)
    }
  }

  private func errorText(_ name: String, _ code: String?, os: String) -> (String?, ShellButton?) {
    if code == "probe_failed" { return (nil, nil) }
    switch name {
    case "tcc":
      return ("LFCP Bridge needs access to Reminders.",
              ShellButton("Open System Settings", .openSystemSettings))
    case "signature":
      return ("The app's signature doesn't match. Download LFCP Bridge again.", nil)
    case "server":
      return ("Can't reach the sync server. Changes are kept and will sync later.", nil)
    case "clock":
      return ("This Mac's clock is behind. Set the date and time automatically in System Settings.", nil)
    case "manifest":
      switch code {
      case "uncertified":
        return ("\(os) — not checked by us yet. Nothing is changed in Reminders until then.", nil)
      case "no-certification-manifest":
        return ("\(os) — our list of checked versions hasn't loaded yet. Nothing is changed in"
          + " Reminders until then.", nil)
      case "withdrawn":
        return ("\(os) — no longer passes our checks. Nothing is changed in Reminders until then.", nil)
      default:
        return ("This macOS version isn't in our checks. Updating macOS may help.", nil)
      }
    case "autostart":
      return code == LoginItemState.requiresApproval.rawValue
        ? ("Allow LFCP Bridge to start at login.", ShellButton("Open Login Items", .openLoginItems))
        : ("LFCP Bridge doesn't start at login.", nil)
    case "control":
      return ("Couldn't save changes for Obsidian. We'll try again.", nil)
    default: return (nil, nil)
    }
  }
}
