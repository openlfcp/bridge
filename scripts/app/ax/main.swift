// The L5 AX test's driver (scripts/app/ax-test.sh; T§4, research S-5): reads and presses the
// running app's windows and status-item menu through AXUIElement, as a person would. No hooks in
// the app; it needs the Accessibility row of the runner's responsible process.
//
//   lfcp-ax trusted                         exit 0 when AXIsProcessTrusted()
//   lfcp-ax text <bundle-id> <id> <prefix>  waits (20 s) for the element <id> whose AXValue starts
//                                           with <prefix>; prints the value
//   lfcp-ax press <bundle-id> <title>       presses the window button titled <title>
//   lfcp-ax front <bundle-id>               makes the app frontmost (AXFrontmost)
//   lfcp-ax menu <bundle-id> [<title>]      opens the status item's menu, prints its items' titles,
//                                           and presses the item <title> (else closes the menu)
import AppKit
import ApplicationServices

func fail(_ why: String) -> Never {
  FileHandle.standardError.write(Data("lfcp-ax: \(why)\n".utf8))
  exit(1)
}

func value(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}

func str(_ el: AXUIElement, _ name: String) -> String? { value(el, name) as? String }
func children(_ el: AXUIElement) -> [AXUIElement] {
  value(el, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

/// Depth-first, the first element under `root` that matches.
func find(_ root: AXUIElement, depth: Int = 0, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
  if match(root) { return root }
  guard depth < 12 else { return nil }
  for c in children(root) { if let f = find(c, depth: depth + 1, match) { return f } }
  return nil
}

/// Polls `body` until it gives a value, for `seconds`.
func poll<T>(_ seconds: Double, _ body: () -> T?) -> T? {
  let end = Date().addingTimeInterval(seconds)
  repeat {
    if let v = body() { return v }
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
  } while Date() < end
  return nil
}

func closeMenu(_ item: AXUIElement) {
  for menu in children(item) { _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
}

let argv = CommandLine.arguments
guard argv.count >= 2 else { fail("usage: see scripts/app/ax/main.swift") }
if argv[1] == "trusted" { exit(AXIsProcessTrusted() ? 0 : 1) }
guard argv.count >= 3,
  let running = poll(20, { NSRunningApplication.runningApplications(withBundleIdentifier: argv[2]).first })
else { fail("\(argv.count >= 3 ? argv[2] : "the app") is not running") }
// Opening a status item's menu waits for its tracking to end (S-5: -25204 after the timeout).
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 3)
let app = AXUIElementCreateApplication(running.processIdentifier)
let windows = { value(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] }

switch (argv[1], argv.count) {
case ("text", 5):
  var last = "(none)"
  let found = poll(20) { () -> String? in
    for w in windows() {
      guard let el = find(w, { str($0, "AXIdentifier") == argv[3] }) else { continue }
      last = str(el, kAXValueAttribute) ?? "(no value)"
      if last.hasPrefix(argv[4]) { return last }
    }
    return nil
  }
  guard let text = found else { fail("\(argv[3]) never started with “\(argv[4])”; last: \(last)") }
  print(text)
case ("press", 4):
  let button = poll(20) { () -> AXUIElement? in
    for w in windows() {
      if let b = find(w, { str($0, kAXRoleAttribute) == kAXButtonRole && str($0, kAXTitleAttribute) == argv[3] }) {
        return b
      }
    }
    return nil
  }
  guard let b = button else { fail("no button “\(argv[3])”") }
  let e = AXUIElementPerformAction(b, kAXPressAction as CFString)
  guard e == .success else { fail("AXPress “\(argv[3])”: AXError \(e.rawValue)") }
case ("front", 3):
  let e = AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  guard e == .success else { fail("AXFrontmost: AXError \(e.rawValue)") }
  // Read back through AX: NSRunningApplication.isActive is not kept up to date in a CLI.
  let front = { (value(app, kAXFrontmostAttribute) as? Bool) == true ? true : nil }
  guard poll(10, front) != nil else { fail("\(argv[2]) is not frontmost") }
case ("menu", 3), ("menu", 4):
  guard let bar = value(app, "AXExtrasMenuBar"), let item = children(bar as! AXUIElement).first
  else { fail("no status item in AXExtrasMenuBar") }
  _ = AXUIElementPerformAction(item, kAXPressAction as CFString)  // -25204 while the menu is open
  guard let items = poll(5, { () -> [AXUIElement]? in
    let all = children(item).flatMap(children)
    return all.isEmpty ? nil : all
  }) else { fail("the menu did not open") }
  for i in items { print(str(i, kAXTitleAttribute) ?? "") }
  if argv.count == 4 {
    guard let target = items.first(where: { str($0, kAXTitleAttribute) == argv[3] }) else {
      closeMenu(item)
      fail("no menu item “\(argv[3])”")
    }
    let e = AXUIElementPerformAction(target, kAXPressAction as CFString)
    guard e == .success else { fail("AXPress menu item “\(argv[3])”: AXError \(e.rawValue)") }
  } else {
    closeMenu(item)
  }
default:
  fail("bad arguments: \(argv.dropFirst().joined(separator: " "))")
}
