# Minsky Cockpit Tray

macOS menu bar app for controlling the Minsky cockpit daemon.

## Prerequisites

- **Rust toolchain** (for Tauri v2). Install via [rustup](https://rustup.rs/):
  ```bash
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  source "$HOME/.cargo/env"
  ```
  Verified working with `rustc`/`cargo` 1.96.0 (any recent stable should work).
- **Bun** (the repo's runtime) — already required by the parent project. The app
  spawns the daemon via `bun run src/cli.ts cockpit start` (the source entry, in the
  repo root), so `bun` must be resolvable on PATH; the `minsky` CLI on PATH is only
  used as a fallback to locate the repo root (the launchd plist's `WorkingDirectory`
  is tried first). The app augments PATH with `~/.bun/bin`, `/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, and the standard system dirs, mirroring the
  launchd plist.
- **The cockpit daemon** does **not** need to be installed via `minsky cockpit install`
  for the menu to work: the app owns the daemon's lifecycle directly (see _Daemon
  lifecycle_ below). `minsky cockpit install` (launchd) is retained as an optional,
  opt-in **headless** mode for running the daemon without the menu-bar app.

> Note: `cockpit-tray/` is a standalone package, **not** part of the root Bun
> workspace (`packages/*`, `services/*`). Always run `bun install` from inside
> `cockpit-tray/`, not from the repo root.

## Development

```bash
cd cockpit-tray
bun install
bun run dev
```

## Build

```bash
cd cockpit-tray
bun install          # installs the Tauri CLI + JS deps (standalone — see note above)
bun run build        # == `tauri build`
```

This produces (arm64 / Apple Silicon):

- `src-tauri/target/release/bundle/macos/Minsky Cockpit.app` — the app bundle
- `src-tauri/target/release/bundle/dmg/Minsky Cockpit_<version>_aarch64.dmg` — a DMG (also emitted; unused for local install)

The first build is slow (it compiles the full Rust dependency tree, ~hundreds of
crates). Subsequent builds are incremental (~20s).

## Install (local, single-principal)

**For deep-link / URL-scheme verification, use the lean installer.** It builds
APP-ONLY (`tauri build --bundles app` — no DMG, so no macOS installer-window
popup), installs into `/Applications`, registers with Launch Services, and clears
quarantine:

```bash
cockpit-tray/scripts/install-local.sh                # full install
cockpit-tray/scripts/install-local.sh --binary-only  # fast iterative re-install (swap inner binary only)
```

> `tauri dev` (`bun run dev`) is the normal loop for ALL tray work EXCEPT
> deep-link testing — the `minsky://` scheme only registers for a bundled app
> installed in `/Applications` (a macOS Launch-Services constraint, not a Tauri
> one), so deep links can't be exercised under `tauri dev`. See the Deep-link
> section below.

To install a bundle you built by hand instead (note that a full `bun run build`
also emits a `.dmg` you don't need for local install):

```bash
cp -r "src-tauri/target/release/bundle/macos/Minsky Cockpit.app" /Applications/
```

### First launch — unsigned-app gatekeeper warning

The app is **not code-signed or notarized** (it is distributed unsigned). On first
launch macOS Gatekeeper will block it as from an "unidentified developer". Either:

- **Right-click** `Minsky Cockpit.app` in Finder → **Open** → **Open** in the dialog
  (one-time per install), or
- Clear the quarantine attribute from the terminal:
  ```bash
  xattr -dr com.apple.quarantine "/Applications/Minsky Cockpit.app"
  open "/Applications/Minsky Cockpit.app"
  ```

After the first approved launch, the app opens normally.

## What it does

- Shows a menu bar icon (Minsky logo, template-tinted to match light/dark mode)
  with the cockpit daemon's status (running / stopped / starting / port-conflict)
- Polls `http://localhost:3737/api/health` every 5 seconds (each poll on a fresh
  connection)
- Menu actions: Open Cockpit (in-app window), Open in Browser, Start/Stop/Restart
  Daemon, Quit
- Keeps the served cockpit-web bundle fresh automatically (rebuilds at startup and
  on source changes) so the operator never sees a stale UI after pulling main —
  see _Bundle auto-rebuild_ below
- Keeps the running daemon fresh against **backend** source automatically (restarts
  a stale adopted daemon at startup and on backend `.ts` changes) so new widgets /
  routes are never silently missing, with a "Daemon uptime" line showing currency —
  see _Backend auto-restart_ below

### Daemon lifecycle (supervisor model, ADR-014)

The tray app is the **canonical owner/supervisor** of the cockpit daemon:

- **Spawn** — on launch, if nothing is serving `:3737`, the app starts
  `bun run src/cli.ts cockpit start --no-dev-chromium --port 3737` as a managed
  child process (the **source** entry, matching the launchd plist — the `minsky`
  bundle has a web-bundle path bug), with the child's stdout/stderr
  appended to `~/.local/state/minsky/logs/cockpit-{stdout,stderr}.log`. The child
  runs in the **Minsky repo root** so `src/cli.ts`, the web bundle, and minsky's
  git-based repo-backend detection all resolve; the root is resolved
  from the launchd plist's `WorkingDirectory` (`minsky cockpit install`) or, failing
  that, by canonicalizing the `minsky` bin symlink (`<repo>/scripts/cli-entry.ts`
  → `<repo>`), requiring `src/cli.ts` to be present. If no repo root (or `bun`) can
  be resolved, the app refuses to spawn and the menu shows "Cockpit daemon: repo not
  found" / "Cockpit daemon: bun not found" rather than crash-looping.
- **Adopt** — on launch, if `:3737` is already served by our daemon (e.g. a manual
  `bun --watch ... cockpit start --dev` dev run), the app monitors that daemon via
  the health endpoint instead of double-spawning. Start/Stop/Restart then act on the
  actual running daemon. A listener on `:3737` that does _not_ answer our health
  endpoint is treated as a conflict (the app won't spawn over it or claim it).
- **Supervise** — a daemon the app spawned is respawned if it exits unexpectedly,
  throttled to once per 5s (mirrors launchd `KeepAlive` + `ThrottleInterval`). If
  another process of the same service has the port, the app adopts that one instead.
  It decides this from a health check made after the exit and from the process that
  holds the port, so the last answer of the exiting daemon does not count.
- **Take over** — when an adopted daemon stops answering and its port is free, the
  app starts its own after 45 seconds. The wait leaves room for a person who is
  restarting the daemon by hand. While something still holds the port, the app
  starts nothing.
- **Tear down** — quitting the app stops the daemon it spawned. An _adopted_
  (externally started) daemon is left running.
- **Login Item** — release builds register the app as a macOS Login Item so it
  (and thus the daemon) auto-starts at login. Remove it via System Settings →
  General → Login Items, or `osascript`/the autostart API. The entry is
  `~/Library/LaunchAgents/Minsky Cockpit.plist`. The autostart plugin writes it
  again at every start, and the app then sets `ProcessType` to `Interactive` in it.
  Without that key macOS gives the app, every service it starts and every command
  those run a low priority. `ps -axo pid,pri,comm` shows it: 20 is low, 31 and above
  is normal. macOS reads the entry at login, so a change applies from the next login.

The launchd path (`minsky cockpit install`) and the app honor a single invariant:
**one daemon owns `:3737` at a time** — whichever binds first wins; the other adopts
or defers. Don't run both in spawn mode simultaneously.

### Bundle auto-rebuild

The daemon serves the **pre-built production bundle** (`src/cockpit/web/dist`). On a
source checkout that bundle drifts stale when source changes (typically after
`git pull` lands new cockpit features), and the daemon would silently serve the old
UI. The tray keeps it fresh:

- **Startup pre-flight.** Before spawning the daemon, the tray compares
  `src/cockpit/web/dist/index.html`'s mtime against the newest source mtime under
  `src/cockpit/web/**` (skipping `dist`, `node_modules`, `.git`). If source is newer
  — or `dist` is missing — it runs `bun run cockpit:build` from the repo root first.
- **Runtime watcher.** While the daemon runs, a debounced (~500ms) filesystem watcher
  on `src/cockpit/web/**` rebuilds the bundle on any source change. The watcher
  ignores `dist`/`node_modules`/`.git`, so the rebuild's own `dist` writes don't
  re-trigger it. A fresh bundle is picked up on the next browser refresh (the daemon
  is not restarted — Express serves `dist` from disk per request).
- **Source-presence gate.** All of the above is gated on a source checkout being
  present. A packaged / no-source install skips every rebuild path and serves the
  bundle shipped with the app — no error, no staleness warning.
- **"Last build" line.** The tray menu shows a dropdown line with the last build's
  outcome (timestamp on success; the error summary on failure) so staleness can be
  confirmed or ruled out at a glance.
- **Build failures.** A runtime rebuild failure keeps the daemon serving the prior
  bundle and shows `Build FAILED (...) - serving prior bundle`. A startup failure
  with **no** prior bundle to serve refuses to spawn (`Cockpit daemon: start failed`) and
  shows `Build FAILED (...) - nothing to serve`. Full build output is appended to
  `~/.local/state/minsky/logs/cockpit-build.log`. A failure also fires a macOS
  **notification** (OS toast) with the error summary, in addition to the
  status label and "Last build" line. The toast requires notification permission
  (requested best-effort on first launch); if it's denied, the label + "Last build"
  menu line remain the reliable surface.

### Backend auto-restart

The **server-side** complement to the bundle rebuild above. The daemon loads its
widget registry and route table **at process start**, so when backend source
changes (`src/cockpit/server.ts`, `widget-registry.ts`, `widgets/**`, `config.ts`,
`types.ts`) the running daemon is stale — newly-registered widgets return
`Widget not found` until the process restarts. Because the daemon is spawned from
**source** (`bun run src/cli.ts`), a plain process restart picks up backend changes
with **no build step** (unlike the web bundle, which must be rebuilt). The tray
keeps the daemon current:

- **Startup staleness (adopted daemon).** When the tray adopts an already-running
  daemon, it reads that daemon's start time (`ps -o etime=`) and compares it against
  the newest backend-source mtime across every watched root — `src/**` plus each
  discovered `packages/*/src` — excluding `web/**`,
  `node_modules`, `.git`, `dist`, the fixture/mock/test directory family, and
  `*.test.*` / `*.spec.*` files. If source is newer — the daemon predates the current
  code — the tray restarts it before reporting ready. This catches a
  long-running daemon that missed merged feature PRs. A daemon
  the tray spawns fresh is trivially current, so no check is needed there.
- **Runtime watcher.** The tray listens for changes to backend modules
  (`.ts`/`.mts`/`.cts`/`.json`) and independently compares local Git revisions.
  Both paths exclude `web/**`, tests and the directories listed above. The first
  native batch for a new revision also checks the other files in that revision.
  When notifications are missing, the comparison uses the first observation
  of the revision as the change time. It cannot recover an uncommitted edit
  that produced no notification. A source install without Git compares bounded
  file metadata instead. Neither check pulls upstream changes.
- **When to expect a restart.** A change joins a pending restart. The supervisor
  drops a request if its managed child started after the change. An adopted
  process has no precise spawn time. The tray logs comparison failures and
  recovery to [the tray log](#tray-log) and retries from the last complete
  baseline. Native notifications continue during comparison failures, but can
  also be missed. A failed watcher startup leaves no runtime coverage.
  See the [operator dev loop](../src/cockpit/CLAUDE.md#operator-dev-loop)
  for timing, limits and how to verify the running code.
- **Why the roots are trees, not a list.** The daemon is
  `bun run src/cli.ts`, so its import closure is `src/**` plus `packages/**`. The
  watcher therefore covers the whole `src/` tree and each package's
  `packages/*/src`, including a package added while the tray runs (it watches
  `packages/` and keeps only changes under a package's `src/`), and its module class includes `.json` as well as `.ts`. Watching
  only a subdirectory such as `src/cockpit` leaves most of the closure unwatched
  (`src/adapters`, `src/mcp`, `src/generated`, …), and a `.ts`-only module class
  misses the generated `.json` imports even where they are watched. A tree root is a
  superset of the closure by construction and cannot drift as new subdirectories
  appear; the cost is a spurious restart on an edit to a `src/` module the daemon
  never loads, which the debounce absorbs and which is far cheaper than serving
  stale code with nothing to notice.
- **Source-presence gate.** Like the rebuild path, all of the above is gated on a
  source checkout; a packaged / no-source install skips it.
- **"Daemon uptime" line.** The tray menu shows how long the daemon has run plus the
  source mtime it was started against (`Daemon uptime: 3m 12s (src @ 14:30:00 UTC)`),
  so operators can confirm "is my daemon current?" without inspecting
  `ps -p <pid> -o lstart`.
- **Restart-failure surface.** If a restarted daemon crash-loops (e.g. a syntax error
  in `server.ts` makes the new process fail to bind), the status line shows
  `Cockpit daemon: start failed: <stderr tail> (see logs)` rather than a silent "stopped".
- **Restart confirmation.** Clicking **Restart** on a daemon's submenu
  fires a macOS notification naming what was restarted — `Restarted MCP daemon`
  ("Serving :\<port\>."), or `Could not restart MCP daemon` carrying the status
  line's reason. The success toast exists because a restart that hit the wrong
  daemon would otherwise look exactly like one that worked.

  The success toast waits for a **healthy poll**, not for the spawn: a daemon
  that crash-loops on bind is spawned and dead moments later, so reporting at
  spawn time would call that a success. Typically one or two 5s ticks. The two
  outcomes already settled before any poll — a restart refused over a foreign
  listener, and a spawn that never started — report immediately instead of
  waiting. A daemon stuck `starting...` reports failure once the confirm window
  elapses, so a click always gets an answer.

  Only the menu click notifies: a source-change auto-restart would toast on every
  save, and the not-ready watchdog already raises its own alert.

### Transfer Reviewer or package lifecycle offline

For separate native PostgreSQL roles see the [database handoff](local-database.md).

The tray reads `local-service-ownership.json` once at startup from its absolute
`MINSKY_STATE_DIR` or, by default, `~/.local/state/minsky`. Use the directory
seen by the **login app**. A shell override may point somewhere else. A missing
file selects both native defaults. Each field independently accepts `native`
or `external`. For example, this delegates Reviewer alone.

```json
{ "version": 1, "reviewer": "external", "packageLifecycle": "native" }
```

Cockpit checks the same selection on each Reviewer status poll. Keep Cockpit
and the tray on the same state directory. Change ownership only offline as
described below, since a running tray retains its startup selection. Leave
`MINSKY_REVIEWER_HEALTH_URL` unset for this check. An explicit override still
probes just that URL and bypasses ownership selection.

With a local deployment and external Reviewer, Cockpit checks `/health` on the
cluster's port (51284) and at the public address, and leaves out the tray's restart
history. If only the public check fails, check the tunnel's destination. If the local
check fails, check the Reviewer in the cluster while keeping the native one stopped.
The commands that move the public address are in
[The Reviewer's public address](../docs/reviewer-address.md).

An unreadable, linked, malformed or unsupported record, or a relative state
path, shows a repair notice, omits Reviewer and disables package lifecycle on
new Ops children. Keep external work off until the record is fixed and the tray
has restarted. A missing file after a restore can silently restore native defaults.

1. Keep external work and ingress disabled. Drain affected native work, stop the
   affected services and confirm they exited. Quit the tray and verify no old
   tray, adopted process, login item or legacy `local.minsky.reviewer` job can
   restart them. Quit alone cannot establish this. Do not rely on a menu Stop
   surviving a restart.
2. Back up the prior selection. Write the complete JSON to a private regular
   file beside the destination and rename it into place atomically. Set
   `packageLifecycle` to `external` to delegate that loop. Start only a
   compatible tray with the same state directory.
3. Verify each requested exclusion before enabling any external work.
   For Reviewer, expect the external notice and no Reviewer controls. Confirm
   independently that the native listener and launchd job are absent. The tray
   leaves even an existing Reviewer alone, including on Quit.
   For package lifecycle, expect native Ops running and **package: disabled**
   after a fresh poll. Check the expected local Ops PID and its
   `127.0.0.1:48767/health` response. Require one `package-lifecycle` row with
   `enabled`, `scheduled` and `isRunning` all false and verify the other host
   loops retain their settings. An adopted Ops process keeps its original
   environment. If active, unknown or missing, keep external work off, identify
   and drain the incumbent, restart native Ops and check again.
4. Repeat the checks after a controlled restart. Health JSON and a port holder
   cannot authenticate ownership or prove another worker is absent. Require
   independent confirmation from the service owner before activation.

**Updates and rollback.** The local installer quits the app and replaces the
bundle or just its executable. Neither path writes this state file. Treat each
update as an offline handoff and recheck the running version and exclusions.
Older binaries ignore the file. Never launch one, including through login or
a deep link, while any external owner is active. There is no downgrade lock.

To roll back, disable external ingress and scheduling, drain the external work
and confirm the owner is stopped and cannot restart. Keep the exclusions until
then. Drain and stop affected native Ops, quit the tray, restore the prior file
or set the returning role to `native`. Remove the file only to restore **both**
defaults. Restart and verify the native Reviewer listener and/or fresh Ops
loop settings before resuming work. Native restores the daemon defaults and
inherited configuration, including any independent loop overrides.

### The reviewer entry

When native, the **Reviewer daemon** entry runs the PR reviewer (`minsky-reviewer[bot]`) on
port 3000: `bun scripts/local-start.ts` from `services/reviewer`, so the
service's `.env.local` loads. It differs from the other two entries in three
ways:

- **Stop and Restart wait for in-flight reviews.** The tray polls `/health`
  for `inflightCount` to reach zero, up to 290s. Start cancels this wait in
  place. The tray then sends TERM to the launcher, which forwards it to Reviewer.
  The tray allows 300s for the application to drain (default 280s) before forcing
  termination. Menu Quit skips the preflight and waits for the drain. For both
  Reviewer and Ops, Start after TERM requests one replacement after exit and
  port release. Other daemons stay supervised during a Stop or Restart.
- **Nothing restarts it on a source change.** Only the menu, or a crash respawn,
  restarts it; a restart is a deliberate act because it can interrupt a review.
- **Check the launchd owner.** With native database roles configured, the
  tray refuses startup while the legacy job is loaded or its absence cannot
  be verified. Drain and unload it independently before handoff.
  In legacy mode, bringing the entry up removes the old
  `local.minsky.reviewer` launchd job if it is loaded and waits for launchd to
  confirm it gone, so the two supervisors never contend for the port. If the
  job will not go, the status line reads `Reviewer daemon: launchd job still
loaded (see logs)`. The tray then does nothing to the reviewer — no stop,
  restart, poll or quit — until **Start** or **Restart**, which retry the
  removal. A failed `launchctl` lookup counts as "may still be loaded".
- **Its port is pinned.** The tray sets `PORT=3000` in the reviewer's
  environment, so an inherited or `.env.local` value cannot move the reviewer
  off the port the tray probes and Funnel forwards to.

### The ops entry

The **Ops daemon** entry runs the background loops of the `minsky-ops` service
(adoption sweeper, toil miner, remainder expiry, package-lifecycle sweep) as
`bun run src/cli.ts ops start --local-daemon` from the repo root, and probes
`/health` on port 48767 for `service: "minsky-ops"`. The tray supervises it as follows.

- **Nothing here restarts it on a source change.** The daemon watches the
  checkout itself and exits 0 once new commits touch code it loads and no loop
  is mid-run; the tray respawns a clean exit at once, so the tray log shows
  those as `clean-stop` exits followed by a `respawn`.
- **Stop and Restart wait for a running loop.** The tray polls `/health` until
  no loop reports `isRunning`, up to 90s. This still matters because the native
  app's default drain after TERM is only 5s. Menu Quit skips that preflight.
  The tray allows up to 100s after TERM, including for a longer app budget.
  This ceiling cannot extend the app's own timeout. A loop that is cut short
  leaves a start with no finish in `~/.local/state/minsky/ops-loops.json`,
  which the next host disregards.
- **Stopping it stops native loops.** The tray has no native fallback,
  so they stay stopped until **Start** or **Restart**. Due times are kept in
  the state file, so a loop that came due while the daemon was stopped runs on
  its first check after the start.
- **External package lifecycle** adds only `PACKAGE_LIFECYCLE_ENABLED=false`
  on each spawn. The tray leaves all execute flags and other loop settings alone.
- **If another program holds its port, it is not started, and the row says
  which.** The row reads
  `Ops daemon: :48767 held by pid <N> (not started by tray)` for as long as the
  port is held. The tray log gets one
  `not spawning Ops daemon: port 48767 is held by pid <N>` line, and a
  notification about a minute later says that the daemon's health endpoint is
  unreachable, repeated every fifteen minutes. No loop runs while the port is
  held. The port is fixed in code (`OPS_PORT` here,
  `OPS_LOCAL_DAEMON_PORT` in `src/commands/ops/local-daemon.ts`, and the port
  in `services/minsky-ops/deploy.config.ts`), so the remedy is to free the
  port or change all three.

**Stop means stopped, for every entry.** After **Stop**, nothing automatic
brings that daemon back — not a source-change restart, not a child exit, not
the takeover of a free port — until the operator clicks **Start** or
**Restart**.

With native database roles configured, the tray does not adopt, stop or
restart unverified port owners. Resolve those conflicts independently.

In legacy mode, operators running through the tray never need to manually `kill <pid>` or know that
backend changes require a process restart — with one caveat: restart/stop of an
**adopted** daemon (one the tray didn't spawn) infers the holder via `lsof`/`ps` and
sends a `SIGTERM`. If those tools are unavailable or the kill is permission-gated on a
given macOS setup, the tray surfaces the conflict/status message rather than forcibly
killing a foreign listener, and manual intervention may be needed in that edge case.

### Status-line labels

There is one status line **per supervised daemon**, each prefixed with
that daemon's own name — `Cockpit daemon: …`, `MCP daemon: …` and
`Reviewer daemon: …`. Every name carries the class word "daemon" so that an
instruction like "the daemon entry → Restart" cannot send an operator to the
wrong process.

The dropdown groups each daemon's lines with its controls. Open Cockpit and
Open in Browser come first. Then each daemon gets a block of its own, set off by
separators: its status line, its uptime line (plus **Last build** for the
cockpit), and its Start / Stop / Restart submenu. Quit comes last.

The cockpit daemon's line shows one of:

| Label                                                         | Meaning                                                                                                                                          | Remediation                                                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cockpit daemon: running`                                     | A daemon is serving `:3737` (spawned or adopted).                                                                                                | —                                                                                                                                                        |
| `Cockpit daemon: stopped`                                     | Nothing is serving `:3737`.                                                                                                                      | Use **Cockpit daemon → Start**.                                                                                                                          |
| `Cockpit daemon: starting...`                                 | A spawned daemon is booting (not yet healthy).                                                                                                   | Wait a few seconds.                                                                                                                                      |
| `Cockpit daemon: rebuilding bundle...`                        | A startup pre-flight `cockpit:build` is running before spawn.                                                                                    | Wait for the build to finish; progress/outcome shows on the **Last build** line.                                                                         |
| `Cockpit daemon: :3737 held by pid <N> (not started by tray)` | Some other process holds `:3737` (names the holder pid; falls back to `:3737 in use (not cockpit)` if the pid can't be read).                    | Free the port; Stop/Restart won't kill a foreign listener.                                                                                               |
| `Cockpit daemon: repo not found`                              | No Minsky repo root with `src/cli.ts` could be resolved, so the app refused to spawn.                                                            | Run `minsky cockpit install` (records the repo in the launchd plist), or ensure the `minsky` bin symlinks into the repo (`<repo>/scripts/cli-entry.ts`). |
| `Cockpit daemon: bun not found`                               | `bun` is not resolvable on PATH.                                                                                                                 | Install Bun (`curl -fsSL https://bun.sh/install \| bash`) so it lands on `~/.bun/bin`.                                                                   |
| `Cockpit daemon: start failed (see logs)`                     | The spawn was attempted but errored (including a startup rebuild with no servable bundle).                                                       | Check `~/.local/state/minsky/logs/cockpit-stderr.log` and `cockpit-build.log`.                                                                           |
| `Cockpit daemon: start failed: <tail> (see logs)`             | A spawned daemon crash-looped (exited within the respawn-throttle window — e.g. a syntax error in `server.ts`); the stderr tail is shown inline. | Check `~/.local/state/minsky/logs/cockpit-stderr.log`; fix the backend error (the runtime watcher restarts on the next save).                            |

A separate **Last build** dropdown line shows the bundle's last rebuild outcome
(`Last build: HH:MM:SS UTC`, `Rebuilding bundle...`, or `Build FAILED (...)`). A
**Daemon uptime** line shows how long the daemon has run + the source
mtime it was started against (`Daemon uptime: 3m 12s (src @ 14:30:00 UTC)`), or
`Daemon uptime: —` when nothing is running.

### `minsky://` deep links

The tray registers the `minsky://` custom URL scheme, so clicking a
`minsky://<type>/<id>` link — e.g. a terminal deeplink or
`open minsky://task/mt%232370` — **focuses the cockpit window and navigates it**
to that entity's page. If the tray app is closed, macOS Launch Services
**launches it first**, then delivers the URL (click-to-launch).

- **Routing:** `task` → `/tasks/<id>`, `ask` → `/ask/<id>`, `memory` →
  `/memory/<id>`, `session` → `/agents/<id>`; `pr`/`changeset`/unknown → no-op
  (no route exists for them). All mappings come from the shared codec
  (`src/cockpit/web/lib/entity-codec.ts`) — never hardcoded.
- **How it works (ADR-023):** the cockpit window is an untrusted external-URL
  webview, so the deep-link plugin's JS `onOpenUrl` listener is unavailable. The
  Rust `on_open_url` handler shows/focuses the window and forwards the URL via
  `window.eval` of the SPA-exposed `window.__minskyDeepLink(uri)` global
  (JSON-encoded; retried until the webview is ready so a cold start doesn't drop
  the link). No Tauri IPC / `remote` capability is granted to the SPA — see
  `docs/architecture/adr-023-cockpit-ui-delivery-native-boundary.md`.
- **Cold-start / dead-window recovery:** on a cold start the window
  is created before the daemon is listening, so the initial page load fails
  (connection refused) and the document is blank. The recovery loop behind
  every deep link (and behind the menu's Open Cockpit) TCP-probes the daemon
  port each tick, **DOM-probes the document** (`eval_with_callback` asking
  whether the SPA shell's `#root` exists — `WebviewWindow::url()` is NOT
  usable here: WKWebView keeps reporting the requested URL for a failed
  load), and once the daemon accepts, **re-navigates** dead documents via
  `WebviewWindow::navigate` — `location.reload()` is NOT used for recovery,
  because reloading a never-loaded document just reloads the blank page. The
  deep link is delivered only after the window is on a live cockpit document;
  a live SPA is never gratuitously reloaded. The tray menu's Open Cockpit
  applies the same probe: reload for a live document (daemon-restart
  refresh), recovery loop for a dead one, and a replaced page for a window that
  [stopped drawing](#window-that-stops-drawing). Verify with
  `cockpit-tray/scripts/verify-deeplink-coldstart.sh`.
- **macOS-only:** registration uses `CFBundleURLTypes` / Launch Services
  (auto-generated from `tauri.conf.json` → `plugins.deep-link.desktop.schemes`).
  Windows/Linux scheme registration differs and is not implemented.
- **Cannot be tested in `tauri dev`** (no `.app` bundle → the scheme is
  unregistered; macOS registers schemes from `Info.plist` at INSTALL time, not at
  runtime). Verify on a real build + install — use the lean installer (app-only
  build, no DMG popup):

  ```bash
  cockpit-tray/scripts/install-local.sh        # app-only build + install + register
  open "/Applications/Minsky Cockpit.app"      # launch the tray (spawns the daemon)
  open 'minsky://task/mt%232370'               # cockpit focuses → /tasks/mt%232370
  # quit the tray app, then:
  open 'minsky://memory/<uuid>'                # app launches → /memory/<uuid>
  # or run the automated hot-start check:
  cockpit-tray/scripts/verify-deeplink-hotstart.sh
  ```

### Window that stops drawing

WebKit paints the cockpit page in a separate graphics helper process. On a busy
Mac it can lose that helper without starting a new one, and the window stays
black. Reload does not repair this, because it keeps the page's process.

The app therefore checks a visible window every 10 seconds
(`src-tauri/src/draw_watch.rs`): the page must draw a new frame, and WebKit must
report a graphics helper. After 6 failed checks in a row, about a minute, it
ends the page's process, and the page loads again in a new one. Text that was
typed and not sent is lost.

- Nothing is counted while the window is hidden or covered, the display sleeps,
  or the cockpit daemon does not accept connections.
- At most 3 automatic replacements in an hour. After that one error goes to the
  [tray log](#tray-log), and the window is left alone until the limit has room
  again.
- Reload (`Cmd+R`) and Open Cockpit replace the page's process right away when
  the last check failed.
- Each replacement is a `warn` line in the tray log that begins with
  `replaced the page of the cockpit window`.

Test it with a real window, apart from the installed app:

```bash
cd cockpit-tray/src-tauri && cargo run --example draw_watch_live
```

It freezes the graphics helper of its own small window and expects that window
to draw again. With `-- --app-timing` it uses the app's own pauses. With
`-- --reload` it asks for the replacement itself, as Reload does, and expects the
new page to stay. Leave the window uncovered while it runs.

## Tray log

The app's own diagnostics (supervisor decisions, watchdog alerts, deep-link recovery, hotkey and
window failures) are appended to `~/.local/state/minsky/logs/tray.log`, beside the daemons' logs.
The app is normally started by LaunchServices or as a Login Item, which give it `/dev/null` for
stderr, so this file is the only place those lines exist. Under `bun run dev` they are also printed
to the terminal.

Read the recent lines:

```bash
tail -n 50 ~/.local/state/minsky/logs/tray.log | jq -r '"\(.ts) \(.level) \(.target): \(.msg)"'
```

Only what went wrong:

```bash
jq -r 'select(.level != "info") | "\(.ts) \(.level) \(.target): \(.msg)"' ~/.local/state/minsky/logs/tray.log
```

The restart history of one daemon:

```bash
jq -c 'select(.event != null and .daemon == "mcp")' ~/.local/state/minsky/logs/tray.log
```

### Format

One JSON object per line. Every line has these fields:

| Field    | Meaning                                                                                     |
| -------- | ------------------------------------------------------------------------------------------- |
| `ts`     | Wall-clock time, UTC, RFC 3339 with milliseconds                                            |
| `tsMs`   | The same instant as Unix epoch milliseconds                                                 |
| `level`  | `info` (routine transition), `warn` (degraded, fallback, alert), `error` (something failed) |
| `target` | The source module: `supervisor`, `deeplink`, `hotkey`, `menu`, …                            |
| `msg`    | The diagnostic, for a person                                                                |

Lifecycle records are lines with an `event` field and typed fields beside it. Code that reads the
log should filter on `event` and read those fields, not match `msg`, which may be reworded.

| `event`                   | Written when                                               | Fields                                                 |
| ------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| `daemon.exit`             | a supervised daemon process ended                          | `daemon`, `exitClass`, `exitCode`, `cause`, `operator` |
| `daemon.spawn`            | the tray started a daemon process                          | `daemon`, `pid`, `cause`, `operator`                   |
| `daemon.external-restart` | a daemon the tray did not spawn came back as a new process | `daemon`, `previousStartedAtMs`, `startedAtMs`         |
| `daemon.source-change`    | the tray restarts a daemon because its source changed      | `daemon`, `commit`, `fileCount`, `files`               |
| `tray.start`              | the tray launched                                          | `pid`, `version`, `schema`                             |

- `daemon` is `cockpit`, `mcp`, `reviewer` or `ops`.
- `exitClass` is the supervisor's classification of an exit it observed: `crash`, `clean-stop`,
  `ceiling-kill`, `conflict` or `adopted-incumbent`. It is `stopped` when the tray stopped the
  process itself.
- `exitCode` is the process's exit code, or `null` when it died by signal or was not the tray's
  child.
- `cause` says why. On an exit: `unprompted`, `operator-restart`, `operator-stop`,
  `source-change`, `watchdog-not-ready`, `stale-adoption`, `shutdown`. On a spawn: `boot`,
  `operator-start`, `operator-restart`, `respawn`, `source-change`, `watchdog-not-ready`,
  `stale-adoption`, `takeover`.
- `daemon.source-change` comes right before the exit and the start it causes. `commit` is the one
  the checkout was on, or `null` when git did not say. `files` holds the first five of `fileCount`.
- `operator` is `true` only when a tray-menu action is behind it. When a menu Start or Restart
  finds an out-of-date daemon and replaces it, the exit is `cause: "stale-adoption"` with
  `operator: true`, and the spawn carries the menu action as its cause.
- A `daemon.exit` is written only for an exit the tray observed. For a process it spawned, that is
  the process being reaped. For an adopted daemon it stopped, that is the port being released; if
  the port stays held, a `warn` line says so and no exit is recorded.

Example, a crash and its respawn:

```json
{"ts":"2026-12-19T22:30:54.123Z","tsMs":1797719454123,"level":"warn","target":"supervisor","msg":"mcp daemon exited: class crash, code 1, cause unprompted","event":"daemon.exit","daemon":"mcp","exitClass":"crash","exitCode":1,"cause":"unprompted","operator":false}
{"ts":"2026-12-19T22:30:54.130Z","tsMs":1797719454130,"level":"info","target":"supervisor","msg":"mcp daemon spawned: pid 4242, cause respawn","event":"daemon.spawn","daemon":"mcp","pid":4242,"cause":"respawn","operator":false}
```

Limits of the record:

- On menu Quit the tray waits for native Reviewer and Ops, including verified adopted
  processes. Other adopted daemons only get a signal and an `info` line. If Quit overtakes
  an existing drain, the exit record retains the cause that sent TERM.
- A `takeover` spawn has no matching `daemon.exit`: the daemon that went away was adopted, so the
  tray never held its process.
- The tray cannot tell who ended a daemon from outside it (`kill`, `minsky cockpit restart`,
  `minsky mcp restart`). What it records depends on whether it spawned the daemon:
  - **A daemon the tray spawned** gets a `daemon.exit` with `cause: "unprompted"`, the same as a
    daemon that restarts itself onto new code. Its class follows its exit code. The daemons handle
    SIGTERM and exit 0, which is `exitClass: "clean-stop"`: counted as a restart, not as a crash. An
    exit with a non-zero code or none is `exitClass: "crash"` (or `conflict` when another process
    holds the port). SIGKILL is one such case: it leaves no exit code, or 137 when a wrapper
    reports it.
  - **A daemon the tray adopted** gets no `daemon.exit`, because the tray holds no process for it.
    When it comes back as a new process the tray writes `daemon.external-restart`, which counts as
    a restart and never as a crash; when nothing comes back the tray spawns one with
    `cause: "takeover"`.
- Nothing is recorded while the tray is not running. A `tray.start` record marks where each run
  begins.

### Rotation

At 5 MiB the file is renamed to `tray.log.1`, replacing the previous one, and a new `tray.log` is
started. To read a full time window, read `tray.log.1` and then `tray.log`. A second tray process
(a relaunch the single-instance guard turns away still writes its `tray.start` line) shares the
file safely: every write (the check, any rotation and the append) runs under an advisory lock on
`tray.log.lock`, and each writer reopens the file if another one rotated it.

## Testing

Three tiers; standard Tauri WebDriver e2e does **not** apply (it is Windows/Linux-only
— no macOS WKWebView driver — and this app has no webview window to drive).

1. **Rust unit tests** (`cargo test`) — pure logic (e.g. `status_label`). Run:
   ```bash
   cd cockpit-tray/src-tauri && cargo test
   ```
2. **CI build + unit-test smoke** — `.github/workflows/cockpit-tray-ci.yml` runs
   on macOS for pushes and pull requests targeting `main` that change any file
   under `cockpit-tray/` except `cockpit-tray/README.md`. Changes to `contract/**`,
   `src/cockpit/routes/health.ts` or the workflow itself also trigger the job.
   Editing the README alongside any of these inputs still triggers the build.
   You can also start it manually. CI runs `cargo test --release` and
   `bun run tauri build`, then checks the bundle and executable. Hosted runners
   lack a WindowServer session, so tier 3 covers live boot and menu behavior.
3. **Local Accessibility status check** — `cockpit-tray/scripts/smoke-status.sh` reads the
   **dropdown status line** via the macOS Accessibility API and asserts it matches the live
   daemon state. This catches a status line that is frozen while
   only the tooltip updates. Local-only — reading another process's menu needs Accessibility
   (TCC) permission for your terminal, which CI can't grant. Run with the app running:
   ```bash
   open "/Applications/Minsky Cockpit.app"
   cockpit-tray/scripts/smoke-status.sh   # exit 0 = matches, 1 = mismatch, 2 = skipped
   ```

### Operator smoke after install

GUI behavior is not covered by tiers 1 and 2, and GUI smoke cannot run from a
session workspace or CI. After an `install-local.sh` rebuild+reinstall, the
operator verifies by hand:

- [ ] Menu renders and items function (status line, open cockpit, quit)
- [ ] Clicking a `minsky://` link opens the cockpit window
- [ ] Killing the daemon (`kill <pid>` of the `cockpit start` process) triggers supervisor respawn

### Manual checks: a port held by another program

The tests cover the supervisor's decisions, but not the menu clicks, the status
line or the notification. These steps stop the real Cockpit daemon for a few
minutes, so run them only when nobody depends on it. They assume Cockpit's port
is 3737.

1. Choose **Stop** for the Cockpit daemon. The status line reads
   `Cockpit daemon: stopped`, and within ten seconds
   `lsof -nP -iTCP:3737 -sTCP:LISTEN` shows nothing.
2. In a terminal, take the port: `python3 -m http.server 3737 --bind 127.0.0.1`.
3. Choose **Restart** for the Cockpit daemon. A notification says it could not be
   restarted, and the status line reads
   `Cockpit daemon: :3737 held by pid <N> (not started by tray)`, where `<N>` is
   the Python process.
4. Wait 30 seconds. The status line still names that process, and nothing else
   was started.
5. Choose **Stop**. The Python server is still running, and the status line says
   the stop failed because the port is still held.
6. End the Python server with Ctrl-C, then choose **Start**. The status line
   reaches `Cockpit daemon: running`.

## Architecture

Tauri v2 app, tray-only by default (it can open an in-app cockpit window on demand).
The Rust backend (`src-tauri/src/main.rs`) handles:

- System tray icon and menu (`TrayIconBuilder`, `image-png` feature for the PNG icon)
- A single **supervisor thread** (background tokio runtime) that owns the daemon
  `Child`: it runs the health poll (`reqwest`, fresh connection per poll)
  and the spawn / adopt / respawn-with-throttle / teardown lifecycle, driven by a
  command channel from the menu handler (Start/Stop/Restart/Shutdown)
- Cockpit-web bundle freshness: a startup pre-flight rebuild + a
  `notify-debouncer-mini` filesystem watcher that sends a debounced `Rebuild`
  command to the supervisor; the build runner shells out to `bun run cockpit:build`
- Login Item registration via `tauri-plugin-autostart` (LaunchAgent mode, release builds)
- Single-instance guard via `tauri-plugin-single-instance`, registered
  FIRST in the plugin chain (the plugin's own requirement) and **release builds
  only**: the debug and release binaries share the `com.minsky.cockpit-tray`
  identifier the guard keys its `/tmp/*_si.sock` rendezvous on, so enabling it in
  debug would make `bun run dev` exit whenever the installed app is running. A
  refused second launch fronts the first instance's cockpit window — unless it
  arrives within 60 s of startup, which is the login race (the autostart
  LaunchAgent and LaunchServices both firing) and must not pop a window open.
- Global summon hotkey via `tauri-plugin-global-shortcut`: toggles the
  cockpit window (show+focus / hide) from anywhere, even when another app is
  frontmost. Default binding lives in `src-tauri/src/hotkey.rs`.
- Synchronous teardown of the spawned daemon on `RunEvent::Exit`

The pure decision logic (`decide_action`, `throttle_ok`, `augmented_path`,
`parse_lsof_pid`, `status_label`) is unit-tested without the Tauri runtime.
