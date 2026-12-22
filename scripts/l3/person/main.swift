// The person of L3 (T§2): what someone does in Reminders that the bridge itself never does —
// complete, reopen, edit, create or delete a reminder — on the real EventKit store, as its own app with its own
// Reminders access (a TCC row for its bundle, launched through `open`: it is its own responsible
// process, as in spike S-3). One command per launch, one JSON line on stdout, exit 0 when ok.
// It never asks for access (no dialog on a runner) and touches only "LFCP Verify · " lists, and
// the "LFCP · L3 " lists a turn-on test makes (deletes them, never their reminders).
//
//   status                     {"authorization": "fullAccess" | …}
//   complete <id>              completes the reminder (completion date: now)
//   reopen <id>                reopens it
//   delete <id>                deletes it
//   show <id>                  {"list": its calendar id, "title": …, "notes": …, "priority": …, "alarms": [seconds before…], "completed": …,
//                              "completionDate": "YYYY-MM-DD" (local) or null, "due": "YYYY-MM-DD" or null,
//                              "time": "HH:MM" or null, "url": the URL field or null, "recurring": …}
//   create <calendar id> <title> [YYYY-MM-DD]
//                              a new reminder in the list, with the due date if given: {"id": …}
//   edit <id> key=value…       title=…, notes=…, priority=<0-9>, due=YYYY-MM-DD (the time of day stays),
//                              time=HH:MM (a time on the due), alarm=<seconds before> (a relative
//                              alarm), recur=daily|none, url=<link URL> (the reminder's URL field)
//   reminders <calendar id>    the reminders of the list: {"reminders": [{"id": …, "title": …, "url": … or null}]}
//   create-list <title>        a new list (the title starts with "LFCP Verify · "): {"id": …}
//   move <id> <calendar id>    moves the reminder to another "LFCP Verify · " list, as dragging it
//                              there in Reminders does: {"id": …}
//   delete-list <calendar id>  deletes the list ("LFCP Verify · …" or "LFCP · L3 …")
//   lists                      the "LFCP Verify · " lists: {"lists": [{"id": …, "title": …}]}
//   cleanup                 deletes every list titled "LFCP Verify · …" or "LFCP · L3 …"

import EventKit
import Foundation

let prefix = "LFCP Verify · "
/// The lists of the L3 turn-on test: its section's "LFCP · <section>" lists (A§6.1).
let turnOnPrefix = "LFCP · L3 "
func ours(_ c: EKCalendar) -> Bool { c.title.hasPrefix(prefix) || c.title.hasPrefix(turnOnPrefix) }
let store = EKEventStore()

func emit(_ o: [String: Any], _ code: Int32 = 0) -> Never {
  let data = try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  exit(code)
}
func fail(_ message: String) -> Never { emit(["ok": false, "error": message], 1) }

func authorization() -> String {
  switch EKEventStore.authorizationStatus(for: .reminder).rawValue {
  case 0: return "notDetermined"
  case 1: return "restricted"
  case 2: return "denied"
  case 3: return "fullAccess"
  case 4: return "writeOnly"
  default: return "unknown"
  }
}

/** A reminder of a verification list, by its calendarItemIdentifier. */
func reminder(_ id: String) -> EKReminder {
  guard let r = store.calendarItem(withIdentifier: id) as? EKReminder, r.refresh() else {
    fail("no reminder \(id)")
  }
  guard r.calendar.title.hasPrefix(prefix) else { fail("not in a \(prefix)list: \(id)") }
  return r
}

/** A reminder's list must be one of the verification lists too. */
func verificationList(_ id: String) -> EKCalendar {
  guard let c = store.calendar(withIdentifier: id), c.title.hasPrefix(prefix) else {
    fail("no \(prefix)list \(id)")
  }
  return c
}

/** Numbers of `value` split at `sep`: "2026-11-14" → [2026, 11, 14]. */
func numbers(_ value: String, _ sep: Character, _ count: Int) -> [Int] {
  let n = value.split(separator: sep).compactMap { Int($0) }
  guard n.count == count else { fail("bad value \(value)") }
  return n
}

func setDate(_ r: EKReminder, _ value: String) {
  let n = numbers(value, "-", 3)
  var c = r.dueDateComponents ?? DateComponents()
  (c.year, c.month, c.day) = (n[0], n[1], n[2])
  r.dueDateComponents = c
}

