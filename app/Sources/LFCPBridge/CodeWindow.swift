// The base connection's small window (U М1): «Your code: … Confirm it in Obsidian.» → «Connected.»,
// or why it did not connect. Its text comes from Connect.message; it never shows a link.

import AppKit

// Not @MainActor: AppDelegate is nonisolated (Swift 5 mode) and only calls this on the main thread.
final class CodeWindow {
  private var window: NSWindow?
  private var label: NSTextField?

  /// Shows `text`, bringing the window forward (the app is an agent: activate it first).
  func show(_ text: String) {
    if window == nil { make() }
    label?.stringValue = text
    NSApp.activate()
    window?.makeKeyAndOrderFront(nil)
  }

  private func make() {
    let w = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 380, height: 120),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.title = "LFCP Bridge"
    w.isReleasedWhenClosed = false
    w.level = .floating
    let l = NSTextField(wrappingLabelWithString: "")
    l.font = .systemFont(ofSize: 15)
    l.alignment = .center
    l.isSelectable = true
    l.translatesAutoresizingMaskIntoConstraints = false
    let content = NSView()
    content.addSubview(l)
    NSLayoutConstraint.activate([
      l.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
      l.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
      l.centerYAnchor.constraint(equalTo: content.centerYAnchor),
    ])
    w.contentView = content
    w.center()
    window = w
    label = l
  }
}
