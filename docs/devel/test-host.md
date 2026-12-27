# The test host

A test-only entry point that starts the bridge host on the fake Reminders account, for the L2 tests
of other repositories (openlfcp/obsidian's first): a real host process with its real IPC, against
the reference server, without the macOS app, the helper or EventKit.

- Source: `packages/host/test-host/` (`main.ts`, the entry; `process.ts`, its run process).
- It is outside `packages/host/src`: `tsc` does not build it into `dist/`, `scripts/bundle-host.mjs`
  does not put it in the app's `host.mjs`, and the product CLI (`lfcp-bridge`) cannot reach it.
- Its tests are `packages/host/test/test-host.live.test.ts` (connect, shutdown) and
  `packages/host/test/test-host-questions.live.test.ts` (questions). CI runs both on every runner
  (`ci.yml`, job `test-host`).

## What it runs

It runs `lfcp-bridge run --app` itself (`main` in `src/commands.ts`). That covers `run.lock`,
`bridge.sqlite`, the base connection over IPC `openURL`, `support.sock` and the shutdown. Two things
differ from the app:

- The run process (`test-host/process.ts`) opens `FakeTransport` instead of the helper. It runs
  every active installation, with the C client of each one, the menu's routing and the preview and
  Turn on ops.
- The write gate's decision is fixed by `--gate` instead of the OS manifests (A§9.1). The default
  is `certified`, so writes are on. `uncertified` and `unavailable` turn writes off.

Left out: the helper and its supervisor, Uninstall and Disconnect (Departure), and fault injection.
The fake account lives as long as the process does. A restart of the run process (for example, after
the base connection) keeps it.

## Running it

```sh
node bridge-test-host.mjs --server <ws url> --state <dir> [--gate certified|uncertified|unavailable]
```

- `--server`: the LFCP server's WebSocket URL. The host first checks `/health` on the same host
  (`ws:` → `http:`, `wss:` → `https:`) for up to 10 s.
- `--state`: the data directory (`LFCP_BRIDGE_HOME`), with the logs under `<state>/logs`. The host
  writes nothing outside it: not `HOME`, not `TMPDIR`.
- stdin and stdout carry the shell's channel (`docs/reference/app-ipc-v1.md`): commands in, events
  and replies out, one JSON object per line. Diagnostics go to stderr.
- When the run process is running, the host prints one more line of its own:

  ```json
  {"v":1,"type":"test-host-ready","pid":1234,"state":"/abs/state","server":"ws://127.0.0.1:8080/v1/ws","gate":"certified","instance":"…","version":"0.5.0"}
  ```

  `instance` is the bridge instance id, which the C client writes in `service.instance`.
- To connect, the test plugin creates C (initialized with an attempt), its Identity Resource with C
  in the roster, and a pairing session J. It then sends the connect link as the shell would:

  ```json
  {"v":1,"id":"1","cmd":"openURL","url":"lfcp-bridge://connect?attempt=…&vault=…&c=<hex>&root=<hex>&j=<hex>#link=…"}
  ```

  The host answers with `pairing` events (`state: "code"` carries the code that the plugin compares
  with the request it sees in J). Once the plugin approves (Service, `[C]`, approval record role
  `base`), the host reports `pairing` `connected`, restarts its run process, and writes `service` in
  C. The live test shows the whole sequence.
- To stop it, send SIGTERM, SIGINT or the IPC `shutdown` command (`{"v":1,"id":"2","cmd":"shutdown","reason":"quit"}`), or close stdin. The host stops
  and exits 0, leaving no `run.lock` or `support.sock` behind.
- Exit 2 means bad arguments, or the server did not answer `/health`.

## Raising a question: `test-host.raise-hold`

Commands on stdin whose `cmd` starts with `test-host.` are the test host's own (`test-host/commands.ts`);
every other line goes to the shell's channel. They are answered with the channel's reply shape.

```json
{"v":1,"id":"3","cmd":"test-host.raise-hold","section":"<64 hex chars>","titles":["Buy milk","Call Ann"]}
{"v":1,"type":"reply","id":"3","ok":true,"result":{"binding":"…","anomalyId":"…","snapshotHash":"…"}}
```

- It sets a real `guard_mass_unlink` hold with its anomaly snapshot (one `deleted_in_apple` item per
  title) on the binding of `section`. The C client then publishes a real A§7.2 question
  in `C.questions` within one tick (5 s): `kind` `unlink-deleted`, `counts` `{"deleted_in_apple": n}`,
  `options` `["accept","recreate"]`, up to 5 titles as examples. Answers written to `C.answers`
  (`choice` `accept`) go through control_exec like the shell's.
- `section` is any 64-hex resource id. If it has no binding, the command binds a fake one (state
  `pending_dry_run`: no pass runs over it). Errors: `bad_section`, `bad_titles`, `not_connected` (the
  base connection is not made yet), `unknown_command`.
- Raising it again with other titles changes the held set: the old question is superseded and a new
  one is asked, so an answer to the old one is `rejected{snapshot_changed}`. The same titles give the
  same set and ask no new question while the hold stands. A second answer to an answered question is
  `rejected{already_answered}`.
- No pass runs over these bindings, so the harness consumes the acceptance an `accept` records
  (A§7.1) within 200 ms, which ends the answer as `applied`. `recreate` needs a real pass and is not
  served.
- `test-host-questions.live.test.ts` shows the whole sequence with two plugin devices.

### Opening C as a plugin device

`openControl` on a device (the plugin's `LfcpRuntime.openControl`, `SectionHost.openControl`) never
fetches anything: it needs C's Control Chain and its DEK already stored on that device, and answers
false ("no chain") for ever without them. The device has them only when the root has registered it in
C (a `DEVICE_GRANT` in the chain, a key package for the device, both sent) and the device has then
run `syncChain` and `fetchDeks` with its own keys. A test device that skips this, or runs it before
the root's records are sent, never opens C; waiting longer does not help (the E-026 run waited
120 s). `secondDevice` in `packages/host/test/support/test-host.ts` shows the setup, and retries
the sync for up to 60 s. On the ubuntu runner a device set up this way sees the question within
seconds.

## Packing it for another repository

`scripts/test-host-pack.mjs` builds a directory that runs with `node` alone, outside this checkout:

```text
<out>/bridge-test-host.mjs        the entry, bundled by scripts/bundle-host.mjs
<out>/node_modules/better-sqlite3 its only external module, with this platform's native module
<out>/test-host.json              repository, commit, sdk-ts commit (null: SDK from npm), platform, Node version
```

- `node scripts/test-host-pack.mjs --out DIR [--sdk-ts DIR]` runs the whole chain in a fresh
  checkout: `pnpm install --frozen-lockfile` and `tsc -b`, then the bundle. Only if the checkout has
  an `sdk-ts.lock` does it first pack the SDK at that commit from an sdk-ts clone (`--sdk-ts`,
  default `../sdk-ts`; see `docs/devel/sdk-pin.md`).
- `node scripts/test-host-pack.mjs --out DIR --installed` is for a checkout that is already
  installed: it runs `tsc -b`, then builds the bundle.

The native module matches the platform and the Node ABI the pack ran on. Run the pack with the same
Node major version (`.node-version`) that runs the tests.

Another repository pins the bridge by commit, the way this repository pins sdk-ts, for example with a
`bridge.lock`:

```json
{ "repository": "openlfcp/bridge", "commit": "<full sha>" }
```

Its CI then does the following:

1. Check out openlfcp/bridge at the commit in `bridge.lock`.
2. Only if that checkout has an `sdk-ts.lock`: check out openlfcp/sdk-ts at its commit (sparse:
   `packages`) and pass it as `--sdk-ts` below.
3. Set up pnpm and the Node version from the bridge's `.node-version`.
4. Run `node scripts/test-host-pack.mjs [--sdk-ts <sdk-ts checkout>] --out <dir>` in the bridge
   checkout.
5. Start `node <dir>/bridge-test-host.mjs` from its tests, as `test-host.live.test.ts` does.

The host keeps its own SDK pin: it runs as a separate process, so the consumer's SDK version does
not have to match it.