func edit(_ r: EKReminder, _ pairs: ArraySlice<String>) {
  for kv in pairs {
    guard let eq = kv.firstIndex(of: "=") else { fail("bad edit \(kv)") }
    let key = String(kv[..<eq])
    let value = String(kv[kv.index(after: eq)...])
    switch key {
    case "title": r.title = value
    case "notes": r.notes = value
    case "priority": r.priority = Int(value) ?? 0
    case "due": setDate(r, value)
    case "time":
      let n = numbers(value, ":", 2)
      var c = r.dueDateComponents ?? DateComponents()
      (c.hour, c.minute) = (n[0], n[1])
      r.dueDateComponents = c
    case "alarm": r.addAlarm(EKAlarm(relativeOffset: -(Double(value) ?? 3600)))
    case "url": r.url = URL(string: value)
    case "recur":
      for rule in r.recurrenceRules ?? [] { r.removeRecurrenceRule(rule) }
      if value == "daily" {
        r.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: .daily, interval: 1, end: nil))
      }
    default: fail("unknown edit key \(key)")
    }
  }
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { fail("no command") }
if cmd == "status" { emit(["ok": true, "authorization": authorization()]) }
guard authorization() == "fullAccess" else { fail("Reminders access: \(authorization())") }
let arg = args.count > 1 ? args[1] : ""

do {
  switch cmd {
  case "complete", "reopen":
    let r = reminder(arg)
    r.isCompleted = cmd == "complete"
    try store.save(r, commit: true)
    emit(["ok": true, "completed": r.isCompleted])
  case "edit":
    let r = reminder(arg)
    edit(r, args.dropFirst(2))
    try store.save(r, commit: true)
    emit(["ok": true])
  case "create":
    guard args.count > 2 else { fail("create <calendar id> <title> [YYYY-MM-DD]") }
    let r = EKReminder(eventStore: store)
    r.calendar = verificationList(arg)
    r.title = args[2]
    if args.count > 3 { setDate(r, args[3]) }
    try store.save(r, commit: true)
    emit(["ok": true, "id": r.calendarItemIdentifier])
  case "show":
    let r = reminder(arg)
    var completionDate: Any = NSNull()
    if let d = r.completionDate {
      let f = DateFormatter()
      f.calendar = Calendar(identifier: .gregorian)
      f.locale = Locale(identifier: "en_US_POSIX")
      f.dateFormat = "yyyy-MM-dd"
      completionDate = f.string(from: d)
    }
    let c = r.dueDateComponents
    let dueDay = c?.year == nil ? nil : String(format: "%04ld-%02ld-%02ld", c!.year!, c!.month ?? 1, c!.day ?? 1)
    let dueTime = c?.hour == nil ? nil : String(format: "%02ld:%02ld", c!.hour!, c!.minute ?? 0)
    emit([
      "ok": true, "list": r.calendar.calendarIdentifier, "title": r.title ?? "",
      "notes": r.notes ?? "", "priority": r.priority, "completed": r.isCompleted,
      "alarms": (r.alarms ?? []).map { -$0.relativeOffset }, "completionDate": completionDate,
      "due": dueDay.map { $0 as Any } ?? NSNull(), "time": dueTime.map { $0 as Any } ?? NSNull(),
      "url": r.url?.absoluteString ?? NSNull(), "recurring": !(r.recurrenceRules ?? []).isEmpty,
    ])
  case "delete":
    try store.remove(reminder(arg), commit: true)
    emit(["ok": true])
  case "create-list":
    guard arg.hasPrefix(prefix) else { fail("create-list: the title must start with \(prefix)") }
    let c = EKCalendar(for: .reminder, eventStore: store)
    c.title = arg
    guard let source = store.defaultCalendarForNewReminders()?.source else { fail("no source") }
    c.source = source
    try store.saveCalendar(c, commit: true)
    emit(["ok": true, "id": c.calendarIdentifier])
  case "move":
    guard args.count > 2 else { fail("move <id> <calendar id>") }
    let r = reminder(arg)
    r.calendar = verificationList(args[2])
    try store.save(r, commit: true)
    emit(["ok": true, "id": r.calendarItemIdentifier])
  case "delete-list":
    guard let c = store.calendar(withIdentifier: arg), ours(c) else {
      fail("no \(prefix)or \(turnOnPrefix)list \(arg)")
    }
    try store.removeCalendar(c, commit: true)
    emit(["ok": true])
  case "reminders":
    let cal = verificationList(arg)
    var found: [EKReminder] = []
    let done = DispatchSemaphore(value: 0)
    store.fetchReminders(matching: store.predicateForReminders(in: [cal])) {
      found = $0 ?? []
      done.signal()
    }
    done.wait()
    emit(["ok": true, "reminders": found.map { r -> [String: Any] in
      ["id": r.calendarItemIdentifier, "title": r.title ?? "", "url": r.url?.absoluteString ?? NSNull()]
    }])
  case "lists":
    let found = store.calendars(for: .reminder).filter { $0.title.hasPrefix(prefix) }
    emit(["ok": true, "lists": found.map { ["id": $0.calendarIdentifier, "title": $0.title] }])
  case "cleanup":
    var removed: [String] = []
    for c in store.calendars(for: .reminder) where ours(c) {
      try store.removeCalendar(c, commit: true)
      removed.append(c.title)
    }
    emit(["ok": true, "removed": removed])
  default:
    fail("unknown command \(cmd)")
  }
} catch {
  fail("\(cmd): \(error.localizedDescription)")
}
