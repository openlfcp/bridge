# Shell ↔ host channel, version 1

The contract between `LFCP Bridge.app` (the shell, `app/`) and the host it runs (`node
Resources/host/bridge.mjs run --app`, `packages/host/src/app/`). MVP 0.6 architecture §1, §2.3, §6.3.
Implementations: `packages/host/src/app/ipc.ts` (host), `app/Sources/BridgeShellCore/IPC.swift` (shell).

## Transport

- The shell starts the host with stdin and stdout as pipes; stderr goes to
  `~/Library/Logs/org.openlfcp.bridge/host.log`.
- One JSON object per line, UTF-8, `\n` at the end, at most 65 536 bytes. Blank lines are ignored;
  a longer line is dropped up to its `\n` (the host answers it with a `bad_line` reply).
- Every object has `"v": 1`. A side that gets another version, or a type it does not know, ignores
  it (the shell) or answers `bad_line` / `unknown_command` (the host).
- In `run --app` nothing but events and replies goes to stdout.
- stdin closing (the shell is gone), SIGTERM and SIGINT make the host shut down as for `shutdown`.

## Commands (shell → host stdin)

`{"v":1,"id":"<string>","cmd":"<name>", …}`; the shell numbers them, the reply echoes `id`.
The host runs them one at a time, in order.

