// The shell's small windows: the base connection's code (U М1: «Your code: … Confirm it in
// Obsidian.» → «Connected.»), Check…, Export diagnostics… and the first run. Each is a text and
// the model's buttons; the text never shows a link. The text carries the AX identifier
// "<id>-text" and each button its title, for the L5 AX test (scripts/app/ax-test.sh).

import AppKit
import BridgeShellCore

// Not @MainActor: AppDelegate is nonisolated (Swift 5 mode) and only calls this on the main thread.
final class PanelWindow: NSObject {
  private let title: String
  private let id: String
  private var window: NSWindow?
  private let label = NSTextField(wrappingLabelWithString: "")
  private let row = NSStackView()
  private var actions: [ShellButton.Action] = []
  /// A button was pressed (on main).
  var onPress: (ShellButton.Action) -> Void = { _ in }

  init(title: String, id: String) {
    self.title = title
    self.id = id
  }

  var isOpen: Bool { window?.isVisible == true }

  /// Shows `text` and `buttons`, bringing the window forward (the app is an agent: activate it first).
  func show(_ text: String, _ buttons: [ShellButton] = []) {
    if window == nil { make() }
    label.stringValue = text
    row.arrangedSubviews.forEach { $0.removeFromSuperview() }
    actions = buttons.map(\.action)
    for (i, b) in buttons.enumerated() {
      let button = NSButton(title: b.title, target: self, action: #selector(press(_:)))
      button.tag = i
      row.addArrangedSubview(button)
    }
    NSApp.activate()
    window?.makeKeyAndOrderFront(nil)
  }

  func close() { window?.orderOut(nil) }

  @objc private func press(_ sender: NSButton) {
    guard actions.indices.contains(sender.tag) else { return }
    onPress(actions[sender.tag])
  }

  private func make() {
    let w = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 420, height: 160),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.title = title
    w.isReleasedWhenClosed = false
    w.level = .floating
    label.font = .systemFont(ofSize: 14)
    label.isSelectable = true
    label.setAccessibilityIdentifier("\(id)-text")
    let stack = NSStackView(views: [label, row])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
    label.preferredMaxLayoutWidth = 380
    w.contentView = stack
    w.center()
    window = w
  }
}
