// The base connection, the shell's side (A§4.1, U М1): what the code window says for the host's
// pairing events, which callbacks the shell opens, and what "Paste connection link…" accepts.
// The host does the connection (packages/host/src/app/connect.ts); the shell never logs a link.

import Foundation

public enum Connect {
  /// The only callbacks the shell opens: the plugin's handler, no secrets in them.
  public static let callbackPrefix = "obsidian://openlfcp-bridge?"

  /// A callback the shell may open, or nil.
  public static func callback(_ url: String) -> URL? {
    guard url.hasPrefix(callbackPrefix) else { return nil }
    return URL(string: url)
  }

  /// The clipboard's text as a connection link (the plugin's Copy link), or nil.
  public static func pasted(_ text: String?) -> URL? {
    guard let t = text?.trimmingCharacters(in: .whitespacesAndNewlines),
      t.lowercased().hasPrefix("lfcp-bridge://connect?"), t.contains("#link="),
      let url = URL(string: t)
    else { return nil }
    return url
  }

  public static let notALink =
    "The clipboard has no connection link. Copy the link in Obsidian, then try again."

  /// The code window's text for one pairing event; nil: nothing to show.
  public static func message(state: String, code: String?, reason: String?) -> String? {
    switch state {
    case "code":
      guard let code else { return nil }
      return "Your code: \(code). Confirm it in Obsidian."
    case "waiting": return "Can't reach the server. Trying again…"
    case "connected": return "Connected."
    case "failed":
      switch reason {
      case "already_connected": return "This Mac is already connected."
      case "other_account":
        return "This Mac is connected to another account. Disconnect it first to connect this one."
      case "rejected": return "The connection was declined in Obsidian."
      case "expired": return "The connection link expired. Start again in Obsidian."
      case "invalid_link": return "This isn't a valid connection link. Copy it again in Obsidian."
      default: return "Couldn't connect. Start again in Obsidian."
      }
    default: return nil
    }
  }
}