| `cmd` | Fields | Host, MVP 0.6 |
|---|---|---|
| `pause` | — | writes STOP (`db/stop.ts`): no effect runs until `resume`. Permanent, survives restarts |
| `resume` | — | removes STOP; a run process that failed to start is tried again |
| `answer` | `questionId`, `choice` | the same `control_exec` admission as an answer in `C` (E-042), under the host's author; works with Obsidian closed. `result.state`, or `failed` with the row's code (`already_answered`, `stale_generation`, …) |
| `retry` | `bindingId` | the menu's [Try again] (E-008): op `retry-helper` through the same `control_exec` admission and limits (E-043: once per 15 minutes, needs-attention after three failures in 24 hours). Replied as `answer`; too soon is `failed` `not_permitted` |
| `legacyNoticeSeen` | — | the person closed the notice of a bridge of 0.5 (`legacy05` event); it is not shown again |
| `check` | `autostart?` (the shell's SMAppService.Status) | the Check window: `result` has one row per check — `tcc`, `signature` (+ `artifactSliceId`), `server`, `clock`, `manifest` (+ `certState`, `certTestMode`), `autostart`, `control` (writes to `C`, + `at`) — each `{state: ok \| error \| unknown, code?}`. Codes: TCC reasons, gate reasons (`nested-cdhash`, `withdrawn`, …), `unreachable`, `server_429`, `clock_behind`, `commit_failed`, `rejected`, `no_write` (unknown: nothing written yet), `write_pending` (unknown: the last write is not acknowledged by `C` yet); `probe_failed` when a check threw. `autostart`: `ok` when `enabled`, else `error` with the status (`requiresApproval`, …); `unknown` without it. `signature` is `unknown` (`no-artifact-manifest`) when the gate stopped before it |
| `export` | `path` (absolute, `.zip`) | writes the diagnostics zip (`diag-schema v1`, A§11) there; `result.path`. A relative path or another extension: `bad_arguments`. The path is never logged |
| `remove` | `bindingId`, `ack?` (bool) | Remove from Reminders (A§6.3), replied at its outcome, after the wait for started effects (up to 60 s): `failed{detail: "unresolved_work", data: counts}` until a repeat with `ack: true`; `ok{state: "applied", detail?: {markerRetired: false, reason}}` when the marker stayed |
| `depart` | `op`: `uninstall` \| `disconnect`, `ack?`, `anyway?` (bool) | Uninstall… / Disconnect from Obsidian… (A§6.3, `control/depart-op.ts`): Remove with ack on every section, then `lifecycle = {op: uninstall, bindings, at}` in every `C` (also with no sections). Replied at the admission: `ok{op, state}` (`removing`, or the phase of the one already open), or `failed{detail: "unresolved_work", data: counts}` — the counts of all sections summed, one confirmation: repeat with `ack: true`; nothing starts before it. The phases come as `departure` events. While `lifecycle` waits for every `C` to show the record (the plugin is away, `C` unreadable), `depart` again with `anyway: true` («Remove anyway») ends the wait (also a Remove's wait for an unreadable `C`, once its section is unbound); the record stays in `C` for the plugin's next open. At `done`: `uninstall` writes STOP first, and the row ends only after it (a failed write is retried; a restart finishes it) (the shell then removes the login item, the data, runs `tccutil reset`, trashes the app); `disconnect` retires the base installation (`connect.base` gone, installations `retired`), restarts the run process and keeps app and host running. The other op while one is open: `failed` `not_permitted`. The row is a `lifecycle_ops` row with no binding, so a restarted host resumes it |
| `shutdown` | `reason`: `update` \| `quit` \| `logout` | at once, also while the run process starts: no new effect or retry starts (not even inside the pass in flight), what is in flight finishes, exit 0. **Never writes STOP**: syncing continues at the next start |
| `openURL` | `url` (`lfcp-bridge:` only) | `lfcp-bridge://connect?…#link=…` starts or resumes the base connection (architecture §4.1, `src/app/connect.ts`), `result.handled: true`; what follows comes as `pairing` and `callback` events. Another `lfcp-bridge:` URL: `result.handled: false` |
| `codeIdentity` | `requestId` (a `codeCheck` id); `arch` (`arm64` \| `x86_64`), `valid` (bool), `detail?`, `shell` (cdhash), `nested: [{path, cdhash}]` — or `error` alone | the answer to `codeCheck`: taken at once, never behind the queue (a start waits for it). Cdhashes are 40 lowercase hex (`kSecCodeInfoUnique`) |

No command waits for the run process to start. A command that fails while it runs (for example
STOP cannot be written) gets `reply{ok:false, error:{code:"failed", detail:<error code>}}`; the
next command runs as usual.

**Deadline.** 60 s from the shutdown cover a start in progress and the stop. Past them the host
exits at once with code 1, without releasing `run.lock` or closing `bridge.sqlite` under work that
still runs: committed rows are durable, an effect in flight stays `effecting` for the next start's
recovery, and the next host takes over the lock of the dead pid.

`openURL` carries the base link's secret in its fragment: neither side logs it, and no error reply
repeats a field's value.

## Events (host stdout → shell)

| `type` | Fields | When |
|---|---|---|
| `hello` | `version`, `pid` | first line, once |
| `status` | `state`, `reason?`, `sections: [{bindingId, title, state}]` | after hello, and on every change of state |
| `question` | `questionId`, `bindingId`, `kind`, `counts` (`{name: number}`), `items` (titles), `options` (the answers it takes), `actor?`, `resolved?` | a question opens or goes away (E-042) |
| `needsAttention` | `bindingId`, `code` (architecture §7.3) or `null` | a binding starts or stops needing attention (E-043) |
| `departure` | `op`: `uninstall` \| `disconnect`, `state`: `removing` \| `unresolved` \| `lifecycle` \| `done`, `counts?`, `sections?` | a departure's phase (E-035): `removing` (Remove of the sections; a section no `C` takes keeps it here), `unresolved` (work that came after the admission, `counts`: repeat `depart` with `ack: true`; nothing more is removed before), `lifecycle` (waiting until every `C` shows the record, or `depart{anyway}`), `done`. Sent again after a host restart that resumes an open departure, so the shell never loses its place. `sections` (on `lifecycle` and `done`, E-035b: the partial outcomes for the Uninstall summary, A§6.3): one entry per section that took part in this departure (a section removed earlier is not listed; the membership is kept across restarts), `{binding, listTitle, markerRetired, reason?}`, read from that binding's own Remove row, so the same event after a restart and before the shell deletes the data (a finished uninstall tells `done` with its `sections` again at the next host start). `markerRetired: false` with `reason` (`transport_not_ok`, `no_marker`, `unknown`…) means the hidden service reminder stays in `listTitle` (e.g. «LFCP · Home»); `listTitle` is `null` when not known |
| `reply` | `id` (or `null` for an unreadable line), `ok`, `result?` / `error: {code, detail?, data?}` | one per command line |
| `pairing` | `state`: `code` (+ `code`) · `waiting` (+ `reason: network`) · `connected` · `failed` (+ `reason`: `rejected`, `expired`, `invalid_link`, `refused`, `already_connected`, `other_account`) | the base connection: the code window «Your code: … Confirm it in Obsidian.» → «Connected.»; `code` is sent again after a host restart while the request waits |
| `legacy05` | `lists` | a bridge of 0.5 was found: once TCC is granted its `lists` bindings were unbound (the markers are retired, the lists and reminders stay; its installations are not revoked, a person does that in Obsidian — architecture §5.3, E17). The shell shows «LFCP Bridge 0.6 connects differently. …» (UX М1.5) and answers `legacyNoticeSeen`; until then the event comes again at every start |
| `callback` | `url` (`obsidian://openlfcp-bridge?…`) | the shell opens it: `request-ready`, `already-connected`, `other-account` (with `vault`, `attempt`; `already-connected` also `c`, the base's C), and `app-ready` (none) once, the first time the transport works (TCC granted). No secrets |
| `codeCheck` | `id`, `paths` (bundle-relative Mach-O files of the host's slice) | the write gate (A§9.1 (3)–(5)): before the first start of the helper and before every restart. The shell answers with `codeIdentity`: `SecStaticCodeCheckValidity` (strict, nested code) of its bundle, its running cdhash, and the cdhash of each path for its arch (`app/Sources/BridgeShellCore/CodeCheck.swift`). No answer in 60 s → preview |

`status.state`: `starting` (before the run process), `running`, `paused` (STOP is set),
`unavailable` (the run process could not start; `reason: start_failed`), `running` with `reason: update_bridge` (a `C` whose profile is newer than this bridge knows is paired: the bridge does not open it and runs none of its requests; the menu says «Update LFCP Bridge», architecture §3.5a), `stopping` (after
`shutdown`, `reason` is the shutdown reason).

`error.code`: `bad_line`, `unknown_command`, `bad_arguments`, `not_implemented`,
`shutting_down`, `failed`.

Tests inject `check` failures through the host's check probes (`AppHostOptions.check`,
`src/app/check.ts`); no injection code or switch ships in a release build.

## Shell side

- The host is restarted after an unexpected exit with a back-off of 1, 2, 4 … 60 s; a host that ran
  for 60 s starts the count again. Nothing is restarted after `shutdown`.
- `shutdown`: the shell waits 70 s for the exit, then SIGTERM, then SIGKILL after 5 s.
- Quit → `shutdown{quit}`; logout or power off → `shutdown{logout}`; installing an update (Sparkle,
  E-056) → `shutdown{update}`.
- `lfcp-bridge://` URLs go only to a host that said `hello` and has not exited since; until then they
  wait (at most 8). A host that exits before its `hello`, or whose stdin refuses the line, does not
  take them: the next host gets them after its `hello`.
- The shell drops any host line longer than 65 536 bytes, however the pipe split it.
- `pairing` events show the code window (`app/Sources/BridgeShellCore/Connect.swift`); the shell
  opens a `callback` only when it starts with `obsidian://openlfcp-bridge?`. The menu's
  "Paste connection link…" takes the clipboard's `lfcp-bridge://connect?…#link=…` and hands it over
  as an opened URL.
