# Self-hosted macOS 27 runner (`lfcp-macos-27`)

A§9.2, A§9.3a, R-601 (E-065). GitHub has no macOS 27 image, so `certify.yml` can certify 27.x only on a Mac we run
ourselves. The setup below gives `certify.yml` (and `native.yml` of openlfcp/obsidian) a runner with the label
`lfcp-macos-27`. The scripts are in [`scripts/self-hosted/`](../../../scripts/self-hosted/).

## Model

- **Throwaway VMs, not the owner's account.** Certify installs the candidate into `/Applications`, writes TCC rows
  and uses Reminders. Every job therefore runs in a fresh clone of a golden [Tart](https://tart.run) VM (macOS 27.x,
  user `admin`, SIP off, TCC as on GitHub's images), and the clone is deleted after the job. The VM host keeps SIP on
  and gets nothing installed system-wide (Tart and packer live in `~/.local`).
- **One job per runner.** The runner is registered just in time (JIT) for a single job and exits after it; the VM
  powers off and is deleted.
- **Its own label.** Only `lfcp-macos-27` (plus `self-hosted`, `macOS`, `ARM64`) is put on these runners. `certify.yml`
  accepts only the four known labels in `runners`, and runs a self-hosted job only from `workflow_dispatch`
  (never from `push` or the nightly schedule).
- **No token on the Mac.** `lfcp-runner-once` runs on a machine that has `gh` with admin rights on the repository,
  mints the JIT config there and pipes it over ssh to `run-once.sh` on the VM host. The config is single-use. It is written to a
  mode-600 launcher script on the VM host (`/tmp/lfcp-run-once-<timestamp>.sh`) until the batch ends, then that script is
  deleted; after an interrupted batch delete the leftover script by hand (an unused JIT config expires and is useless
  once its job is taken). The VM host never holds the repository admin token, which stays on the dispatch machine.
- **macOS 27's user TCC.db** is in `/private/var/containers/Data/ProtectedSystem/<UUID>/...`, writable with sudo. Every
  script that touches it resolves the path through `scripts/lib/tccdb.sh` (macOS ≥ 27 only; 15 and 26 keep
  `~/Library`).

## Requirements

- An Apple-silicon Mac on power, awake for the run (`run-once.sh` holds `caffeinate -i`), with about 35 GB free for
  the image and the golden VM (APFS clones are copy-on-write), and 8 GB of memory and 6 CPUs per job VM. One VM at
  a time.
- `tart` and `packer` (with the tart plugin) in `~/.local/bin`; key-only ssh from the dispatching machine.
- The dispatching machine needs `gh` with admin rights on the repository (the runner registration endpoint), and ssh to the VM host.

## One-time setup on the VM host

```sh
D=~/.local/share/lfcp-runner
mkdir -p "$D"
cp scripts/self-hosted/* "$D"/            # run-once.sh, vmssh.sh, build-golden.sh, prepare-golden.sh, ...
cp scripts/lib/tccdb.sh "$D"/                 # the shared TCC.db resolver build-golden.sh copies into the VM
ssh-keygen -t ed25519 -N '' -f "$D/vm_key"   # the key the VMs accept
```

## Build the golden VM

```sh
"$D"/build-golden.sh [image] [runner-version]
```

Default image `ghcr.io/cirruslabs/macos-golden-gate-vanilla:27.3`. The script clones it as `lfcp-golden-27`, installs
the key, runs `prepare-golden.sh` (Command Line Tools, rustup, `gh`, the Actions runner unconfigured, no sleep),
disables SIP (`disable-sip.pkr.hcl`: Recovery, `csrutil disable`) and applies `configure-tccdb-macos-27.sh` (the TCC
rows of GitHub's macOS 27 image: full-disk access for `/bin/bash` and sshd, in the system database and in the user
database). It is re-runnable and rebuilds from the image. `vm-check.sh` run inside the VM prints the rows. Rebuild
when the macOS minor or the runner version changes; the certified macOS version is the one in the golden VM
(`sw_vers` in the report).

If a job runs out of disk (the image has about 10 GB free after the tools), grow the disk in `build-golden.sh`.

## Run a certification on `lfcp-macos-27`

1. Start a runner for the repository (the job waits in the queue for the label until a runner takes it, so the order
   does not matter):

   ```sh
   scripts/self-hosted/lfcp-runner-once -H <vm-host> -R openlfcp/bridge        # or LFCP_RUNNER_HOST=<vm-host>
   scripts/self-hosted/lfcp-runner-once -H <vm-host> --status                  # VMs, disk, our runners on GitHub
   ```

   Use `-R openlfcp/obsidian` for the `native.yml` run; `-n <count>` starts several runners one after another.
2. Dispatch `certify.yml` with `runners` containing `"lfcp-macos-27"` and, for the four native IDs,
   `obsidian_runs` = `{"lfcp-macos-27": <native.yml run id>}` (the job downloads the artifact `native-lfcp-macos-27-*`).
3. The runner takes one job and powers the VM off; `run-once.sh` then deletes the clone. A runner nobody used is not
   removed by this; see cleanup.

Each job needs its own runner. Obsidian's `native.yml` in L6 mode runs two jobs on the label (`server`, then
`native`), so start two runners for it (`-n 2`); bridge's `certify.yml` runs one (`stand`).

The first green proof on macOS 27.3 (2026-12-31, candidate `release.yml` run 52497771222): obsidian `native.yml`
run 52919231355, then bridge `certify.yml` run 52922091557 (`certify-report-lfcp-macos-27`); `stand` took 75 minutes.

## Cleanup

- A finished or timed-out job (`LFCP_JOB_MAX_S`, default four hours) deletes its VM (`run-once.sh` trap). Check with
  `lfcp-runner-once --status`.
- Stale VMs on the host: `tart list`, then `tart stop <name>; tart delete <name>` for `lfcp-job-*` clones. Never delete
  `lfcp-golden-27` except to rebuild it.
- A runner that never got a job stays registered until GitHub drops it (JIT runners are removed after the job or
  after a day without one); remove it earlier with `gh api -X DELETE repos/<repo>/actions/runners/<id>`
  (ids: `gh api repos/<repo>/actions/runners`).
- Logs: `/tmp/lfcp-run-once-<timestamp>.log` and `/tmp/lfcp-job-*.tart.log` on the host.

## Security notes

- The repositories are public and certify runs only from `workflow_dispatch` by someone with write access; fork pull
  requests never reach the label.
- The VM runs untrusted-by-default code of the repository, so it is disposable: no secrets in the golden image, a
  fresh clone per job, deleted afterwards. The runner's `sudo` is passwordless inside the VM only.
- Do not add the label to a persistent runner, and do not put a registration token or PAT on the VM host.
