// Daemon supervisor: spawn/detect/kill/health-poll, the self-health watchdog
// (mt#2578), and the process-management + repo/PATH-resolution primitives it's
// built from. Owns `Sup`, the mutable state driven by `run_supervisor` on its
// own OS thread, and the menu-item handles the supervisor pushes status text
// to (constructed by `menu::build`). Split out of main.rs (mt#2628); see
// docs/architecture/adr-014-cockpit-daemon-lifecycle-ownership.md.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime};

use tauri::menu::MenuItem;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc;

use crate::launchd::try_evict_legacy_launchd;
use crate::port::cockpit_port;
use crate::watcher_backend::{
    cockpit_backend_root, cockpit_backend_roots, newest_backend_mtime_across, start_backend_watcher,
};
use crate::watcher_web::{
    cockpit_source_root, cockpit_web_src, format_hms_utc, preflight_rebuild, reload_cockpit_window,
    report_build_result, run_cockpit_build, set_build_status, should_reload_after_build,
    start_web_watcher, PreflightResult,
};

// The supervised port is no longer a constant (mt#3988): it is resolved once at
// startup by `crate::port::init` and read here via `cockpit_port()`, so the tray
// supervises whatever port the daemon is configured to serve on. The health URL
// is composed from that value and the entry's own health PATH by
// `daemon_core::probe_health` (mt#3815).
/// The daemon-agnostic supervision core (mt#3990). Everything in here would be
/// identical for any supervised local daemon; this file is the COCKPIT policy
/// layer that drives it. ADR-038 §Question 3's registry (mt#3815) consumes the
/// core directly rather than going through this file.
pub(crate) mod daemon_core;
mod native_drain;
mod service_db;
pub(crate) mod source_change;

/// The registry itself (mt#3815): which daemons exist, their identity strings,
/// and how each is spawned. `daemon_core` is the mechanism, this file is the
/// per-daemon policy, and `registry` is the data both are driven by.
pub(crate) mod registry;
use registry::{Owner, Ownership};

/// Cancellable Reviewer and Ops preflight (mt#5352, mt#5508).
pub(crate) mod reviewer_gate;

pub(crate) use registry::DaemonId;

// Only what the cockpit policy layer actually calls. `should_takeover_adopted`,
// `status_label`, `ADOPTED_TAKEOVER_POLL_THRESHOLD`, `augmented_path`,
// `last_nonempty_capped` and the `lsof`/`parse_*`/`is_executable` internals are
// deliberately absent: the core reaches them itself, and this layer's only
// users of them were the tests that moved with them (mt#3990).
//
// Several of these are re-exported rather than merely used here, because
// `main.rs`, `port.rs` and `watcher_web.rs` reach them as `supervisor::<name>`
// and the extraction must not churn their import lists — `path_env`,
// `resolve_program`, `open_log`, `teardown` and `SpawnedPgid` all keep working
// at their old paths.
use daemon_core::daemon_labels;
use reviewer_gate::{wait_for_idle, GateOutcome, GatedOp, IdleGate};
use source_change::SourceChange;

use crate::tray_log::{self, Cause};

pub(crate) use daemon_core::{
    breaches_ceiling, classify_exit, daemon_memory_bytes, daemon_start_time, decide_action,
    escalate_unreleased_port, format_duration, handle_health_down_no_child, kill_group,
    kill_group_force, kill_pid, kill_pid_force, log_dir, log_tail_last_line, open_log, path_env,
    pid_on_port, port_holder, port_in_use, record_spawned, resolve_program, spawn_daemon,
    take_spawned, teardown, throttle_ok, DaemonAction, DaemonLabels, DaemonSpawnSpec, Escalation,
    ExitClass, NoChildCounters, NoChildEffect, SpawnedPgids, StopTarget, SupervisedDaemon,
    ALERT_COOLDOWN, HTTP_FAILURE_POLL_THRESHOLD, MEMORY_CEILING_BYTES, POLL_INTERVAL,
    RESPAWN_THROTTLE, RESTART_STORM_THRESHOLD, RESTART_STORM_WINDOW,
};

/// The cockpit daemon's health endpoint and the identity its body must carry.
///
/// `/api/health` is the cockpit's path (the MCP daemon's is `/health`), and
/// `minsky-cockpit` is its `service` value — asserted rather than inferred from
/// the status code, per mt#3148. Both are per-daemon registry data now, so they
/// sit beside `COCKPIT_LABELS` rather than inside the supervision core.
pub(crate) const COCKPIT_HEALTH_PATH: &str = "/api/health";
pub(crate) const COCKPIT_SERVICE: &str = "minsky-cockpit";

/// Consecutive health polls reporting the daemon cannot serve DB-backed work,
/// before this watchdog acts.
///
/// At POLL_INTERVAL = 5s → 24 polls ≈ 2 min (spec requirement: "DB degraded > 2
/// min"). Grounded in the poll cadence rather than a round number of seconds,
/// which is also what makes it robust: change POLL_INTERVAL and the wall-clock
/// bound moves with it rather than silently meaning something else.
///
/// **A single degraded poll is common and self-clears** — observed live
/// 2026-08-24T23:58Z, cockpit daemon at `db: "degraded"` with
/// `consecutiveDegraded: 1`, back to `ok` within 30s with no recycle and no
/// intervention. A threshold of 1 would have restarted a daemon that was about
/// to recover by itself, which is why this is 24 and not a smaller number.
///
/// No longer policy-layer state (mt#4472): it applied only to the cockpit
/// because "only the cockpit daemon's health body carries a `db` field at all",
/// and mt#4471 gave the MCP daemon `db` and `ready`.
const NOT_READY_POLL_THRESHOLD: u32 = 24;

/// Minimum gap between two not-ready RESTARTS of the same entry (mt#4472).
///
/// The threshold above bounds how long a daemon must be unserving before the
/// FIRST restart. This bounds the second: after a restart, the counter resets
/// and has to climb again, so the natural floor is already ~2 min — but only
/// while the restart actually takes effect. A daemon that comes back and is
/// immediately unserving again (the database itself being down, which a restart
/// cannot fix — the spec's `## Does NOT cover`) would otherwise re-restart on
/// that same 2-minute cadence indefinitely.
///
/// 10 min = 5x the detection threshold: long enough that a restart-cannot-fix
/// condition costs at most ~6 restarts an hour rather than ~30, and short
/// enough that a genuinely wedged daemon is not left unserving for a working
/// session. The restart-storm watchdog (`RESTART_STORM_THRESHOLD` over
/// `RESTART_STORM_WINDOW`) is the second, independent backstop and alerts the
/// principal when restarts cluster regardless of which path triggered them.
const NOT_READY_RESTART_COOLDOWN: Duration = Duration::from_secs(600);

/// The cockpit daemon's contribution to the supervision core's string seam
/// (mt#3990). Registering a second daemon means adding a second value of this
/// type, not editing `daemon_core`.
/// The cockpit daemon's labels, from its name written once (mt#4233).
///
/// The name was `"Cockpit"` until then. Bare, it read as the APP — it is also
/// the product name, the window title, the tray tooltip and the quit item —
/// while the sibling entry read "MCP daemon", so a menu asked "which one is the
/// daemon?" answered with the wrong one. Operator's call, ask#9153, answered
/// 2026-08-22 ("Cockpit daemon / MCP daemon", no role gloss).
pub(crate) const COCKPIT_LABELS: DaemonLabels = daemon_labels!(
    "Cockpit daemon",
    "~/.local/state/minsky/logs/cockpit-stderr.log"
);

/// Daemon status line while a pre-flight bundle rebuild runs before spawn (mt#2297).
///
/// The one cockpit status line OUTSIDE `DaemonLabels` — nothing else has a web
/// bundle — so it is the single place the name literal is still written twice.
/// `concat!` takes literal TOKENS, not `const` idents, so it cannot be spliced
/// from `COCKPIT_LABELS.display_name`; `every_cockpit_status_line_carries_the_daemon_name`
/// pins the two together instead, and fails if a rename touches only one.
pub(crate) const LABEL_BUILDING: &str = "Cockpit daemon: rebuilding bundle...";
// `LABEL_RUNNING` / `LABEL_STOPPED` / `LABEL_STARTING` lived here until mt#4233.
// They are now generated by `daemon_labels!` from the name above, so the cockpit
// declares its name once rather than once per status line.
//
// `LABEL_START_FAILED` / `LABEL_NO_REPO` / `LABEL_NO_BUN` lived here until
// mt#3815. They are now rendered by `failure_label` from the entry's own
// `display_name`, so each daemon's failures are attributed to it rather than
// all reading "Cockpit:".

/// The cockpit daemon's log filenames within the shared daemon log directory
/// (`daemon_core::open_log` resolves the directory). Named once so the spawn's
/// stderr redirection and `daemon_error_tail`'s read cannot drift apart — before
/// mt#3990 each spelled the string out independently.
const COCKPIT_STDOUT_LOG: &str = "cockpit-stdout.log";
const COCKPIT_STDERR_LOG: &str = "cockpit-stderr.log";

/// Handles to the PER-DAEMON dropdown lines, stored in Tauri managed state so
/// the supervisor loop can update their text directly.
///
/// The menu is attached to the TRAY (`TrayIconBuilder::menu(&menu)`), not to the
/// app, so `app.menu()` returns `None`. Holding the item handles is the reliable
/// path (mt#2240). Constructed by `menu::build`.
///
/// Was a pair of singletons (`StatusMenuItem` / `UptimeMenuItem`) until mt#3815:
/// one status line and one uptime line existed because one daemon did. A `Vec`
/// keyed by [`DaemonId`] rather than a map — the registry has two entries and a
/// linear scan of two is not worth a hash.
pub(crate) struct DaemonMenuItems {
    pub(crate) status: Vec<(DaemonId, MenuItem<Wry>)>,
    pub(crate) uptime: Vec<(DaemonId, MenuItem<Wry>)>,
}

impl DaemonMenuItems {
    fn status_for(&self, id: DaemonId) -> Option<&MenuItem<Wry>> {
        self.status.iter().find(|(d, _)| *d == id).map(|(_, i)| i)
    }

    fn uptime_for(&self, id: DaemonId) -> Option<&MenuItem<Wry>> {
        self.uptime.iter().find(|(d, _)| *d == id).map(|(_, i)| i)
    }
}

/// Handle to the build-status dropdown `MenuItem` (mt#2297), held in managed
/// state so the supervisor loop can update it directly. Constructed by
/// `menu::build`.
///
/// Stays a SINGLETON where the status and uptime lines became per-daemon: only
/// the cockpit has a web bundle to build, so a per-entry build line would be a
/// permanently-empty row for every other daemon (mt#3815).
pub(crate) struct BuildMenuItem(pub(crate) MenuItem<Wry>);

/// Sender for lifecycle commands from the (main-thread) menu handler to the
/// supervisor thread that owns the daemon `Child`.
pub(crate) struct SupervisorHandle(pub(crate) mpsc::UnboundedSender<SupervisorCmd>);

/// A lifecycle command, addressed to ONE registry entry (mt#3815).
///
/// `Shutdown` and `Rebuild` carry no [`DaemonId`] for opposite reasons:
/// shutdown is global (quitting the tray tears down everything it spawned), and
/// rebuild is cockpit-only (nothing else has a web bundle).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SupervisorCmd {
    Start(DaemonId),
    Stop(DaemonId),
    /// Restart with no operator behind it: the internal port-conflict retry
    /// paths above, and the `AutoRestart` background task's re-send once the
    /// turn-active gate clears. Never gated on driven-session turn activity
    /// itself — the gate lives on `AutoRestart`, which re-sends this once it
    /// passes. Never notifies: a source-change auto-restart fires on every save
    /// now that mt#4230 widened the watcher root, and a toast per save is noise.
    /// Contrast `OperatorRestart` below and `AutoRestart` further down.
    Restart(DaemonId),
    /// The tray menu's "Restart" leaf, and ONLY that (mt#4233).
    ///
    /// Mechanically identical to `Restart` — it delegates to the same
    /// `stop_entry` — but a DISTINCT variant, because the handler otherwise
    /// cannot tell an operator click from a watcher fire: `AutoRestart` re-sends
    /// `Restart` through this same channel, so hanging the notification off the
    /// `Restart` arm would toast on every watcher restart as well.
    ///
    /// It exists because success was silent. Every other tray notification fires
    /// on FAILURE, so a restart that hit the WRONG daemon was observationally
    /// identical to one that worked — which is what turned the 2026-08-17
    /// mis-click into a false "the restart mechanism is broken" investigation,
    /// including a subagent dispatched on that premise. The mis-click itself was
    /// nearly free; the silence is what made it expensive.
    OperatorRestart(DaemonId),
    /// Automatic restart triggered by a backend-source change
    /// (`watcher_backend::start_backend_watcher`, mt#2299). Gated by the
    /// mt#3048 turn-active check (RFC "Conversation-first drive" Phase 1
    /// slice 6): if a driven session's turn is actively streaming, the
    /// restart is deferred for a bounded grace period
    /// (`watcher_backend::wait_for_turn_idle_or_grace_expiry`) before
    /// proceeding anyway — never indefinitely. Handled as a NON-BLOCKING
    /// dispatch (mt#3048 R2 fix): the gate wait runs on a spawned background
    /// task, not inline in the `run_supervisor` select loop, so it never
    /// blocks Start/Stop/Restart/Shutdown/Rebuild or the watchdog poll arm
    /// — see the `AutoRestart` match arm's own comment for why. The task
    /// re-sends the operator-explicit `Restart` once ready, so the actual
    /// stop/spawn always runs on the main loop via the `Restart` arm.
    ///
    /// A change that arrives while a wait is running joins it, and one that the
    /// running daemon was started from already is dropped (mt#5979): see
    /// `source_change`.
    ///
    /// Cockpit-only in practice — it is dispatched by the cockpit's backend
    /// source watcher — but carries the id like its siblings so the turn-active
    /// gate stays one mechanism if a future entry ever needs it.
    AutoRestart(DaemonId, SourceChange),
    /// The reviewer's idle gate (mt#5352) has let a deferred stop or restart
    /// through. Sent by the gate's background task with the generation it was
    /// started for; the operation is read from the entry's `idle_gate`, so the
    /// latest request wins and a waiter orphaned by a Start releases nothing.
    IdleGateCleared(DaemonId, u64),
    Shutdown,
    /// A cockpit-web source file changed at runtime — rebuild the bundle
    /// without disturbing the running daemon (mt#2297).
    Rebuild,
}

// ---------------------------------------------------------------------------
// Minsky-installation resolution (cockpit policy).
//
// The PATH/program/port/process primitives these sit beside used to live here
// too; they moved to `daemon_core` (mt#3990). What stays is the part that knows
// it is resolving a MINSKY repo for the COCKPIT daemon: the per-user
// `com.minsky.cockpit` launchd plist, and the `src/cli.ts` source-entry shape
// the cockpit is spawned from.
// ---------------------------------------------------------------------------

/// Non-empty `$HOME`, or `None`. Used where an empty HOME must NOT degrade to a
/// relative/system path (e.g. resolving the per-user launchd plist).
fn home_dir() -> Option<String> {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() => Some(h),
        _ => None,
    }
}

/// A directory is a usable source-spawn root if it contains `src/cli.ts` — the
/// daemon is spawned as `bun run src/cli.ts ...` from here.
fn has_cli_source(p: &Path) -> bool {
    p.join("src/cli.ts").exists()
}

/// Given the canonicalized `minsky` bin path, derive the repo root — but only
/// when it has the expected `<repo>/scripts/cli-entry.ts` shape. Returns `None`
/// for any other shape so a system-installed `minsky` (e.g. `/usr/local/bin/minsky`)
/// can't mis-resolve `/usr/local` as a "repo root". Pure path arithmetic.
fn repo_root_from_bin_path(real: &Path) -> Option<PathBuf> {
    if real.file_name()? != "cli-entry.ts" {
        return None;
    }
    let scripts = real.parent()?;
    if scripts.file_name()? != "scripts" {
        return None;
    }
    scripts.parent().map(|p| p.to_path_buf())
}

/// Read `WorkingDirectory` from the daemon's launchd plist (written by
/// `minsky cockpit install`), if present — the user-configured repo root. Returns
/// `None` when `$HOME` is unset/empty so we never fall back to a system-level
/// `/Library/LaunchAgents` plist.
fn repo_root_from_launchd_plist(path: &str) -> Option<PathBuf> {
    let home = home_dir()?;
    let plist = Path::new(&home).join("Library/LaunchAgents/com.minsky.cockpit.plist");
    if !plist.exists() {
        return None;
    }
    let plutil =
        resolve_program("plutil", path).unwrap_or_else(|| PathBuf::from("/usr/bin/plutil"));
    let out = Command::new(plutil)
        .args([
            "-extract",
            "WorkingDirectory",
            "raw",
            "-o",
            "-",
            plist.to_str()?,
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

/// Resolve the Minsky repo root the spawned daemon must run in. The daemon is
/// started as `bun run src/cli.ts cockpit start` (source, matching the launchd
/// plist — the `minsky` bundle has a web-bundle path bug, mt#2283), and minsky's
/// git-based repo-backend detection runs in the cwd, so a GUI app launched from
/// /Applications (cwd `/`) would otherwise fail (mt#2282). Sources, in order:
///   1. the launchd plist's `WorkingDirectory` (explicit user config)
///   2. the canonicalized `minsky` bin symlink: `<repo>/scripts/cli-entry.ts` -> `<repo>`
/// Each candidate must contain `src/cli.ts` (`has_cli_source`).
pub(crate) fn resolve_repo_root(path: &str) -> Option<PathBuf> {
    if let Some(root) = repo_root_from_launchd_plist(path) {
        if has_cli_source(&root) {
            return Some(root);
        }
    }
    if let Some(minsky) = resolve_program("minsky", path) {
        if let Ok(real) = std::fs::canonicalize(&minsky) {
            if let Some(repo) = repo_root_from_bin_path(&real) {
                if has_cli_source(&repo) {
                    return Some(repo);
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Supervisor thread.
// ---------------------------------------------------------------------------

/// Mutable state owned by the supervisor loop: the COCKPIT daemon's supervision
/// state, plus the cockpit-only policy state that rides alongside it.
///
/// The split is mt#3990's: everything generic — the child, the spawn/status/
/// uptime bookkeeping, and the whole self-health watchdog — lives on
/// [`SupervisedDaemon`] in `daemon_core`, which is the record mt#3815's registry
/// holds N of. What stays HERE is the four fields that would mean nothing for a
/// second daemon: a bundle-build label (only the cockpit has a web bundle), the
/// backend-source mtime the adoption decision compares against (only the cockpit
/// has a watched source tree), and the `db`-degraded counter and its alert
/// cooldown (only the cockpit's `/api/health` publishes a `db` field).
pub(crate) struct Sup {
    /// Which registry entry this is.
    pub(crate) id: DaemonId,
    /// This entry's supervised daemon, in the core's terms.
    pub(crate) daemon: SupervisedDaemon,
    /// What this daemon needs beyond generic supervision. The cockpit has a
    /// lot; the MCP daemon has none, which is the whole reason the split exists.
    pub(crate) policy: DaemonPolicy,
    /// Polls remaining before an operator-clicked restart is reported as failed
    /// (mt#4233); `None` when no restart is awaiting its outcome.
    ///
    /// Supervision state rather than cockpit policy — an operator can click
    /// Restart on any entry — so it sits on `Sup` beside `daemon`, not in
    /// `CockpitPolicy`. It stays HERE rather than on `SupervisedDaemon` because
    /// it is a tray-UI concern: the daemon-agnostic core has no notion of an
    /// operator, and mt#3990's split is what keeps it from acquiring one.
    pub(crate) pending_operator_restart: Option<u32>,
    /// Reviewer and Ops Stop/Restart can be cancelled until TERM is sent.
    pub(crate) idle_gate: IdleGate,
    drain: Option<native_drain::Drain>,
    /// The operator stopped this daemon and has not started it since. While
    /// set, the no-child poll arm leaves the port alone instead of taking it
    /// over: a Stop that the watchdog undoes five seconds later is not a Stop.
    pub(crate) held_stopped: bool,
    /// The reviewer's launchd job could not be confirmed gone at bring-up
    /// (mt#5352), so launchd may still own the process on this port. Every
    /// lifecycle path leaves the entry alone while set; only Start, or the
    /// menu's Restart, retries the cutover.
    pub(crate) cutover_blocked: bool,
    /// The reviewer's launchd job has been confirmed absent once (mt#5352).
    /// The cutover is one-time: a later Start of an entry the tray already
    /// owns does not re-run it, so a transient `launchctl` failure then cannot
    /// strip supervision from a reviewer the tray is running.
    pub(crate) cutover_done: bool,
    /// The operator's last Stop could not free the port, even after SIGKILL
    /// escalation. Kept until the port frees or the operator starts or
    /// restarts the daemon, so the next poll reports the failed Stop instead
    /// of relabelling a survivor "running".
    pub(crate) stop_failed: bool,
    /// Why the lifecycle action now running was started, for the tray log's
    /// `daemon.exit` / `daemon.spawn` records. Set by whoever begins an action
    /// and cleared when it ends; `Unprompted` between actions, so an exit the
    /// poll loop merely observes is recorded as nobody's doing. On `Sup` for
    /// the reason `pending_operator_restart` is: the core has no operator.
    pub(crate) cause: Cause,
    /// The source change a restart is waiting or running for (mt#5979).
    source_change: Option<SourceChange>,
    /// Set while a stale adopted daemon is being replaced, so the exit it
    /// produces is recorded as `stale-adoption` whatever action found it.
    pub(crate) replacing_stale: bool,
    /// Per-service database launch identity (mt#5606). `Legacy` unless the
    /// operator opted in via `local-service-database.json`.
    db: service_db::DbLaunch,
}

/// The per-daemon policy layer (mt#3815).
///
/// A closed enum rather than `Box<dyn DaemonPolicy>`: the set is closed at two
/// (see `registry::DaemonId`), the match arms make every per-daemon difference
/// visible at the call site instead of scattering it across impls, and it costs
/// no allocation or dynamic dispatch in a 5s poll loop.
pub(crate) enum DaemonPolicy {
    Cockpit(CockpitPolicy),
    /// The MCP daemon carries no policy state at all: no bundle to build, no
    /// watched source tree, and a health body with no `db` field. Its entry is
    /// the generic core and nothing else — which is the property mt#3990's
    /// extraction claimed and this variant demonstrates.
    Mcp,
    /// The reviewer (mt#5352) carries no policy STATE either. What sets it apart
    /// is behavior: a stop or restart waits for its in-flight reviews first
    /// (`reviewer_gate`), and nothing restarts it on a source change.
    Reviewer,
    /// Ops carries the package lifecycle owner. Like the reviewer, a stop or
    /// restart from the menu waits until it is idle (`reviewer_gate`): here,
    /// until no loop is mid-run. Nothing here restarts it on a source change;
    /// it exits 0 itself once the checkout has moved and no loop is mid-run,
    /// and the core respawns a clean exit at once.
    Ops(Owner),
}

/// The four fields that mean nothing for any daemon but the cockpit. They were
/// fields of `Sup` itself until mt#3815; a second entry would have inherited a
/// build label and a `db` counter that do not apply to it.
pub(crate) struct CockpitPolicy {
    /// Last value pushed to the build-status menu line (mt#2297), for dedupe.
    pub(crate) last_build_label: Option<String>,
    /// Newest backend-source mtime at the moment the daemon was (re)started — the
    /// "source version" the running daemon reflects (mt#2299).
    pub(crate) daemon_source_mtime: Option<SystemTime>,
    // mt#4472 moved `consecutive_db_degraded` and `last_db_alert` out of here
    // and onto `SupervisedDaemon`. They were cockpit-only because the cockpit
    // was the only entry publishing a readiness signal; it no longer is.
}

impl Sup {
    /// A registry entry for `id`, with every piece of supervision state at its
    /// "nothing has happened" value.
    fn new(id: DaemonId, daemon: SupervisedDaemon, policy: DaemonPolicy) -> Self {
        Self {
            id,
            daemon,
            policy,
            pending_operator_restart: None,
            cause: Cause::default(),
            replacing_stale: false,
            source_change: None,
            idle_gate: IdleGate::default(),
            drain: None,
            held_stopped: false,
            cutover_blocked: false,
            cutover_done: false,
            stop_failed: false,
            db: service_db::DbLaunch::Legacy,
        }
    }

    /// The cockpit policy state, or `None` for any other entry.
    ///
    /// Every cockpit-only behavior routes through this rather than through an
    /// `if id == Cockpit` check: the `None` arm is then the compiler's problem
    /// at each site, not a convention.
    pub(crate) fn cockpit_mut(&mut self) -> Option<&mut CockpitPolicy> {
        match &mut self.policy {
            DaemonPolicy::Cockpit(p) => Some(p),
            DaemonPolicy::Mcp | DaemonPolicy::Reviewer | DaemonPolicy::Ops(_) => None,
        }
    }

    /// The source mtime the running daemon reflects, if this entry tracks one.
    /// Only the cockpit does — it is the only entry with a watched source tree.
    fn source_mtime(&self) -> Option<SystemTime> {
        match &self.policy {
            DaemonPolicy::Cockpit(p) => p.daemon_source_mtime,
            DaemonPolicy::Mcp | DaemonPolicy::Reviewer | DaemonPolicy::Ops(_) => None,
        }
    }

    fn set_source_mtime(&mut self, mtime: Option<SystemTime>) {
        if let Some(p) = self.cockpit_mut() {
            p.daemon_source_mtime = mtime;
        }
    }
}

/// Update the visible status label (this daemon's dropdown line, plus the tray
/// tooltip for the cockpit), skipping the UI round-trip when the label hasn't
/// changed.
pub(crate) fn set_status(app: &AppHandle, sup: &mut Sup, label: &str) {
    if sup.daemon.last_status.as_deref() == Some(label) {
        return;
    }
    sup.daemon.last_status = Some(label.to_string());
    let _ = update_status(app, sup.id, label);
}

fn update_status(app: &AppHandle, id: DaemonId, label: &str) -> tauri::Result<()> {
    // Marshal the UI mutation onto the main thread (AppKit menu/tray mutations
    // want the main thread). The status items live in managed state because the
    // menu is attached to the tray, not app.menu() (mt#2240).
    let app_handle = app.clone();
    let label = label.to_string();
    app.run_on_main_thread(move || {
        if let Some(items) = app_handle.try_state::<DaemonMenuItems>() {
            if let Some(item) = items.status_for(id) {
                let _ = item.set_text(&label);
            }
        }
        // The tooltip is single-valued and the tray is "Minsky Cockpit", so it
        // keeps tracking the cockpit entry. A tooltip that flipped between two
        // daemons' states on whichever polled last would be worse than one that
        // answers a fixed question.
        if id == DaemonId::Cockpit {
            if let Some(tray) = app_handle.tray_by_id("main") {
                let _ = tray.set_tooltip(Some(&label));
            }
        }
    })
}

/// The cockpit daemon's argv, minus the program itself (mt#3990).
///
/// This is the entirety of what used to be hardcoded inside `spawn_daemon`'s
/// body. Splitting it out both feeds `DaemonSpawnSpec` and makes the arguments
/// checkable without spawning anything — which is what pins the extraction's
/// behavior-preservation claim for the spawn path.
///
/// `bun run src/cli.ts cockpit start` is the SOURCE entry, matching the launchd
/// plist: the `minsky` bundle has a web-bundle path bug (mt#2283), and minsky's
/// git-based repo-backend detection runs in the cwd (mt#2282). The resolved port
/// is passed as an explicit `--port`, which outranks the daemon's own
/// `cockpit.port` lookup (mt#3988) — deliberate, since the two read the same
/// configuration and so agree, and passing it explicitly means the daemon serves
/// the port the tray is about to supervise even if configuration changes
/// underneath a long-running tray.
fn cockpit_spawn_args(port: u16) -> Vec<String> {
    vec![
        "run".to_string(),
        "src/cli.ts".to_string(),
        "cockpit".to_string(),
        "start".to_string(),
        "--no-dev-chromium".to_string(),
        "--port".to_string(),
        port.to_string(),
    ]
}

fn with_spawn_plan<T>(
    sup: &Sup,
    program: &Path,
    cwd: &Path,
    path: &str,
    launch: impl FnOnce(DaemonSpawnSpec<'_>) -> T,
) -> T {
    let (args, stdout_log, stderr_log, extra_env) = spawn_plan(sup);
    launch(DaemonSpawnSpec {
        env_remove: sup.db.env_remove(),
        secret_env: sup.db.env(),
        program,
        args: &args,
        cwd,
        path_env: path,
        stdout_log,
        stderr_log,
        extra_env,
    })
}

// For a restricted launch a matching service name alone cannot establish
// identity. Wrapper processes keep their child in the group we created.
fn managed_listener(sup: &Sup, path: &str) -> Option<u32> {
    let leader = sup.daemon.child.as_ref()?.id();
    let pid = daemon_core::sole_listener(sup.daemon.port, path)?;
    // SAFETY: getpgid queries a positive PID without sending a signal.
    (unsafe { libc::getpgid(pid as libc::pid_t) } == leader as libc::pid_t).then_some(pid)
}

fn poll_can_claim(sup: &mut Sup, matching: bool, before: Option<u32>, path: &str) -> bool {
    matching
        && (!sup.db.blocks_adoption()
            || (before.is_some()
                && before == managed_listener(sup, path)
                && matches!(
                    sup.daemon.child.as_mut().map(|c| c.try_wait()),
                    Some(Ok(None))
                )))
}

fn supervisor_client(direct: bool) -> reqwest::Client {
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .pool_max_idle_per_host(0);
    let builder = if direct {
        builder
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
    } else {
        builder
    };
    builder.build().expect("reqwest client")
}

fn restricted_listener(sup: &Sup, path: &str) -> Option<u32> {
    if sup.db.blocks_adoption() {
        managed_listener(sup, path)
    } else {
        None
    }
}

async fn startup_action(sup: &Sup, client: &reqwest::Client) -> DaemonAction {
    let healthy = !sup.db.blocks_adoption() && entry_is_ours(client, sup).await;
    decide_action(healthy, port_in_use(sup.daemon.port))
}

fn replacement_allowed(sup: &Sup, released: bool) -> bool {
    released && (!sup.db.blocks_adoption() || !port_in_use(sup.daemon.port))
}

/// The argv, log filenames and extra environment for ONE registry entry.
///
/// The dispatch that turns a `DaemonId` into "what process do I actually run".
/// Every arm's data lives with its daemon — the cockpit's here, the MCP
/// daemon's in `registry` — so this function is the only place that needs to
/// know both exist.
fn spawn_plan(
    sup: &Sup,
) -> (
    Vec<String>,
    &'static str,
    &'static str,
    &'static [(&'static str, &'static str)],
) {
    match sup.id {
        DaemonId::Cockpit => (
            cockpit_spawn_args(sup.daemon.port),
            COCKPIT_STDOUT_LOG,
            COCKPIT_STDERR_LOG,
            // The cockpit daemon needs no environment beyond PATH.
            &[],
        ),
        DaemonId::Mcp => (
            registry::mcp_spawn_args(),
            registry::MCP_STDOUT_LOG,
            registry::MCP_STDERR_LOG,
            &registry::MCP_SPAWN_ENV,
        ),
        DaemonId::Reviewer => (
            registry::reviewer_spawn_args(),
            registry::REVIEWER_STDOUT_LOG,
            registry::REVIEWER_STDERR_LOG,
            // local-start.ts resolves its own credentials and `.env.local`
            // loads from the working directory (see `spawn_cwd`); only the port
            // is pinned, so the child serves the port this entry probes.
            &registry::REVIEWER_SPAWN_ENV,
        ),
        DaemonId::Ops => (
            registry::ops_spawn_args(),
            registry::OPS_STDOUT_LOG,
            registry::OPS_STDERR_LOG,
            if matches!(sup.policy, DaemonPolicy::Ops(Owner::External)) {
                &[("PACKAGE_LIFECYCLE_ENABLED", "false")]
            } else {
                &[]
            },
        ),
    }
}

/// Where this entry's daemon runs. The repo root for the cockpit and the MCP
/// daemon; the reviewer's package directory for the reviewer, because Bun loads
/// `.env.local` from the working directory and the reviewer's lives there.
fn spawn_cwd(id: DaemonId, repo_root: &Path) -> PathBuf {
    match id {
        DaemonId::Reviewer => repo_root.join(registry::REVIEWER_SUBDIR),
        DaemonId::Cockpit | DaemonId::Mcp | DaemonId::Ops => repo_root.to_path_buf(),
    }
}

/// A failure label for this entry, in its own name — `"Cockpit daemon: bun not
/// found"`, `"MCP daemon: start failed (see logs)"`.
///
/// This doc claimed the cockpit's renderings were byte-identical to the
/// constants mt#3815 replaced, on the grounds that `display_name` was
/// `"Cockpit"`. mt#4233 renamed it to `"Cockpit daemon"`, so that is no longer
/// true and the parenthetical is gone rather than merely dated.
fn failure_label(sup: &Sup, what: &str) -> String {
    format!("{}: {what}", sup.daemon.labels.display_name)
}

/// The cause recorded for a spawn. A spawn nobody asked for is the supervisor
/// restoring a daemon after an exit it observed, so `Unprompted` (the resting
/// value, and the right word for that EXIT) reads as `Respawn` here.
fn spawn_cause(cause: Cause) -> Cause {
    match cause {
        Cause::Unprompted => Cause::Respawn,
        other => other,
    }
}

fn do_spawn(app: &AppHandle, sup: &mut Sup, spawned: &SpawnedPgids, path: &str) {
    // mt#5606: with the database opt-in on, an unverifiable identity means NO
    // launch, decided before any preflight work or child exists.
    if let Some(reason) = sup.db.refusal() {
        tray_error!("{} not launched: {reason}", sup.daemon.labels.display_name);
        let label = failure_label(sup, "database config refused (see tray log)");
        set_status(app, sup, &label);
        clear_uptime(app, sup);
        return;
    }
    let bun = match resolve_program("bun", path) {
        Some(b) => b,
        None => {
            tray_error!(
                "bun not found on PATH — cannot spawn the {}",
                sup.daemon.labels.display_name
            );
            let label = failure_label(sup, "bun not found");
            set_status(app, sup, &label);
            // No running child results from this path — don't leave a prior
            // daemon's uptime line visible (mt#2299, reviewer R1 B2).
            clear_uptime(app, sup);
            return;
        }
    };
    let repo_root = match resolve_repo_root(path) {
        Some(r) => r,
        None => {
            tray_error!(
                "could not resolve Minsky repo root with src/cli.ts — refusing to spawn into a crash cwd (run `minsky cockpit install` or link the minsky bin)"
            );
            let label = failure_label(sup, "repo not found");
            set_status(app, sup, &label);
            clear_uptime(app, sup);
            return;
        }
    };
    // mt#2297: source-gated pre-flight rebuild. Only when the web source is
    // present (developer/source operator); a no-source install skips this and
    // serves whatever bundle ships with the app. Cockpit-only policy — the
    // `cockpit_mut()` guard is what keeps it from running for an entry with no
    // bundle (mt#3815).
    if sup.cockpit_mut().is_some() && cockpit_web_src(&repo_root).is_dir() {
        if let PreflightResult::Refuse = preflight_rebuild(app, sup, &bun, &repo_root, path) {
            let label = failure_label(sup, "start failed (see logs)");
            set_status(app, sup, &label);
            clear_uptime(app, sup);
            return;
        }
    }
    let cwd = spawn_cwd(sup.id, &repo_root);
    match with_spawn_plan(sup, &bun, &cwd, path, |spec| spawn_daemon(&spec)) {
        Ok((child, pid)) => {
            // A fresh child has not breached anything (mt#4105). Clearing here
            // rather than only on the exit path means no route into a new child
            // can inherit the previous one's verdict.
            sup.daemon.killed_for_ceiling = false;
            sup.daemon.child = Some(child);
            sup.daemon.last_spawn = Some(Instant::now());
            // mt#2299: a fresh tray-spawn is current as of now; record the
            // wall-clock start + the backend-source version it reflects so the
            // uptime line can render "running Xs, started against src @ HH:MM:SS".
            // Gate the source-mtime capture on the BACKEND source root, not the
            // web root (reviewer R1 B1). `set_source_mtime` is a no-op for an
            // entry with no watched source tree.
            sup.daemon.daemon_started_at = Some(SystemTime::now());
            let mtime = cockpit_backend_root(path)
                .and_then(|r| newest_backend_mtime_across(&cockpit_backend_roots(&r)));
            sup.set_source_mtime(mtime);
            record_spawned(spawned, sup.id.slug(), pid);
            tray_log::event(tray_log::daemon_spawn(
                sup.id.slug(),
                pid,
                spawn_cause(sup.cause),
            ));
            let starting = sup.daemon.labels.starting;
            set_status(app, sup, starting);
        }
        Err(e) => {
            tray_error!("{} spawn failed: {e}", sup.daemon.labels.display_name);
            let label = failure_label(sup, "start failed (see logs)");
            set_status(app, sup, &label);
            clear_uptime(app, sup);
        }
    }
}

/// Stop the running daemon. If we spawned it, kill our process group. If it was
/// ADOPTED (our health endpoint answers), kill the PID on the port. A foreign
/// listener (port in use but NOT our daemon) is never killed: `adopted_ok` must
/// be true for the port-owner kill path. Callers compute `adopted_ok` from a
/// fresh health probe so a conflict (someone else on the supervised port) is
/// left untouched.
fn do_stop(sup: &mut Sup, spawned: &SpawnedPgids, path: &str, adopted_ok: bool) -> StopTarget {
    stop_with_resolver(sup, spawned, adopted_ok, |port| pid_on_port(port, path))
}

fn stop_with_resolver(
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    adopted_ok: bool,
    resolve_pid: impl FnOnce(u16) -> Option<u32>,
) -> StopTarget {
    let adopted_ok = adopted_ok && !sup.db.blocks_adoption();
    let port = sup.daemon.port;
    if let Some(mut child) = sup.daemon.child.take() {
        // Only THIS entry's process group — the other registered daemon's is
        // left alone (AT2: killing one must not touch the other).
        let pgid = take_spawned(spawned, sup.id.slug());
        #[cfg(unix)]
        if let Some(pgid) = pgid {
            kill_group(pgid);
        }
        let _ = child.kill();
        // Record the exit only if the reap confirms it: a failed `wait` has
        // observed nothing.
        match child.wait() {
            Ok(status) => tray_log::event(tray_log::daemon_exit(
                sup.id.slug(),
                tray_log::EXIT_CLASS_STOPPED,
                status.code(),
                sup.cause,
                sup.replacing_stale,
            )),
            Err(e) => tray_warn!(
                "{} was killed but its exit could not be observed ({e}); no exit recorded",
                sup.daemon.labels.display_name
            ),
        }
        return match pgid {
            Some(pgid) => StopTarget::SpawnedGroup { pgid },
            None => StopTarget::SpawnedChildOnly {
                health_confirmed: adopted_ok,
            },
        };
    } else if adopted_ok {
        if let Some(pid) = resolve_pid(port) {
            kill_pid(pid);
            // No `daemon.exit` here: a signal sent is not an exit observed.
            // `stop_and_release_port` records it once the port is released.
            return StopTarget::PortHolder { pid };
        }
        // The kill was authorized and lsof resolved nothing — the stop attempt
        // used to end HERE, silently, which is one of the ways mt#4800's stale
        // daemon kept the port. The caller can now see it happened.
        return StopTarget::PortHolderUnresolved;
    }
    StopTarget::Untouched
}

/// Grace a SIGTERMed daemon gets to exit AND release its socket before the
/// escalation tier. Matches the TS side's `killZombie` default (2s), and covers
/// the kernel's socket teardown, which outlives process death (mt#4205's
/// observed kill-without-replace race).
const PORT_RELEASE_GRACE_MS: u64 = 2_000;
/// How often the release wait re-probes the port.
const PORT_RELEASE_POLL_MS: u64 = 150;

/// Poll until `port` stops answering the bind probe, or the budget elapses.
/// Returns whether the port is free.
async fn wait_port_free(port: u16, budget_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(budget_ms);
    loop {
        if !port_in_use(port) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(PORT_RELEASE_POLL_MS)).await;
    }
}

/// Stop this entry's daemon and WAIT until its port is actually released,
/// escalating to SIGKILL when the polite stop did not take (mt#4800). Returns
/// whether the port is free — the caller spawns only on `true`, because a spawn
/// into a held port exits with the CLI's incumbent-preserve refusal, gets
/// classified `AdoptedIncumbent` on the reprobe, and quietly re-adopts the very
/// daemon the restart meant to replace. That loop is how two merged fixes
/// stayed invisible for 25+ minutes on 2026-08-31 while every log looked calm.
///
/// This replaces the fixed 500ms sleep the stop→spawn sites used: the wait is
/// SHORTER in the common case (first re-probe at 150ms) and — the actual point
/// — it can tell the difference between a released port and a survived stop.
async fn stop_and_release_port(
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    adopted_ok: bool,
) -> bool {
    let target = do_stop(sup, spawned, path, adopted_ok);
    let released = release_port_after_stop(sup, path, target).await;
    // An adopted daemon is not our child, so there is no exit status to wait
    // on: its released port is the observation that it ended. A spawned child
    // was already recorded by `do_stop`, which reaped it.
    let adopted = matches!(
        target,
        StopTarget::PortHolder { .. } | StopTarget::PortHolderUnresolved
    );
    if adopted {
        if released {
            tray_log::event(tray_log::daemon_exit(
                sup.id.slug(),
                tray_log::EXIT_CLASS_STOPPED,
                None,
                sup.cause,
                sup.replacing_stale,
            ));
        } else {
            tray_warn!(
                "{} was signalled to stop but still holds port {}; no exit recorded",
                sup.daemon.labels.display_name,
                sup.daemon.port
            );
        }
    }
    released
}

/// The wait-and-escalate half of [`stop_and_release_port`]: whether the port
/// came free after `target` was stopped.
async fn release_port_after_stop(sup: &Sup, path: &str, target: StopTarget) -> bool {
    let port = sup.daemon.port;
    if wait_port_free(port, PORT_RELEASE_GRACE_MS).await {
        return true;
    }
    let holder_now = pid_on_port(port, path);
    match escalate_unreleased_port(target, holder_now) {
        Escalation::KillGroup { pgid } => {
            tray_warn!(
                "{} still holds port {port} after SIGTERM grace; SIGKILLing its process group {pgid}",
                sup.daemon.labels.display_name
            );
            kill_group_force(pgid);
        }
        Escalation::KillPid { pid } => {
            tray_warn!(
                "{} still holds port {port} after SIGTERM grace; SIGKILLing pid {pid}",
                sup.daemon.labels.display_name
            );
            kill_pid_force(pid);
        }
        Escalation::TermThenKill { pid } => {
            tray_warn!(
                "port {port} held by pid {pid}, which never got the stop signal; sending SIGTERM then SIGKILL",
            );
            kill_pid(pid);
            if wait_port_free(port, PORT_RELEASE_GRACE_MS).await {
                return true;
            }
            kill_pid_force(pid);
        }
        Escalation::Refuse => {
            tray_error!(
                "port {port} is still held after stopping {}, and its holder ({}) cannot be attributed to the daemon we stopped — leaving it alone",
                sup.daemon.labels.display_name,
                holder_now.map_or("unresolved".to_string(), |p| format!("pid {p}")),
            );
            return false;
        }
    }
    wait_port_free(port, PORT_RELEASE_GRACE_MS).await
}

// `health_ok(client, port)` lived here: a bare 2xx check against the cockpit's
// endpoint. mt#3815 replaced it with `entry_is_ours`, which asks the same
// question PER ENTRY and asserts the `service` identity rather than the status
// code. The widening matters because the tray acts on the answer by adopting,
// restarting, or SIGTERMing the port holder, and every Minsky service is built
// from the same monorepo and answers 200 the same way (mt#3148/mt#3142).

/// Build the registry: one [`Sup`] per selected [`DaemonId`], in menu order.
///
/// This is where ADR-038 §Question 3's "registry of named daemons" is actually
/// a registry: the supervisor below iterates whatever this returns, and adding a
/// third daemon is adding a variant plus an arm here.
fn build_registry(ownership: Ownership) -> Vec<Sup> {
    ownership
        .daemons()
        .map(|id| match id {
            DaemonId::Cockpit => Sup::new(
                id,
                // The port is read once, here, so every probe, spawn, adoption
                // decision and label for this entry provably refers to the same
                // one (mt#3988).
                SupervisedDaemon::new(
                    COCKPIT_LABELS,
                    cockpit_port(),
                    COCKPIT_HEALTH_PATH,
                    COCKPIT_SERVICE,
                ),
                DaemonPolicy::Cockpit(CockpitPolicy {
                    last_build_label: None,
                    daemon_source_mtime: None,
                }),
            ),
            DaemonId::Mcp => Sup::new(
                id,
                SupervisedDaemon::new(
                    registry::MCP_LABELS,
                    registry::MCP_PORT,
                    registry::MCP_HEALTH_PATH,
                    registry::MCP_SERVICE,
                ),
                DaemonPolicy::Mcp,
            ),
            DaemonId::Reviewer => Sup::new(
                id,
                SupervisedDaemon::new(
                    registry::REVIEWER_LABELS,
                    registry::REVIEWER_PORT,
                    registry::REVIEWER_HEALTH_PATH,
                    registry::REVIEWER_SERVICE,
                ),
                DaemonPolicy::Reviewer,
            ),
            DaemonId::Ops => Sup::new(
                id,
                SupervisedDaemon::new(
                    registry::OPS_LABELS,
                    registry::OPS_PORT,
                    registry::OPS_HEALTH_PATH,
                    registry::OPS_SERVICE,
                ),
                DaemonPolicy::Ops(ownership.package()),
            ),
        })
        .collect()
}

/// Resolve every entry's database launch identity once, at supervisor start
/// (mt#5606). Entries absent from the registry (an external Reviewer) are never
/// resolved. A config change takes effect on the next tray start.
fn apply_db_opt_in(entries: &mut [Sup], state_dir: &Path) {
    let ids: Vec<DaemonId> = entries.iter().map(|s| s.id).collect();
    for (id, launch) in service_db::resolve(state_dir, &ids) {
        if let Some(sup) = entry_mut(entries, id) {
            if let Some(reason) = launch.refusal() {
                tray_error!("{}: database opt-in refused: {reason}", id.slug());
            }
            sup.db = launch;
        }
    }
}

fn entry_mut(entries: &mut [Sup], id: DaemonId) -> Option<&mut Sup> {
    entries.iter_mut().find(|s| s.id == id)
}

/// Whether this entry's daemon is answering AND identifies itself as the one we
/// expect. The single question every lifecycle decision below is built on.
async fn entry_is_ours(client: &reqwest::Client, sup: &Sup) -> bool {
    if sup.db.blocks_adoption() && sup.daemon.child.is_none() {
        return false;
    }
    daemon_core::probe_endpoint(
        client,
        sup.daemon.port,
        sup.daemon.health_path,
        sup.db.blocks_adoption(),
    )
    .await
    .is_ours(sup.daemon.expected_service)
}

/// Adopt a health-confirmed daemon of ours: monitor it rather than spawn beside
/// it, restarting first if this entry's policy says the running one is stale.
async fn adopt_running(app: &AppHandle, sup: &mut Sup, spawned: &SpawnedPgids, path: &str) {
    match adopt_decision(sup, path) {
        AdoptDecision::Stale => {
            // Adopted daemon predates the current backend source (the
            // 2026-06-04 8-day-stale case) — restart it (kill the
            // health-confirmed daemon, respawn fresh) so new widget
            // registrations / routes load before we report ready (mt#2299).
            // The spawn keeps the cause of whatever action found the stale
            // daemon; the exit is recorded as `stale-adoption`.
            sup.replacing_stale = true;
            let released = stop_and_release_port(sup, spawned, path, true).await;
            sup.replacing_stale = false;
            if released {
                do_spawn(app, sup, spawned, path);
            }
            if !released {
                // Same shape as stop_entry's blocked branch: a spawn into
                // the held port would refuse and re-adopt the stale daemon.
                tray_warn!(
                    "{} stale-adoption restart blocked: port {} was not released",
                    sup.daemon.labels.display_name,
                    sup.daemon.port
                );
                report_conflict(app, sup, path);
                clear_uptime(app, sup);
            }
        }
        AdoptDecision::Fresh {
            started,
            source_mtime,
        } => {
            sup.daemon.daemon_started_at = started;
            sup.set_source_mtime(source_mtime);
            let running = sup.daemon.labels.running;
            set_status(app, sup, running);
            refresh_uptime(app, sup, None);
        }
    }
}

/// Adopt-or-spawn-or-surface-a-conflict for ONE entry. The boot path and the
/// explicit Start command are the same decision, so they are the same function
/// (before mt#3815 the two were copy-pasted, eviction retry and all).
async fn bring_up(
    app: &AppHandle,
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    client: &reqwest::Client,
) {
    // mt#5352 cutover: the reviewer ran as the launchd job
    // `local.minsky.reviewer` before this entry existed. Two supervisors on
    // one port would each restart what the other stops, so the job is removed,
    // and its absence confirmed, before the first adopt-or-spawn decision. If
    // launchd may still own the reviewer the tray takes NO ownership: adopting
    // it would leave a tray Restart racing launchd's keep-alive.
    //
    // Once the job is gone, a server it started may still be draining (launchd
    // kills its wrapper after the job's exit timeout, not the server). Adopting
    // that server below is safe, since nothing else supervises it any more, and
    // the poll loop respawns it once it exits.
    if sup.id == DaemonId::Reviewer && !sup.cutover_done {
        // In restricted mode a legacy job is an operator conflict. Never remove it.
        let removal = if sup.db.blocks_adoption() {
            match crate::launchd::launchd_job_loaded(registry::REVIEWER_LAUNCHD_LABEL) {
                Some(false) => crate::launchd::LaunchdRemoval::Absent,
                _ => crate::launchd::LaunchdRemoval::Failed,
            }
        } else {
            crate::launchd::remove_launchd_job(registry::REVIEWER_LAUNCHD_LABEL)
        };
        match removal {
            crate::launchd::LaunchdRemoval::Absent => {
                sup.cutover_blocked = false;
                sup.cutover_done = true;
            }
            crate::launchd::LaunchdRemoval::Removed => {
                sup.cutover_blocked = false;
                sup.cutover_done = true;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            crate::launchd::LaunchdRemoval::Failed => {
                sup.cutover_blocked = true;
                report_cutover_blocked(app, sup);
                return;
            }
        }
    }
    let port = sup.daemon.port;
    match startup_action(sup, client).await {
        // mt#5606: under the database opt-in a listener this tray did not launch
        // is never adopted: its role cannot be verified. It is a conflict.
        DaemonAction::Adopt => adopt_running(app, sup, spawned, path).await,
        DaemonAction::Conflict => {
            // gh#1761: before showing "conflict" to the operator, check if the
            // port holder is the legacy `com.minsky.cockpit` launchd agent
            // (installed by `minsky cockpit install`). If so, evict it (bootout
            // + disable) and retry — ADR-014 single-ownership.
            //
            // Cockpit-only, and not merely by convention: the plist it evicts is
            // the COCKPIT daemon's, so running it for another entry would take a
            // legacy cockpit agent down because something unrelated found its
            // own port busy.
            let evicted = !sup.db.blocks_adoption()
                && sup.id == DaemonId::Cockpit
                && try_evict_legacy_launchd(pid_on_port(port, path));
            if evicted {
                // Give the OS ~1 s to release the port, then re-check.
                tokio::time::sleep(Duration::from_secs(1)).await;
                match startup_action(sup, client).await {
                    DaemonAction::Adopt => adopt_running(app, sup, spawned, path).await,
                    DaemonAction::Conflict => {
                        // Still blocked even after eviction — show label.
                        report_conflict(app, sup, path);
                        clear_uptime(app, sup);
                    }
                    DaemonAction::Spawn => do_spawn(app, sup, spawned, path),
                }
            } else {
                report_conflict(app, sup, path);
                clear_uptime(app, sup);
            }
        }
        DaemonAction::Spawn => do_spawn(app, sup, spawned, path),
    }
}

/// Common Stop/Restart completion, including an explicit Start after TERM.
/// Only the drainable entries can suspend this operation across events.
async fn stop_entry(
    app: &AppHandle,
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    client: &reqwest::Client,
    mut next: Effect,
) {
    let port = sup.daemon.port;
    let released = if sup.drain.is_some() {
        let was_blocked = sup.stop_failed;
        let Some((drain, code)) = native_drain::advance(sup, spawned, path) else {
            if sup.stop_failed && !was_blocked {
                tray_error!("{}: stop identity lost or exit unconfirmed", sup.id.slug());
                let label = failure_label(sup, "exit unconfirmed (see logs)");
                set_status(app, sup, &label);
            }
            return;
        };
        tray_log::event(tray_log::daemon_exit(
            sup.id.slug(),
            tray_log::EXIT_CLASS_STOPPED,
            code,
            drain.cause,
            sup.replacing_stale,
        ));
        next = drain.next;
        sup.cause = next.cause();
        wait_port_free(port, PORT_RELEASE_GRACE_MS).await
    } else if matches!(sup.id, DaemonId::Reviewer | DaemonId::Ops) {
        sup.stop_failed = false;
        sup.drain = native_drain::begin(sup, next, path, client).await;
        if sup.drain.is_some() {
            let label = failure_label(sup, "stopping");
            set_status(app, sup, &label);
            return;
        }
        !port_in_use(port)
    } else {
        let ours = entry_is_ours(client, sup).await;
        if next == Effect::Shutdown {
            if let StopTarget::PortHolder { pid } = do_stop(sup, spawned, path, ours) {
                tray_info!(
                    "shutdown: sent SIGTERM to adopted {} (pid {pid}); its exit is not observed",
                    sup.daemon.labels.display_name
                );
            }
            return;
        }
        if sup.daemon.child.is_none() && !ours {
            !port_in_use(port)
        } else {
            stop_and_release_port(sup, spawned, path, ours).await
        }
    };

    if !replacement_allowed(sup, released) {
        clear_uptime(app, sup);
        if port_in_use(port) {
            report_conflict(app, sup, path);
        } else {
            let label = failure_label(sup, "stop failed (see logs)");
            set_status(app, sup, &label);
        }
        sup.stop_failed = next == Effect::Stop;
        if next == Effect::OperatorRestart {
            notify_operator_restart(app, sup, false);
        }
    } else if matches!(next, Effect::Stop | Effect::Shutdown) {
        let stopped = sup.daemon.labels.stopped;
        set_status(app, sup, stopped);
        clear_uptime(app, sup);
    } else {
        do_spawn(app, sup, spawned, path);
        if next == Effect::OperatorRestart {
            confirm_restart(app, sup);
        }
    }
    sup.cause = Cause::default();
}

/// A lifecycle action, as far as the operator-intent and cutover holds care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lifecycle {
    /// The menu's Stop.
    Stop,
    /// A restart with no operator behind it: a source-change auto-restart, a
    /// port-conflict retry.
    Restart,
    /// The menu's Restart.
    OperatorRestart,
    /// Quitting the tray.
    Shutdown,
    /// A poll tick.
    Poll,
    /// Our child exited and the supervisor would decide whether to respawn.
    ChildExit,
    /// No child of ours and the supervisor would take the port over.
    NoChildTakeover,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Proceed,
    Ignore,
    /// Bring the entry up again, which retries the launchd cutover.
    RetryCutover,
}

/// Whether a lifecycle action may run, given the two holds on an entry. Pure,
/// so every transition is testable without a tray.
///
/// - A blocked cutover (mt#5352) means launchd may still own the process, so
///   nothing acts on it: not a Stop, not a restart, not a quit, not a poll.
///   The menu's Restart retries the cutover instead (as Start does).
/// - An operator Stop holds until the operator starts or restarts the daemon:
///   automatic restarts, child exits and the no-child takeover all leave it
///   down.
fn lifecycle_verdict(action: Lifecycle, sup: &Sup) -> Verdict {
    verdict_for(action, sup.held_stopped, sup.cutover_blocked)
}

fn verdict_for(action: Lifecycle, held_stopped: bool, cutover_blocked: bool) -> Verdict {
    if cutover_blocked {
        return match action {
            Lifecycle::OperatorRestart => Verdict::RetryCutover,
            _ => Verdict::Ignore,
        };
    }
    if held_stopped {
        return match action {
            Lifecycle::Restart | Lifecycle::ChildExit | Lifecycle::NoChildTakeover => {
                Verdict::Ignore
            }
            Lifecycle::Stop
            | Lifecycle::OperatorRestart
            | Lifecycle::Shutdown
            | Lifecycle::Poll => Verdict::Proceed,
        };
    }
    Verdict::Proceed
}

/// Whether a Stop that could not free its port is still the state to report:
/// only while the operator's Stop holds and something still holds the port.
/// Pure, so the transition is testable without a tray.
fn failed_stop_still_holds(held_stopped: bool, port_held: bool) -> bool {
    held_stopped && port_held
}

fn report_cutover_blocked(app: &AppHandle, sup: &mut Sup) {
    let label = failure_label(sup, "launchd job still loaded (see logs)");
    set_status(app, sup, &label);
    clear_uptime(app, sup);
}

fn confirm_restart(app: &AppHandle, sup: &mut Sup) {
    if sup.daemon.child.is_some() {
        // Spawned — which is NOT the same as serving (PR #3398 R1). Hand the
        // verdict to the poll loop, which already asks the only question that
        // settles it.
        sup.pending_operator_restart = Some(OPERATOR_RESTART_CONFIRM_POLLS);
    } else {
        // Refused over a foreign listener, or the spawn never started. Already
        // settled — do not make the operator wait out the confirm window for an
        // answer we have.
        notify_operator_restart(app, sup, false);
    }
}

/// Defer a stop or restart until the daemon is idle: the reviewer until its
/// in-flight reviews finish (mt#5352), the ops daemon until no loop is mid-run
/// (mt#5508). Returns `true` when the operation was deferred, in which case the
/// caller does nothing now and `IdleGateCleared` performs it later.
///
/// Every other entry returns `false` immediately and stops as before.
///
/// A second request while a wait is running replaces the pending operation
/// rather than starting a second wait, so the operator's latest click is the
/// one that runs.
fn defer_behind_idle_gate(
    app: &AppHandle,
    sup: &mut Sup,
    op: GatedOp,
    client: &reqwest::Client,
) -> bool {
    // What the wait is for, in the words of the warning below. Entries with
    // nothing to wait for are stopped at once.
    let busy_with = match sup.policy {
        DaemonPolicy::Reviewer => "reviews still in flight",
        DaemonPolicy::Ops(_) => "a loop still running",
        DaemonPolicy::Cockpit(_) | DaemonPolicy::Mcp => return false,
    };
    let waits_for_ops = matches!(sup.policy, DaemonPolicy::Ops(_));
    let Some(generation) = sup.idle_gate.request(op) else {
        // A waiter is already running; it will release `op`.
        return true;
    };
    let Some(handle) = app.try_state::<SupervisorHandle>() else {
        // No channel to report back on: stop now rather than never.
        sup.idle_gate.abandon();
        return false;
    };
    let tx = handle.0.clone();
    let client = client.clone();
    let id = sup.id;
    let port = sup.daemon.port;
    let name = sup.daemon.labels.display_name;
    tokio::spawn(async move {
        let outcome = wait_for_idle(&client, port, waits_for_ops).await;
        if outcome == GateOutcome::CeilingReached {
            tray_warn!("{name}: {busy_with} after the idle ceiling — stopping anyway");
        }
        let _ = tx.send(SupervisorCmd::IdleGateCleared(id, generation));
    });
    true
}

/// What the supervisor does after one of its own children exits, per
/// `daemon_core::classify_exit`.
///
/// The two exit-0 classes are why this is a `match` rather than "respawn on
/// exit" (mt#3814): an adopt-race exit means something of ours already serves
/// the port, and respawning would put a second daemon beside it.
///
/// **`CleanStop` still respawns**, and deliberately: the spec's amendment table
/// says a ppid-transition self-exit must not be treated "as a crash-loop
/// signal", which is about the THROTTLE ACCOUNTING, not about abandoning the
/// daemon. A supervisor that stopped restoring a daemon because it exited
/// tidily would have stopped supervising it. What `CleanStop` skips is the
/// restart-storm timestamp, so a tidy exit never contributes to a crash-loop
/// alert.
async fn handle_child_exit(
    app: &AppHandle,
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    class: ExitClass,
    poll_now: Instant,
) {
    match class {
        ExitClass::AdoptedIncumbent => {
            tray_info!(
                "{} child exited but an incumbent of ours holds port {} — adopting it rather than respawning (mt#3814 adopt race)",
                sup.daemon.labels.display_name, sup.daemon.port
            );
            // No throttle increment and no restart timestamp: nothing crashed,
            // and a benign race is not a crash-loop signal.
            sup.daemon.consecutive_http_failed = 0;
            sup.daemon.last_http_alert = None;
            sup.daemon.last_process_started_at_ms = None;
            sup.daemon.daemon_started_at = adopted_start_time(sup, path);
            let running = sup.daemon.labels.running;
            set_status(app, sup, running);
            refresh_uptime(app, sup, None);
        }
        ExitClass::Conflict => {
            tray_warn!(
                "{} child exited against a foreign listener on port {} — not respawning into a port that will keep refusing",
                sup.daemon.labels.display_name, sup.daemon.port
            );
            sup.daemon.consecutive_http_failed = 0;
            sup.daemon.last_http_alert = None;
            report_conflict(app, sup, path);
            clear_uptime(app, sup);
        }
        ExitClass::CleanStop | ExitClass::Crash | ExitClass::CeilingKill => {
            // The crash-exit path (restart-storm) owns the alerting for this
            // case; reset the HTTP-failure counter so the two paths don't
            // double-alert.
            sup.daemon.consecutive_http_failed = 0;
            sup.daemon.last_http_alert = None;
            clear_uptime(app, sup);
            // Clear last_process_started_at_ms so the first successful health
            // poll after respawn does NOT double-count a restart via the
            // adopted-daemon change-detection path.
            sup.daemon.last_process_started_at_ms = None;
            if class == ExitClass::Crash {
                // Record this crash; the next poll will prune + check the threshold.
                sup.daemon.restart_timestamps.push(poll_now);
                tray_warn!(
                    "[watchdog] {} child crash: {} restarts in window",
                    sup.daemon.labels.display_name,
                    sup.daemon.restart_timestamps.len()
                );
            } else {
                let why = if class == ExitClass::CeilingKill {
                    "was terminated for breaching its memory ceiling"
                } else {
                    "exited cleanly"
                };
                tray_info!(
                    "{} child {why} — restoring it without counting a crash",
                    sup.daemon.labels.display_name
                );
            }
            if throttle_ok(sup.daemon.last_spawn, Instant::now(), RESPAWN_THROTTLE) {
                do_spawn(app, sup, spawned, path);
            } else {
                // Crash-looping: exited within the respawn-throttle window
                // (e.g. a syntax error in server.ts that makes the new process
                // fail to bind). Surface the stderr tail instead of a silent
                // "stopped" (mt#2299 #5).
                let label = match daemon_error_tail(sup) {
                    Some(e) => failure_label(sup, &format!("start failed: {e} (see logs)")),
                    None => sup.daemon.labels.stopped.to_string(),
                };
                set_status(app, sup, &label);
            }
        }
    }
}

/// The healthy-poll arm's per-daemon half: what to do when this entry answered
/// and identified itself.
///
/// The not-ready watchdog lives here rather than in the core because the
/// READING of the health body is per-entry (`db` for the cockpit, `ready` for
/// the MCP daemon); the counters it drives are generic and live on
/// `SupervisedDaemon` (mt#4472).
///
/// Returns what the watchdog decided rather than acting on it. A restart needs
/// `spawned`, `path` and a `client` and is `async`; this function has none of
/// those and is sync, so returning the decision keeps the IO in `poll_entry`
/// and leaves the decision itself unit-testable without a daemon
/// (`testing-standards.mdc §Testable Design`).
#[must_use]
fn handle_healthy_poll(
    app: &AppHandle,
    sup: &mut Sup,
    probe: &daemon_core::HealthProbe,
    poll_now: Instant,
) -> Option<String> {
    // mt#5606: a healthy listener with no child of ours is an adoption by
    // another route. Under the database opt-in it is neither monitored as ours
    // nor labelled running.
    if sup.db.blocks_adoption() && sup.daemon.child.is_none() {
        let label = failure_label(sup, "unverified listener (database opt-in)");
        set_status(app, sup, &label);
        clear_uptime(app, sup);
        return None;
    }
    // An answer from the right service that is not 2xx: the daemon is up and
    // says it is unwell. Restarting cannot fix what a 503 reports (mt#2949), so
    // this is a LABEL, not a lifecycle decision.
    if !probe.http_ok() {
        let label = failure_label(
            sup,
            &format!("unhealthy (HTTP {})", probe.status.unwrap_or_default()),
        );
        set_status(app, sup, &label);
        refresh_uptime(app, sup, None);
        return None;
    }

    let readiness = readiness_from_body(&sup.policy, probe.body.as_ref());

    // --- Watchdog: not-ready detection (mt#4472) ---
    let mut restart_reason: Option<String> = None;
    match readiness {
        Readiness::Serving | Readiness::Abstain => {
            if sup.daemon.consecutive_not_ready > 0 {
                tray_info!(
                    "[watchdog] {} recovered after {} not-ready polls",
                    sup.daemon.labels.display_name,
                    sup.daemon.consecutive_not_ready
                );
            }
            sup.daemon.consecutive_not_ready = 0;
            // Condition cleared — next episode re-alerts immediately.
            sup.daemon.last_not_ready_alert = None;
        }
        Readiness::NotServing(state) => {
            sup.daemon.consecutive_not_ready += 1;
            let alert_cooldown_elapsed = sup
                .daemon
                .last_not_ready_alert
                .map(|t| poll_now.duration_since(t) >= ALERT_COOLDOWN)
                .unwrap_or(true);
            let restart_cooldown_elapsed = sup
                .daemon
                .last_not_ready_restart
                .map(|t| poll_now.duration_since(t) >= NOT_READY_RESTART_COOLDOWN)
                .unwrap_or(true);
            let outcome = assess_not_ready(
                sup.daemon.consecutive_not_ready,
                alert_cooldown_elapsed,
                restart_cooldown_elapsed,
            );

            // The duration is derived from OUR OWN poll count, never from a
            // timestamp in the daemon's body (mt#4472).
            //
            // The decision stands; its original stated reason did not (mt#4538).
            // That reason read "`dbHealth.lastAttemptAt` is frozen at process
            // boot", generalized from one 102-minute window in which the field
            // sat at the boot instant. It is not frozen — it dates an INIT
            // ATTEMPT, and init happens only at boot and on a re-init, so it
            // holds precisely when nothing has been re-attempted. Two live reads
            // on 2026-08-25 found it 2384s and 3769s PAST boot, each coincident
            // with a logged pool recycle.
            //
            // The real reason is stronger: an init-attempt stamp is not a
            // not-ready duration on any daemon, moving or still, so no reading
            // of it would have answered this question. `dbHealth.lastSuccessAt`
            // (added by mt#4538) IS the field that dates reachability, and this
            // watchdog still does not read it — what we need is how long WE have
            // observed not-ready, which is our own poll count, not the daemon's
            // view of its database.
            let sustained_secs = sup.daemon.consecutive_not_ready as u64 * POLL_INTERVAL.as_secs();

            if outcome.alert || outcome.restart {
                let reason = format!(
                    "{} has been unable to serve DB-backed work ({state}) for {sustained_secs}s. \
                     Check logs: {}",
                    sup.daemon.labels.display_name, sup.daemon.labels.stderr_log_hint,
                );
                if outcome.alert {
                    notify_daemon_unhealthy(app, sup.daemon.labels.display_name, &reason);
                    tray_warn!("[watchdog] not-ready alert: {}", reason);
                    sup.daemon.last_not_ready_alert = Some(poll_now);
                }
                if outcome.restart {
                    // SC4: the restart is attributable — reason AND the observed
                    // duration, so it never reads as a spontaneous respawn.
                    tray_warn!(
                        "[watchdog] not-ready RESTART of {} after {sustained_secs}s unserving \
                         ({state}) — RFC \"Thin hooks\" §Answerer recovery",
                        sup.daemon.labels.display_name,
                    );
                    sup.daemon.last_not_ready_restart = Some(poll_now);
                    // The counter restarts with the daemon: the replacement has
                    // not been observed unserving yet, and carrying the old
                    // streak forward would re-trip the threshold on its first
                    // bad poll.
                    sup.daemon.consecutive_not_ready = 0;
                    restart_reason = Some(reason);
                }
            }
        }
    }
    // Daemon HTTP is up (serving or not) — still show running: it answers UI
    // requests either way; only DB-backed work fails.
    let running = sup.daemon.labels.running;
    set_status(app, sup, running);
    // mt#2299: keep the uptime line ticking while healthy.
    refresh_uptime(app, sup, probe.body.as_ref());
    restart_reason
}

/// Whether a health body says the daemon can currently serve DB-backed work.
///
/// Per-entry because the two daemons publish different fields — which is not an
/// inconsistency to normalize away here: `ready` is the MCP daemon's own
/// end-to-end verdict (mt#4471 races a real round trip against a timer), while
/// the cockpit publishes the raw `db` state. Reading each one's actual signal
/// beats inventing a lowest common denominator.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Readiness {
    /// Serving. Resets the counter.
    Serving,
    /// Answering, but reporting it cannot serve. Carries the operator-facing
    /// state word for the alert text.
    NotServing(String),
    /// The body does not say, or says not-ready for an EXPECTED reason. Treated
    /// exactly like `Serving` for counting purposes: this watchdog's action is
    /// destructive, so "cannot tell" must never accumulate toward it.
    Abstain,
}

fn readiness_from_body(policy: &DaemonPolicy, body: Option<&serde_json::Value>) -> Readiness {
    match policy {
        DaemonPolicy::Cockpit(_) => match db_status_from_body(body) {
            DbStatus::Ok => Readiness::Serving,
            // `Unknown` means the body carried no `db` field we understood —
            // abstain rather than counting it as a fault.
            DbStatus::Unknown => Readiness::Abstain,
            other => Readiness::NotServing(format!("db: {other:?}").to_lowercase()),
        },
        DaemonPolicy::Mcp => {
            // SC5: `unconfigured` is `ready: false` BY DESIGN — the offline/dev
            // boot, which `health-payload.ts` documents and the CI bundle-boot
            // smoke gate depends on. Restarting it would loop forever on a
            // daemon that is behaving exactly as intended.
            let mode = body
                .and_then(|v| v.get("persistence"))
                .and_then(|v| v.get("mode"))
                .and_then(|v| v.as_str());
            if mode == Some("unconfigured") {
                return Readiness::Abstain;
            }
            match body.and_then(|v| v.get("ready")).and_then(|v| v.as_bool()) {
                Some(true) => Readiness::Serving,
                Some(false) => Readiness::NotServing("db: degraded".to_string()),
                // No `ready` field at all: a daemon built before mt#4471. Absent
                // is not false — treating it as not-ready would restart-loop
                // every older build.
                None => Readiness::Abstain,
            }
        }
        // The reviewer's health body carries no readiness field: a reviewer
        // that cannot reach its database fails its reviews loudly rather than
        // reporting not-ready, so there is nothing here to count.
        DaemonPolicy::Reviewer => Readiness::Abstain,
        // The ops daemon's health body reports each loop's last run and error
        // count, not a readiness flag: a loop that cannot reach the database
        // records a failed run and tries again at its next interval, and a
        // restart would not change that.
        DaemonPolicy::Ops(_) => Readiness::Abstain,
    }
}

/// What the not-ready watchdog does this poll. Pure: no clock, no IO, no
/// `Sup` — every input is a value, so the threshold and both cooldowns are
/// testable without a daemon or a running tray.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NotReadyOutcome {
    alert: bool,
    restart: bool,
}

fn assess_not_ready(
    consecutive_not_ready: u32,
    alert_cooldown_elapsed: bool,
    restart_cooldown_elapsed: bool,
) -> NotReadyOutcome {
    if consecutive_not_ready <= NOT_READY_POLL_THRESHOLD {
        // Below the threshold nothing happens — the single transient degraded
        // poll (observed live, self-cleared in <30s) must not reach either arm.
        return NotReadyOutcome {
            alert: false,
            restart: false,
        };
    }
    NotReadyOutcome {
        alert: alert_cooldown_elapsed,
        restart: restart_cooldown_elapsed,
    }
}

/// One poll tick for ONE registry entry.
///
/// Generic apart from the two `match sup.policy` hooks it delegates to. Before
/// mt#3815 this was ~200 inline lines of the cockpit's `select!` arm.
async fn poll_entry(
    app: &AppHandle,
    sup: &mut Sup,
    spawned: &SpawnedPgids,
    path: &str,
    client: &reqwest::Client,
) {
    if lifecycle_verdict(Lifecycle::Poll, sup) == Verdict::Ignore {
        report_cutover_blocked(app, sup);
        return;
    }
    let port = sup.daemon.port;
    if sup.stop_failed {
        if failed_stop_still_holds(sup.held_stopped, port_in_use(port)) {
            let label = failure_label(sup, &format!("stop failed: port {port} still held"));
            set_status(app, sup, &label);
            return;
        }
        sup.stop_failed = false;
    }
    let before = restricted_listener(sup, path);
    let probe = daemon_core::probe_endpoint(
        client,
        port,
        sup.daemon.health_path,
        sup.db.blocks_adoption(),
    )
    .await;
    let poll_now = Instant::now();

    // --- Watchdog: restart-storm detection ---
    // Prune timestamps older than the rolling window.
    sup.daemon
        .restart_timestamps
        .retain(|t| poll_now.duration_since(*t) < RESTART_STORM_WINDOW);

    if sup.daemon.restart_timestamps.len() > RESTART_STORM_THRESHOLD {
        let cooldown_elapsed = sup
            .daemon
            .last_restart_alert
            .map(|t| poll_now.duration_since(t) >= ALERT_COOLDOWN)
            .unwrap_or(true);
        if cooldown_elapsed {
            let reason = format!(
                "{} {} restarts in the last {}m — possible crash-loop. \
                 Check logs: {}",
                sup.daemon.restart_timestamps.len(),
                sup.daemon.labels.display_name,
                RESTART_STORM_WINDOW.as_secs() / 60,
                sup.daemon.labels.stderr_log_hint,
            );
            notify_daemon_unhealthy(app, sup.daemon.labels.display_name, &reason);
            sup.daemon.last_restart_alert = Some(poll_now);
            tray_warn!("[watchdog] restart-storm alert: {}", reason);
        }
    } else {
        // Condition cleared — next episode re-alerts immediately.
        sup.daemon.last_restart_alert = None;
    }

    // --- Memory ceiling: enforced from OUT of process (mt#4105) ---
    //
    // Deliberately ahead of the `if ours` branch, which returns early on a
    // healthy daemon. A wedged event loop fails the health probe and would be
    // reached either way, but a daemon that is ballooning while STILL serving
    // would never be — and the ceiling is about size, not liveness.
    //
    // `child.id()` rather than the discovery record's pid: this arm governs a
    // child THIS supervisor spawned, so the pid is one it owns. An adopted
    // daemon is another process's to police (see the spec's Out of scope).
    if let Some(pid) = sup.daemon.child.as_ref().map(|c| c.id()) {
        let measured = daemon_memory_bytes(pid);
        if breaches_ceiling(measured, MEMORY_CEILING_BYTES) {
            let bytes = measured.unwrap_or(0);
            tray_warn!(
                "{} pid {pid} at {} MB exceeds the {} MB ceiling — SIGKILL \
                 (its in-process watcher cannot fire if its event loop is wedged)",
                sup.daemon.labels.display_name,
                bytes / (1024 * 1024),
                MEMORY_CEILING_BYTES / (1024 * 1024),
            );
            // Record BEFORE killing: the flag is what the next poll's
            // `classify_exit` reads to tell this from a crash, and a kill that
            // raced the flag would be counted against the restart throttle.
            sup.daemon.killed_for_ceiling = true;
            kill_pid_force(pid);
            // Cooldown-gated like every other alert here (PR #3045 R1): a daemon
            // that balloons, is killed, respawns and balloons again would
            // otherwise toast on every cycle. The kill itself is NOT gated —
            // only the notification is.
            let cooldown_elapsed = sup
                .daemon
                .last_ceiling_alert
                .map(|t| poll_now.duration_since(t) >= ALERT_COOLDOWN)
                .unwrap_or(true);
            if cooldown_elapsed {
                notify_daemon_unhealthy(
                    app,
                    sup.daemon.labels.display_name,
                    &format!(
                        "{} exceeded its {} MB memory ceiling and was terminated. It is being \
                         restarted automatically — no action needed unless this repeats. Logs: {}",
                        sup.daemon.labels.display_name,
                        MEMORY_CEILING_BYTES / (1024 * 1024),
                        sup.daemon.labels.stderr_log_hint,
                    ),
                );
                sup.daemon.last_ceiling_alert = Some(poll_now);
            }
            // Let the next tick observe the exit through the normal path rather
            // than reaping here: `handle_child_exit` owns respawn, throttling and
            // status, and duplicating any of that is how the two disagree.
            return;
        }
    }

    // Only try_wait after the PID watchdog has finished. A reaped PID
    // can be reused immediately. The exit arm below consumes it this tick.
    let ours = poll_can_claim(
        sup,
        probe.is_ours(sup.daemon.expected_service),
        before,
        path,
    );
    if !ours && matches!(sup.policy, DaemonPolicy::Ops(Owner::External)) {
        refresh_uptime(app, sup, None);
    }
    if ours {
        // Reap a child that died while an incumbent of ours took the port.
        //
        // Found by mt#3815's live acceptance run: the healthy branch returns
        // before the child-exit branch below is ever reached, so an entry whose
        // child lost a bind race kept a DEAD `Child` handle and a stale process
        // group. Two things then disagree with reality — `handle_child_exit`
        // never runs, so the entry never enters the ADOPTED state its status
        // claims; and `do_stop` takes the dead child, kills its empty group, and
        // therefore never stops the daemon actually serving, so Quit would leave
        // it running (AT5). The pre-mt#3815 single-daemon loop had the same
        // early return and the same latent hole.
        let dead_child = if sup.db.blocks_adoption() {
            None
        } else {
            match sup.daemon.child.as_mut().map(|c| c.try_wait()) {
                Some(Ok(Some(status))) => Some(status.code()),
                _ => None,
            }
        };
        if let Some(code) = dead_child {
            tray_info!(
                "{} child exited ({code:?}) but an incumbent of ours serves port {} — adopting it",
                sup.daemon.labels.display_name,
                port
            );
            tray_log::event(tray_log::daemon_exit(
                sup.id.slug(),
                ExitClass::AdoptedIncumbent.as_str(),
                code,
                Cause::Unprompted,
                false,
            ));
            sup.daemon.child = None;
            // Forget the group WITHOUT killing it: the incumbent is not in it,
            // and the child that was is already gone.
            let _ = take_spawned(spawned, sup.id.slug());
            sup.daemon.daemon_started_at = adopted_start_time(sup, path);
        }

        // Health restored — reset failure counter + cooldown.
        if sup.daemon.consecutive_http_failed > 0 {
            tray_info!(
                "[watchdog] {} health restored after {} failed polls",
                sup.daemon.labels.display_name,
                sup.daemon.consecutive_http_failed
            );
        }
        sup.daemon.consecutive_http_failed = 0;
        sup.daemon.last_http_alert = None;

        // Detect adopted-daemon restarts via processStartedAtMs change.
        if let (Some(prev), Some(curr)) = (
            sup.daemon.last_process_started_at_ms,
            probe.process_started_at_ms,
        ) {
            if curr != prev {
                sup.daemon.restart_timestamps.push(poll_now);
                tray_log::event(tray_log::Event::DaemonExternalRestart {
                    daemon: sup.id.slug(),
                    previous_started_at_ms: prev,
                    started_at_ms: curr,
                });
            }
        }
        if probe.process_started_at_ms.is_some() {
            sup.daemon.last_process_started_at_ms = probe.process_started_at_ms;
        }

        // mt#4472: the watchdog DECIDES in `handle_healthy_poll` and the restart
        // happens here, where `spawned`/`path`/`client` are in scope and we can
        // await. `stop_entry` already refuses to restart over a foreign
        // listener, so the not-ready path inherits that safety rather than
        // re-implementing it.
        //
        // Reconciling with the rule three lines into `handle_healthy_poll`
        // ("Restarting cannot fix what a 503 reports (mt#2949), so this is a
        // LABEL, not a lifecycle decision"): that still holds and is untouched.
        // It governs a NON-2xx answer — the daemon reporting an upstream fault
        // it is merely relaying. This path is the opposite case: a 2xx answer
        // whose body says the daemon's OWN pool is not serving, which a restart
        // demonstrably does fix (`minsky mcp restart --execute` cleared exactly
        // this twice on 2026-08-24) and which the Accepted RFC "Thin hooks"
        // §Answerer recovery requires a supervisor restart for.
        if let Some(reason) = handle_healthy_poll(app, sup, &probe, poll_now) {
            notify_daemon_unhealthy(
                app,
                sup.daemon.labels.display_name,
                &format!("Restarting: {reason}"),
            );
            sup.cause = Cause::WatchdogNotReady;
            stop_entry(app, sup, spawned, path, client, Effect::Restart).await;
            sup.cause = Cause::default();
        }
        return;
    }

    // Health poll failed (or something that is not ours answered) — the daemon
    // is down or unresponsive. Increment the sustained-failure counter BEFORE
    // branching; the crash-exit arm resets it (that path is owned by
    // restart-storm).
    sup.daemon.consecutive_http_failed += 1;

    // Read the child's state into an OWNED value before branching: the arms
    // below mutate `sup` and `.await`, neither of which can happen while a
    // borrow of `sup.daemon.child` is live.
    enum ChildState {
        Exited(Option<i32>),
        Alive,
        Unknown,
    }
    let child_state = match sup.daemon.child.as_mut().map(|c| c.try_wait()) {
        Some(Ok(Some(status))) => ChildState::Exited(status.code()),
        Some(Ok(None)) => ChildState::Alive,
        Some(Err(_)) | None => ChildState::Unknown,
    };

    match child_state {
        ChildState::Exited(code) => {
            // Our child is gone; forget it and its process group before
            // deciding what its exit MEANT.
            sup.daemon.child = None;
            let _ = take_spawned(spawned, sup.id.slug());
            if lifecycle_verdict(Lifecycle::ChildExit, sup) == Verdict::Ignore {
                // Stopped on purpose while the child was still winding down.
                tray_log::event(tray_log::daemon_exit(
                    sup.id.slug(),
                    tray_log::EXIT_CLASS_STOPPED,
                    code,
                    Cause::OperatorStop,
                    false,
                ));
                let stopped = sup.daemon.labels.stopped;
                set_status(app, sup, stopped);
                clear_uptime(app, sup);
                return;
            }
            // The discriminator (mt#3814): re-probe rather than match a log
            // line. An exit-0 that lost a benign bind race leaves an incumbent
            // of ours serving; an exit-0 self-termination leaves nothing.
            let reprobe_is_ours = entry_is_ours(client, sup).await;
            // Take the ceiling flag: it describes THIS child's death and must
            // not survive into the next one's classification.
            let killed_for_ceiling = std::mem::take(&mut sup.daemon.killed_for_ceiling);
            let class = classify_exit(code, reprobe_is_ours, port_in_use(port), killed_for_ceiling);
            tray_log::event(tray_log::daemon_exit(
                sup.id.slug(),
                class.as_str(),
                code,
                Cause::Unprompted,
                false,
            ));
            handle_child_exit(app, sup, spawned, path, class, poll_now).await;
        }
        ChildState::Alive => {
            // Child alive but not yet serving — still booting or hung. This is
            // the primary "unhealthy-but-not-exiting" path: the daemon is
            // running but not accepting health requests.
            if sup.daemon.consecutive_http_failed > HTTP_FAILURE_POLL_THRESHOLD {
                let cooldown_elapsed = sup
                    .daemon
                    .last_http_alert
                    .map(|t| poll_now.duration_since(t) >= ALERT_COOLDOWN)
                    .unwrap_or(true);
                if cooldown_elapsed {
                    let sustained_secs =
                        sup.daemon.consecutive_http_failed as u64 * POLL_INTERVAL.as_secs();
                    let reason = format!(
                        "{} has been unresponsive for {sustained_secs}s \
                         while its process is still alive — possible hang. \
                         Check logs: {}",
                        sup.daemon.labels.display_name, sup.daemon.labels.stderr_log_hint,
                    );
                    notify_daemon_unhealthy(app, sup.daemon.labels.display_name, &reason);
                    sup.daemon.last_http_alert = Some(poll_now);
                    tray_warn!(
                        "[watchdog] sustained HTTP-failure (child alive) alert: {}",
                        reason
                    );
                }
            }
            let starting = sup.daemon.labels.starting;
            set_status(app, sup, starting);
        }
        ChildState::Unknown => {
            // No child of ours (adopted daemon down, or never spawned).
            // Decision logic lives in `handle_health_down_no_child` (mt#2794) —
            // this call site just wires the live AppHandle/lsof/process seams.
            // The counters and the labels both come off the core's record
            // (mt#3990). `labels` is copied out first because the effect
            // closure below needs its own `&mut sup` borrow.
            if lifecycle_verdict(Lifecycle::NoChildTakeover, sup) == Verdict::Ignore {
                // Stopped on purpose: nothing to take over or respawn.
                let stopped = sup.daemon.labels.stopped;
                set_status(app, sup, stopped);
                return;
            }
            let labels = sup.daemon.labels;
            // Any spawn out of this arm is the supervisor taking the port over
            // from an adopted daemon that went away. There is no `daemon.exit`
            // for that daemon: the tray never held its process.
            sup.cause = Cause::Takeover;
            let mut counters = NoChildCounters::take_from(&mut sup.daemon);
            handle_health_down_no_child(
                &mut counters,
                poll_now,
                Instant::now(),
                port,
                &labels,
                || port_in_use(port),
                |eff| match eff {
                    NoChildEffect::Notify(reason) => {
                        notify_daemon_unhealthy(app, labels.display_name, &reason)
                    }
                    NoChildEffect::Spawn => do_spawn(app, sup, spawned, path),
                    NoChildEffect::SetStatus(label) => set_status(app, sup, label),
                    NoChildEffect::ClearUptime => clear_uptime(app, sup),
                },
            );
            counters.write_back_to(&mut sup.daemon);
            sup.cause = Cause::default();
        }
    }
}

fn run_supervisor(
    app: AppHandle,
    mut rx: mpsc::UnboundedReceiver<SupervisorCmd>,
    ownership: Ownership,
    spawned: SpawnedPgids,
) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async move {
        let path = path_env();
        // The registry (mt#3815). Constructed BEFORE the watchers and the
        // health client, because each entry OWNS its port.
        let mut entries = build_registry(ownership);
        apply_db_opt_in(&mut entries, &registry::state_dir());
        // mt#2297: runtime cockpit-web watcher (source-gated). Held for the
        // supervisor's lifetime; dropping it stops the watch. `None` on a
        // no-source install — the auto-rebuild feature simply doesn't run.
        let _web_watcher = cockpit_source_root(&path)
            .and_then(|root| start_web_watcher(&app, &cockpit_web_src(&root)));
        // mt#2299: runtime backend-source watcher. Sibling of `_web_watcher`;
        // dispatches `Restart` (not `Rebuild`) on a backend module change
        // (`.ts`/`.mts`/`.cts`/`.json`) anywhere under `src/` or `packages/*/src`
        // (mt#4230, mt#5060). `web/**` is excluded so a frontend edit never
        // restarts the daemon. Gated on `cockpit_backend_root` (BACKEND source presence), NOT
        // `cockpit_source_root` (web presence) — reviewer R1 B1: the web gate
        // made the whole feature silently no-op when `web/` was absent.
        //
        // Both watchers are COCKPIT policy and stay wired to the cockpit entry:
        // the MCP daemon has no bundle and no watched tree.
        let _backend_watcher =
            cockpit_backend_root(&path).and_then(|root| start_backend_watcher(&app, &root));
        // pool_max_idle_per_host(0) disables keep-alive reuse: each poll opens a
        // fresh connection. Without this a pooled connection can go stale
        // (daemon idle-close / half-open socket) and every poll fails its 2s
        // timeout, sticking status on "stopped" while the daemon is up (mt#2225).
        let client = supervisor_client(entries.iter().any(|sup| sup.db.blocks_adoption()));

        let perform = async |effect: Effect, sup: &mut Sup| {
            match effect {
                Effect::BringUp => bring_up(&app, sup, &spawned, &path, &client).await,
                Effect::Stop
                | Effect::Restart
                | Effect::OperatorRestart
                | Effect::Shutdown
                | Effect::Drain => {
                    if let (Effect::Restart, Some(change)) = (effect, &sup.source_change) {
                        tray_log::event(change.record(sup.id.slug()));
                    }
                    stop_entry(&app, sup, &spawned, &path, &client, effect).await
                }
                Effect::Poll => {
                    poll_entry(&app, sup, &spawned, &path, &client).await;
                    // Settle any operator-clicked restart against the label
                    // that poll just produced (mt#4233, PR #3398 R1). Hung
                    // HERE rather than inside `poll_entry` because that
                    // function returns early on several paths, and a
                    // pending restart must be resolved on every one of them.
                    resolve_pending_operator_restart(&app, sup);
                }
                Effect::AutoRestart => {
                    let id = sup.id;
                    // mt#3048 (R2 fix, PR #2193 review): do NOT await the
                    // turn-active gate INLINE in this match arm — this
                    // `tokio::select!` loop is single-threaded, so an inline
                    // await here would block EVERY other arm (Start/Stop/
                    // Restart/Shutdown/Rebuild, and the health-poll watchdog
                    // below) for up to TURN_ACTIVE_GRACE (60s) any time a
                    // turn is active — unintentionally gating even an
                    // operator-explicit Restart/Stop click behind our
                    // auto-restart deferral, and blinding the self-health
                    // watchdog for the same window. Instead, spawn the wait
                    // as a background task on this SAME (current-thread)
                    // tokio runtime: it cooperatively yields at each
                    // `.await` inside `wait_for_turn_idle_or_grace_expiry`,
                    // so this loop keeps servicing every other command and
                    // the watchdog poll arm while it waits. Once idle (or
                    // the grace period elapses), the task re-sends
                    // `SupervisorCmd::Restart` through the SAME channel, so
                    // the actual stop/spawn always happens back HERE via
                    // the (unmodified) `Restart` arm above — the entries'
                    // mutation stays confined to this one loop, never
                    // shared across tasks. In the common (no active turn)
                    // case the background task's first check returns
                    // near-instantly and re-sends `Restart` immediately, so
                    // end-to-end latency for the common case is unchanged
                    // (one extra channel round-trip, not a blocking wait).
                    //
                    // `drive_supervisor` starts at most one such wait at a
                    // time and joins later changes to it (mt#5979).
                    if let Some(handle) = app.try_state::<SupervisorHandle>() {
                        let tx_clone = handle.0.clone();
                        let client_clone = client.clone();
                        tokio::spawn(async move {
                            crate::watcher_backend::wait_for_turn_idle_or_grace_expiry(
                                &client_clone,
                            )
                            .await;
                            let _ = tx_clone.send(SupervisorCmd::Restart(id));
                        });
                    } else {
                        // Nothing will come back for this change, so later
                        // ones must not wait for it.
                        sup.source_change = None;
                    }
                }
                Effect::Rebuild => {
                    // Runtime source change. Rebuild WITHOUT touching the
                    // daemon — Express serves dist from disk per request, so
                    // the fresh bundle is live for any NEW client
                    // immediately; a failed rebuild leaves the prior bundle.
                    //
                    // An ALREADY-OPEN cockpit window is the exception: it
                    // keeps running the JS/CSS it loaded at document-load
                    // time, so it needs an explicit refresh or it silently
                    // sits on stale code indefinitely (mt#3320 — this used
                    // to say the bundle was "picked up on the next browser
                    // refresh", which quietly made that the operator's job).
                    //
                    // Cockpit-only: it is the only entry with a bundle.
                    if let (Some(root), Some(bun)) =
                        (cockpit_source_root(&path), resolve_program("bun", &path))
                    {
                        set_build_status(&app, sup, "Rebuilding bundle...".to_string());
                        let result = run_cockpit_build(&bun, &root, &path);
                        report_build_result(&app, sup, &result, true);
                        // Coalescing is upstream, not here: the
                        // watcher's BUILD_DEBOUNCE (500ms) collapses a
                        // burst of saves into ONE Rebuild command, so a
                        // burst yields one rebuild and therefore one
                        // reload. No guard is needed at this layer —
                        // adding a second debounce would only delay the
                        // refresh.
                        if should_reload_after_build(&result) {
                            reload_cockpit_window(&app);
                        }
                    }
                }
            }
        };
        drive_supervisor(
            &mut entries,
            async || SupervisorEvent::Command(rx.recv().await.unwrap_or(SupervisorCmd::Shutdown)),
            |sup, op| defer_behind_idle_gate(&app, sup, op, &client),
            perform,
        )
        .await;
        app.exit(0);
    });
}

enum SupervisorEvent {
    Command(SupervisorCmd),
    Poll,
    Drain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Effect {
    Drain,
    BringUp,
    Poll,
    Stop,
    Restart,
    OperatorRestart,
    AutoRestart,
    Rebuild,
    Shutdown,
}

// Keep registry selection, lifecycle policy and dispatch together. Only the
// event source, background gate and per-entry I/O need the tray environment.
async fn drive_supervisor(
    entries: &mut [Sup],
    mut next: impl AsyncFnMut() -> SupervisorEvent,
    mut defer: impl FnMut(&mut Sup, GatedOp) -> bool,
    mut perform: impl AsyncFnMut(Effect, &mut Sup),
) {
    // Initial adoption-or-spawn, per entry. Sequential rather than
    // concurrent: each one may shell out to `lsof` and run a pre-flight
    // bundle build, and two entries racing those would interleave their
    // output for no gain at N=2.
    for sup in entries.iter_mut() {
        sup.cause = Cause::Boot;
        perform(Effect::BringUp, sup).await;
        sup.cause = Cause::default();
    }

    let mut quit = false;
    let mut polls =
        tokio::time::interval_at(tokio::time::Instant::now() + POLL_INTERVAL, POLL_INTERVAL);
    let mut tick = tokio::time::interval(Duration::from_millis(PORT_RELEASE_POLL_MS));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let draining = entries.iter().any(|sup| sup.drain.is_some());
        if quit && !draining {
            break;
        }
        let event = tokio::select! {
            // Honor an already queued Stop or Quit before completing a restart.
            biased;
            event = next(), if !quit => event,
            _ = tick.tick(), if draining => SupervisorEvent::Drain,
            _ = polls.tick(), if !quit => SupervisorEvent::Poll,
        };
        let cmd = match event {
            SupervisorEvent::Drain => {
                for sup in entries.iter_mut().filter(|sup| sup.drain.is_some()) {
                    perform(Effect::Drain, sup).await;
                }
                continue;
            }
            SupervisorEvent::Poll => {
                // During a drain the exit belongs to the stop, never to the
                // crash watchdog or port takeover path.
                for sup in entries.iter_mut().filter(|sup| sup.drain.is_none()) {
                    perform(Effect::Poll, sup).await;
                }
                // A slow health sweep must not queue another sweep ahead of a drain.
                polls.reset();
                continue;
            }
            SupervisorEvent::Command(SupervisorCmd::Shutdown) => {
                quit = true;
                for sup in entries.iter_mut() {
                    if lifecycle_verdict(Lifecycle::Shutdown, sup) == Verdict::Proceed {
                        sup.idle_gate.cancel();
                        if let Some(drain) = &mut sup.drain {
                            drain.next = Effect::Shutdown;
                        } else {
                            sup.cause = Cause::Shutdown;
                            perform(Effect::Shutdown, sup).await;
                        }
                    }
                }
                continue;
            }
            SupervisorEvent::Command(cmd) => cmd,
        };
        let id = match cmd {
            SupervisorCmd::Start(id)
            | SupervisorCmd::Stop(id)
            | SupervisorCmd::Restart(id)
            | SupervisorCmd::OperatorRestart(id)
            | SupervisorCmd::AutoRestart(id, _)
            | SupervisorCmd::IdleGateCleared(id, _) => id,
            SupervisorCmd::Rebuild => DaemonId::Cockpit,
            SupervisorCmd::Shutdown => unreachable!(),
        };
        let Some(sup) = entry_mut(entries, id) else {
            continue;
        };
        let effect = match cmd {
            SupervisorCmd::Start(_) => {
                sup.held_stopped = false;
                sup.stop_failed = false;
                if sup.idle_gate.cancel() {
                    continue;
                }
                // A managed child may still be binding. Preserve it and its
                // process group regardless of port or health observations.
                // During drain Start still queues exactly one replacement.
                if sup.db.blocks_adoption() && sup.daemon.child.is_some() && sup.drain.is_none() {
                    continue;
                }
                Effect::BringUp
            }
            SupervisorCmd::IdleGateCleared(_, generation) => {
                let Some(op) = sup.idle_gate.release(generation) else {
                    continue;
                };
                if sup.cutover_blocked || sup.drain.is_some() {
                    continue;
                }
                op.effect()
            }
            SupervisorCmd::Stop(_)
            | SupervisorCmd::Restart(_)
            | SupervisorCmd::OperatorRestart(_) => {
                let (action, op) = match cmd {
                    SupervisorCmd::Stop(_) => (Lifecycle::Stop, GatedOp::Stop),
                    SupervisorCmd::Restart(_) => (Lifecycle::Restart, GatedOp::Restart),
                    _ => (Lifecycle::OperatorRestart, GatedOp::OperatorRestart),
                };
                let verdict = lifecycle_verdict(action, sup);
                if op == GatedOp::Restart {
                    let change = sup.source_change.as_ref();
                    if let Some(change) = change.filter(|c| c.is_loaded_by(&sup.daemon)) {
                        tray_info!(
                            "{} not restarted: it was started after this change ({})",
                            sup.daemon.labels.display_name,
                            change.summary()
                        );
                        sup.source_change = None;
                        continue;
                    }
                }
                if verdict == Verdict::Ignore {
                    if op == GatedOp::Restart {
                        sup.source_change = None;
                    }
                    continue;
                }
                match op {
                    GatedOp::Stop => {
                        sup.pending_operator_restart = None;
                        sup.held_stopped = true;
                    }
                    GatedOp::OperatorRestart => {
                        sup.held_stopped = false;
                        sup.stop_failed = false;
                    }
                    GatedOp::Restart => {}
                }
                if verdict == Verdict::RetryCutover {
                    sup.cause = Cause::OperatorRestart;
                    perform(Effect::BringUp, sup).await;
                    sup.cause = Cause::default();
                    continue;
                }
                if sup.drain.is_none() && defer(sup, op) {
                    continue;
                }
                op.effect()
            }
            SupervisorCmd::AutoRestart(_, change) => {
                if sup.drain.is_some() {
                    continue;
                }
                // The restart that is waiting will load this change as well.
                if let Some(waiting) = &mut sup.source_change {
                    waiting.merge(change);
                    continue;
                }
                sup.source_change = Some(change);
                Effect::AutoRestart
            }
            SupervisorCmd::Rebuild => Effect::Rebuild,
            SupervisorCmd::Shutdown => unreachable!(),
        };
        if let Some(drain) = &mut sup.drain {
            // TERM has closed admission. Start now means one replacement,
            // not adoption of the exiting listener. Last operator intent wins.
            if !matches!(effect, Effect::AutoRestart | Effect::Rebuild) {
                drain.next = effect;
            }
        } else {
            sup.cause = effect.cause();
            perform(effect, sup).await;
            sup.cause = Cause::default();
        }
        if effect == Effect::Restart {
            sup.source_change = None;
        }
    }
}

impl GatedOp {
    fn effect(self) -> Effect {
        match self {
            Self::Stop => Effect::Stop,
            Self::Restart => Effect::Restart,
            Self::OperatorRestart => Effect::OperatorRestart,
        }
    }
}

impl Effect {
    fn cause(self) -> Cause {
        match self {
            Self::BringUp => Cause::OperatorStart,
            Self::Stop => Cause::OperatorStop,
            Self::Restart => Cause::SourceChange,
            Self::OperatorRestart => Cause::OperatorRestart,
            Self::Shutdown => Cause::Shutdown,
            _ => Cause::default(),
        }
    }
}

// ---------------------------------------------------------------------------
// Self-health watchdog types + helpers (mt#2578).
// ---------------------------------------------------------------------------

/// DB health state as reported by the /api/health `db` field (gh#1761 / PR #1770).
/// `Unknown` covers parse failures and pre-gh#1761 daemons that don't emit the field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DbStatus {
    Ok,
    Degraded,
    Unreachable,
    /// Field absent or unparseable — treated as degraded for alert purposes.
    Unknown,
}

/// Read the cockpit's `db` field out of a health body.
///
/// Pure, and the ONE place the mapping lives — the generic probe in
/// `daemon_core` does not know this field exists, because only the cockpit's
/// `/api/health` publishes it. It is pinned against
/// `src/cockpit/routes/health.ts` (the emitter) via the shared golden fixture
/// `contract/cockpit-health-shape.json` (mt#2629) — see the `health_contract`
/// test module at the bottom of this file and `contract/README.md`. Renaming
/// `db` in health.ts without updating both sides of the contract fails a test
/// here.
///
/// The `HealthDetail` struct and `poll_health_detail` that used to wrap this
/// were removed in mt#3815: the transport, the `service` identity assertion and
/// `processStartedAtMs` are now `daemon_core::probe_health`'s, shared by every
/// entry, and `poll_entry` reads this one cockpit field off the probe's body.
fn db_status_from_body(body: Option<&serde_json::Value>) -> DbStatus {
    match body.and_then(|v| v.get("db")).and_then(|v| v.as_str()) {
        Some("ok") => DbStatus::Ok,
        Some("degraded") => DbStatus::Degraded,
        Some("unreachable") => DbStatus::Unreachable,
        _ => DbStatus::Unknown,
    }
}

/// Fire a best-effort OS-toast when the daemon is self-reporting unhealthy (mt#2578).
/// Mirrors `watcher_web::notify_build_failure`; ignored if notification permission
/// is unavailable.
/// Toast that a supervised daemon is unhealthy.
///
/// Takes the entry's display name rather than hardcoding one (PR #3299 R1).
/// Every caller is per-entry — the restart-storm, sustained-HTTP-failure,
/// memory-ceiling and not-ready watchdogs all run once per registered daemon —
/// so a fixed "Cockpit" title was already the wrong shape and became visibly
/// wrong when mt#4472 let the MCP entry raise these: the operator would get a
/// toast blaming the cockpit for an MCP wedge, which is worse than no toast,
/// because it points triage at the wrong process.
fn notify_daemon_unhealthy(app: &AppHandle, display_name: &str, reason: &str) {
    let _ = app
        .notification()
        .builder()
        .title(unhealthy_title(display_name))
        .body(reason)
        .show();
}

/// How many polls an operator-clicked restart waits for its outcome before it is
/// reported failed (mt#4233, PR #3398 R1).
///
/// Deliberately not a new number: `HTTP_FAILURE_POLL_THRESHOLD` is already this
/// supervisor's bound for "the daemon is not answering", so a restart that has
/// produced no healthy poll within it has not produced a working daemon by the
/// definition the file already uses. It bounds only the FAILURE case — success
/// fires on the first healthy poll, normally one or two ticks.
const OPERATOR_RESTART_CONFIRM_POLLS: u32 = HTTP_FAILURE_POLL_THRESHOLD;

/// What a pending operator-restart should do on this poll (mt#4233, PR #3398 R1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RestartOutcome {
    /// The daemon is serving — report success.
    Confirmed,
    /// The supervisor's own label says it is not up, or the wait ran out.
    Failed,
    /// Still booting; keep waiting, with this many polls left.
    Pending(u32),
}

/// Decide a pending restart's fate from the label the poll loop just set.
///
/// Pure, and split from the notification for exactly that reason — the
/// alternative is a decision observable only by watching for a macOS toast.
/// It reads the supervisor's OWN verdict rather than re-deriving one: `running`
/// is set only after a health probe answered *from the right service*
/// (mt#3148/mt#3142), which is the confirming signal a spawned-process check
/// does not have.
fn classify_restart_outcome(
    status: Option<&str>,
    labels: &DaemonLabels,
    polls_left: u32,
) -> RestartOutcome {
    if status == Some(labels.running) {
        return RestartOutcome::Confirmed;
    }
    if status != Some(labels.starting) {
        // Any other label is the supervisor saying the daemon is not up:
        // `stopped`, a `start failed: <tail>` from a crash-loop, a port
        // conflict. No reason to hold the operator until the deadline.
        return RestartOutcome::Failed;
    }
    match polls_left.checked_sub(1) {
        Some(0) | None => RestartOutcome::Failed,
        Some(left) => RestartOutcome::Pending(left),
    }
}

/// Resolve a pending operator restart against this tick's status label.
fn resolve_pending_operator_restart(app: &AppHandle, sup: &mut Sup) {
    let Some(polls_left) = sup.pending_operator_restart else {
        return;
    };
    match classify_restart_outcome(
        sup.daemon.last_status.as_deref(),
        &sup.daemon.labels,
        polls_left,
    ) {
        RestartOutcome::Pending(left) => sup.pending_operator_restart = Some(left),
        RestartOutcome::Confirmed => {
            sup.pending_operator_restart = None;
            notify_operator_restart(app, sup, true);
        }
        RestartOutcome::Failed => {
            sup.pending_operator_restart = None;
            notify_operator_restart(app, sup, false);
        }
    }
}

/// Confirm an operator-triggered restart — success OR failure (mt#4233).
///
/// Reports the OUTCOME, and "outcome" means SERVING, not SPAWNED. The first cut
/// fired this the instant `do_spawn` held a process, which reviewer R1 caught: a
/// daemon that crash-loops on bind — the case README.md's "Restart-failure
/// surface" bullet is about — is spawned and dead milliseconds later, and would
/// have produced a cheerful "Restarted". Success now waits for a healthy poll
/// via `resolve_pending_operator_restart`; only the two outcomes already settled
/// before any poll notify immediately — a restart refused over a foreign
/// listener, and a spawn that never started (no bun, no repo root, a refused
/// pre-flight rebuild).
///
/// Only `OperatorRestart` reaches here, and that matters in both directions: the
/// source-change watcher re-sends plain `Restart` and must stay silent (it fires
/// on every save now that mt#4230 widened the watcher root), while the not-ready
/// watchdog calls `stop_entry` directly and already raises its own
/// `"Restarting: {reason}"` alert — so neither double-notifies.
fn notify_operator_restart(app: &AppHandle, sup: &Sup, ok: bool) {
    let name = sup.daemon.labels.display_name;
    let builder = app.notification().builder();
    let builder = if ok {
        builder
            .title(format!("Restarted {name}"))
            .body(format!("Serving :{}.", sup.daemon.port))
    } else {
        builder.title(format!("Could not restart {name}")).body(
            sup.daemon
                .last_status
                .clone()
                .unwrap_or_else(|| "See the tray status line for why.".to_string()),
        )
    };
    // The toast is on the operator's screen for a few seconds and then gone;
    // this line is what lets the outcome be confirmed afterwards.
    if ok {
        tray_info!(
            "operator restart of {name}: confirmed serving :{}",
            sup.daemon.port
        );
    } else {
        tray_warn!(
            "operator restart of {name}: failed ({})",
            sup.daemon.last_status.as_deref().unwrap_or("no status")
        );
    }
    if let Err(e) = builder.show() {
        tray_error!("could not show the operator-restart notification for {name}: {e}");
    }
}

/// The unhealthy toast's title.
///
/// Extracted (mt#4233) so the doubling it used to carry is testable. The literal
/// was `"{display_name} daemon unhealthy"`, which was correct only while
/// `display_name` was the bare product name. mt#4472 gave the MCP entry — whose
/// name was ALREADY "MCP daemon" — the ability to raise these, and every toast
/// it raised from then until this change was titled "MCP daemon daemon
/// unhealthy". `display_name` now carries the class word for both entries, so
/// the suffix is gone rather than conditional.
fn unhealthy_title(display_name: &str) -> String {
    format!("{display_name} unhealthy")
}

// ---------------------------------------------------------------------------
// Adopted-daemon backend-staleness decision (mt#2299).
// ---------------------------------------------------------------------------

/// What to do with an adopted (health-confirmed) daemon, given backend staleness.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AdoptDecision {
    /// Adopted daemon is current (or staleness is undeterminable) — monitor it.
    Fresh {
        started: Option<SystemTime>,
        source_mtime: Option<SystemTime>,
    },
    /// Backend source is newer than the adopted daemon's start — restart it so
    /// new widget registrations / routes load (the 2026-06-04 originating case).
    Stale,
}

/// When the daemon currently serving this entry's port started.
///
/// For the MCP entry the DISCOVERY RECORD is preferred over an `lsof` probe
/// (mt#3814 wrote it "for the supervisor and the CLI"): it names the pid
/// directly, where `lsof` gives a pid the supervisor still has to attribute.
/// A record that is missing, for a different port, or whose pid is gone falls
/// through to the probe rather than deciding "no daemon" — mt#3814's own
/// docstring is explicit that a missing record is inconclusive, and the health
/// probe remains the authority on whether anything is actually serving.
fn adopted_start_time(sup: &Sup, path: &str) -> Option<SystemTime> {
    if sup.id == DaemonId::Mcp {
        if let Some(record) = registry::read_discovery_record() {
            if record.port == sup.daemon.port {
                if let Some(started) = daemon_start_time(record.pid) {
                    return Some(started);
                }
            }
        }
    }
    pid_on_port(sup.daemon.port, path).and_then(daemon_start_time)
}

/// Decide whether an adopted daemon is backend-stale. Compares the daemon's
/// start time (`ps` etime) against the newest backend-source mtime. A source
/// install with both signals available and `source > start` is Stale; anything
/// undeterminable (no source tree, pid gone, ps failure) is treated as Fresh
/// (never restart on a guess).
///
/// Staleness is COCKPIT policy (mt#3815): it compares against the cockpit's
/// watched backend source tree, which no other entry has. An entry without one
/// is always Fresh — not because staleness was checked and passed, but because
/// the question does not apply.
fn adopt_decision(sup: &Sup, path: &str) -> AdoptDecision {
    let started = adopted_start_time(sup, path);
    if !matches!(sup.policy, DaemonPolicy::Cockpit(_)) {
        return AdoptDecision::Fresh {
            started,
            source_mtime: None,
        };
    }
    let source_mtime = cockpit_backend_root(path)
        .and_then(|r| newest_backend_mtime_across(&cockpit_backend_roots(&r)));
    if let (Some(st), Some(sm)) = (started, source_mtime) {
        if sm > st {
            return AdoptDecision::Stale;
        }
    }
    AdoptDecision::Fresh {
        started,
        source_mtime,
    }
}

// ---------------------------------------------------------------------------
// Daemon-uptime display (mt#2299).
// ---------------------------------------------------------------------------

/// Render one daemon's uptime menu line: how long it has run + the source mtime
/// it was started against. `started == None` → "<name> uptime: —". Pure.
///
/// Two mt#3815 changes, both forced by there being more than one line now.
/// The line is PREFIXED with the daemon's name, because two rows both reading
/// "Daemon uptime:" name nothing. And the `(src @ …)` clause is emitted only
/// when a source mtime is actually known: an entry with no watched source tree
/// has nothing to report there, and the previous `(src @ unknown)` fallback
/// would have made that absence look like a failed lookup.
fn uptime_label(
    name: &str,
    started: Option<SystemTime>,
    source_mtime: Option<SystemTime>,
    now: SystemTime,
) -> String {
    match started {
        Some(st) => {
            let dur = now.duration_since(st).unwrap_or_default();
            match source_mtime {
                Some(sm) => format!(
                    "{name} uptime: {} (src @ {})",
                    format_duration(dur),
                    format_hms_utc(sm)
                ),
                None => format!("{name} uptime: {}", format_duration(dur)),
            }
        }
        None => format!("{name} uptime: —"),
    }
}

/// Update this daemon's uptime dropdown line on the main thread (mt#2299).
fn update_uptime_status(app: &AppHandle, id: DaemonId, label: &str) -> tauri::Result<()> {
    let app_handle = app.clone();
    let label = label.to_string();
    app.run_on_main_thread(move || {
        if let Some(items) = app_handle.try_state::<DaemonMenuItems>() {
            if let Some(item) = items.uptime_for(id) {
                let _ = item.set_text(&label);
            }
        }
    })
}

/// Set the uptime label, skipping the UI round-trip when unchanged.
fn set_uptime_status(app: &AppHandle, sup: &mut Sup, label: String) {
    if sup.daemon.last_uptime_label.as_deref() == Some(label.as_str()) {
        return;
    }
    sup.daemon.last_uptime_label = Some(label.clone());
    let _ = update_uptime_status(app, sup.id, &label);
}

/// A requested environment override says nothing about an adopted incumbent.
/// Only report what a matching health response actually confirms.
fn package_status(body: Option<&serde_json::Value>) -> &'static str {
    let mut found = false;
    let mut unknown = false;
    for slot in body
        .and_then(|b| b["loops"].as_array())
        .into_iter()
        .flatten()
    {
        if slot["name"] != "package-lifecycle" {
            continue;
        }
        unknown |= found;
        found = true;
        for key in ["enabled", "scheduled", "isRunning"] {
            match slot[key].as_bool() {
                Some(true) => return "ACTIVE - block transfer",
                Some(false) => (),
                None => unknown = true,
            }
        }
    }
    if found && !unknown {
        "disabled"
    } else {
        "unknown - block transfer"
    }
}

/// Recompute + push the uptime line from the current daemon-start/source state.
fn refresh_uptime(app: &AppHandle, sup: &mut Sup, body: Option<&serde_json::Value>) {
    let mut label = uptime_label(
        sup.daemon.labels.display_name,
        sup.daemon.daemon_started_at,
        sup.source_mtime(),
        SystemTime::now(),
    );
    if matches!(sup.policy, DaemonPolicy::Ops(Owner::External)) {
        label.push_str(&format!(" | package: {}", package_status(body)));
    }
    set_uptime_status(app, sup, label);
}

/// Clear the uptime line + recorded start state (daemon no longer running).
fn clear_uptime(app: &AppHandle, sup: &mut Sup) {
    sup.daemon.daemon_started_at = None;
    sup.set_source_mtime(None);
    let label = uptime_label(
        sup.daemon.labels.display_name,
        None,
        None,
        SystemTime::now(),
    );
    set_uptime_status(app, sup, label);
}

/// Status line for a foreign listener on the supervised port, naming the holder
/// pid (mt#2299,
/// narrow scope — message only, no kill). Pure.
/// Set the Conflict status AND say who is holding the port.
///
/// The label alone is not a diagnostic: through the whole mt#3785 outage the
/// tray's only signal was a menu item nobody was looking at, and stderr carried
/// nothing at all — `do_spawn`'s four failure paths all log, but the Conflict
/// arm returns before reaching any of them.
///
/// Logs on the TRANSITION only. `set_status` already returns early when the
/// label is unchanged, so the health-poll arms that route through here every
/// 5 s stay quiet once a conflict is steady-state; a change of holder changes
/// the label and is reported.
fn report_conflict(app: &AppHandle, sup: &mut Sup, path: &str) {
    let port = sup.daemon.port;
    let holder = port_holder(port, path);
    let pid = holder.as_ref().map(|(pid, _)| *pid);
    let label = conflict_label_for(sup.daemon.labels.display_name, sup.id.slug(), port, pid);
    if sup.daemon.last_status.as_deref() != Some(label.as_str()) {
        // The ADDRESS is reported, not assumed (PR #2684 R2): the probe is
        // scoped to loopback but that covers both families, and "which address"
        // is exactly what the original incident turned on.
        tray_warn!(
            "not spawning {}: port {port} is held by {}",
            sup.daemon.labels.display_name,
            match &holder {
                Some((pid, addr)) => format!("pid {pid} on {addr}"),
                None => "a process lsof could not name".to_string(),
            }
        );
    }
    set_status(app, sup, &label);
}

/// Both arms name the SUPERVISED port (mt#3988) rather than a literal 3737:
/// on a configured tray the whole point of the label is telling the operator
/// which port is contended, and a label naming a port the tray is not watching
/// is worse than no label. Since mt#3815 they also name WHICH daemon's port,
/// because there is more than one.
fn conflict_label_for(display_name: &str, slug: &str, port: u16, pid: Option<u32>) -> String {
    match pid {
        Some(p) => format!("{display_name}: :{port} held by pid {p} (not started by tray)"),
        None => format!("{display_name}: :{port} in use (not {slug})"),
    }
}

/// Last non-empty line of THIS entry's stderr log, capped — used to summarize a
/// restart/start failure in its status line (mt#2299, criterion 5).
///
/// The bounded-tail mechanism moved to `daemon_core::log_tail_last_line`
/// (mt#3990); what stays here is which log file to read, which is per-entry
/// since mt#3815. It comes from `spawn_plan`, the same function the spawn
/// redirects stderr through, so the status line and the log cannot drift apart.
fn daemon_error_tail(sup: &Sup) -> Option<String> {
    let (_, _, stderr_log, _) = spawn_plan(sup);
    log_tail_last_line(stderr_log)
}

// ---------------------------------------------------------------------------
// Wiring helpers, called from `main()`'s composition.
// ---------------------------------------------------------------------------

pub(crate) fn send_cmd(app: &AppHandle, cmd: SupervisorCmd) {
    let quitting = cmd == SupervisorCmd::Shutdown;
    let sent = app
        .try_state::<SupervisorHandle>()
        .is_some_and(|h| h.0.send(cmd).is_ok());
    if !sent && quitting {
        // No supervisor remains to acknowledge Quit. RunEvent::Exit owns
        // emergency teardown of any groups still registered.
        app.exit(0);
    }
}

/// Wire up the command channel and spawn the supervisor thread on its own OS
/// thread. Must be called from `main()`'s setup closure so `SupervisorHandle`
/// is registered as managed state before any menu click can attempt to send a
/// command.
pub(crate) fn spawn(app: AppHandle, spawned: SpawnedPgids, ownership: Ownership) {
    let (tx, rx) = mpsc::unbounded_channel::<SupervisorCmd>();
    app.manage(SupervisorHandle(tx));
    let sup_app = app.clone();
    std::thread::spawn(move || run_supervisor(sup_app, rx, ownership, spawned));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::port::DEFAULT_COCKPIT_PORT;
    use std::time::UNIX_EPOCH;

    /// A configured non-default port, used by the mt#3988 cases below. Chosen to
    /// match the port in the 2026-06-04 incident this task fixes.
    const CONFIGURED_PORT: u16 = 4317;

    // -----------------------------------------------------------------------
    // Not-ready watchdog (mt#4472).
    //
    // Both units under test are pure, which is the point of splitting the
    // DECISION out of `handle_healthy_poll`: the threshold, both cooldowns and
    // every per-entry body reading are asserted here with no daemon, no tray,
    // no clock and no HTTP.
    // -----------------------------------------------------------------------

    fn cockpit_policy() -> DaemonPolicy {
        DaemonPolicy::Cockpit(CockpitPolicy {
            last_build_label: None,
            daemon_source_mtime: None,
        })
    }

    /// AT4 — a single transient not-ready poll must not trigger anything.
    ///
    /// Not a hypothetical: on 2026-08-24T23:58Z the cockpit daemon was observed
    /// at `db: "degraded"` with `consecutiveDegraded: 1` and was back to `ok`
    /// within 30s, no recycle, no intervention. A watchdog that acted on one
    /// poll would have restarted a daemon that was already recovering.
    #[test]
    fn a_single_not_ready_poll_does_nothing() {
        let outcome = assess_not_ready(1, true, true);
        assert!(!outcome.alert);
        assert!(!outcome.restart);
    }

    /// The threshold is a STRICT crossing: at the threshold nothing fires, one
    /// poll past it both fire. Pinning the boundary keeps a later refactor from
    /// turning `>` into `>=` unnoticed and halving the detection window.
    #[test]
    fn the_threshold_is_crossed_not_reached() {
        let at = assess_not_ready(NOT_READY_POLL_THRESHOLD, true, true);
        assert!(!at.alert, "at the threshold nothing fires");
        assert!(!at.restart);

        let past = assess_not_ready(NOT_READY_POLL_THRESHOLD + 1, true, true);
        assert!(past.alert, "one poll past the threshold, both fire");
        assert!(past.restart);
    }

    /// AT3 — the rate limit. Past the threshold with the RESTART cooldown still
    /// running, the principal is still alerted but the daemon is not restarted
    /// again. This is what bounds a daemon whose not-ready cause a restart
    /// cannot fix (the spec's `## Does NOT cover`).
    #[test]
    fn the_restart_cooldown_suppresses_the_restart_but_not_the_alert() {
        let outcome = assess_not_ready(NOT_READY_POLL_THRESHOLD + 1, true, false);
        assert!(outcome.alert);
        assert!(!outcome.restart, "restart is rate-limited independently");
    }

    /// The two cooldowns are independent in both directions — an alert already
    /// sent this episode must not suppress a due restart.
    #[test]
    fn the_alert_cooldown_does_not_gate_the_restart() {
        let outcome = assess_not_ready(NOT_READY_POLL_THRESHOLD + 1, false, true);
        assert!(!outcome.alert);
        assert!(outcome.restart);
    }

    /// AT2 / SC5 — the negative control. The MCP daemon's offline/dev boot is
    /// `ready: false` BY DESIGN, and the CI bundle-boot-smoke gate depends on
    /// that 200. It must never be counted as a fault, or the tray would restart
    /// a correctly-behaving daemon forever.
    #[test]
    fn an_unconfigured_mcp_daemon_is_never_counted_not_ready() {
        let body = serde_json::json!({
            "service": "minsky-mcp",
            "ready": false,
            "persistence": { "mode": "unconfigured" },
        });
        assert_eq!(
            readiness_from_body(&DaemonPolicy::Mcp, Some(&body)),
            Readiness::Abstain,
        );
    }

    /// A daemon built before mt#4471 publishes no `ready` field at all. Absent
    /// is not false: reading it as not-ready would restart-loop every older
    /// build, which is the failure mode that makes an over-eager watchdog worse
    /// than none.
    #[test]
    fn a_health_body_without_ready_abstains_rather_than_faulting() {
        let body = serde_json::json!({ "service": "minsky-mcp", "status": "ok" });
        assert_eq!(
            readiness_from_body(&DaemonPolicy::Mcp, Some(&body)),
            Readiness::Abstain,
        );
        assert_eq!(
            readiness_from_body(&DaemonPolicy::Mcp, None),
            Readiness::Abstain
        );
    }

    /// The MCP entry participates at all — the half of mt#4472 that the
    /// pre-existing cockpit-only watchdog could not do, and the entry where the
    /// 2026-08-23 incident actually happened.
    #[test]
    fn the_mcp_entry_reports_readiness_from_its_ready_field() {
        let serving = serde_json::json!({
            "service": "minsky-mcp",
            "ready": true,
            "persistence": { "mode": "connected" },
        });
        assert_eq!(
            readiness_from_body(&DaemonPolicy::Mcp, Some(&serving)),
            Readiness::Serving,
        );

        let wedged = serde_json::json!({
            "service": "minsky-mcp",
            "ready": false,
            "db": "degraded",
            "persistence": { "mode": "connected" },
        });
        assert!(matches!(
            readiness_from_body(&DaemonPolicy::Mcp, Some(&wedged)),
            Readiness::NotServing(_),
        ));
    }

    /// The cockpit entry keeps reading `db`, which is the signal it actually
    /// publishes — it has no `ready` field (verified live 2026-08-24).
    #[test]
    fn the_cockpit_entry_reports_readiness_from_its_db_field() {
        let serving = serde_json::json!({ "service": "minsky-cockpit", "db": "ok" });
        assert_eq!(
            readiness_from_body(&cockpit_policy(), Some(&serving)),
            Readiness::Serving,
        );

        let degraded = serde_json::json!({ "service": "minsky-cockpit", "db": "degraded" });
        assert!(matches!(
            readiness_from_body(&cockpit_policy(), Some(&degraded)),
            Readiness::NotServing(_),
        ));

        // No `db` key at all — abstain, not fault.
        let silent = serde_json::json!({ "service": "minsky-cockpit" });
        assert_eq!(
            readiness_from_body(&cockpit_policy(), Some(&silent)),
            Readiness::Abstain,
        );
    }

    /// mt#3990: the cockpit's argv is now DATA handed to the daemon-agnostic
    /// spawn rather than a literal inside it, so the thing the extraction could
    /// silently have changed — what the daemon is actually started with — is
    /// asserted here rather than left to a live launch.
    #[test]
    fn cockpit_spawn_args_are_the_source_entry_with_an_explicit_port() {
        assert_eq!(
            cockpit_spawn_args(DEFAULT_COCKPIT_PORT),
            vec![
                "run",
                "src/cli.ts",
                "cockpit",
                "start",
                "--no-dev-chromium",
                "--port",
                "3737",
            ]
        );
        // The port is the CONFIGURED one, not a constant baked in beside it
        // (mt#3988) — the same invariant the lsof-args cases pin for the probe.
        let args = cockpit_spawn_args(CONFIGURED_PORT);
        assert_eq!(args.last().expect("a port argument"), "4317");
    }

    #[test]
    fn repo_root_from_bin_path_strips_scripts_and_entry() {
        let real = Path::new("/Users/x/Projects/minsky/scripts/cli-entry.ts");
        assert_eq!(
            repo_root_from_bin_path(real),
            Some(PathBuf::from("/Users/x/Projects/minsky"))
        );
        // Too shallow to have a <repo>/scripts/<file> shape.
        assert_eq!(repo_root_from_bin_path(Path::new("/minsky")), None);
    }

    #[test]
    fn repo_root_from_bin_path_rejects_unexpected_shape() {
        // A system-installed binary must NOT resolve a repo root.
        assert_eq!(
            repo_root_from_bin_path(Path::new("/usr/local/bin/minsky")),
            None
        );
        // Right filename, wrong parent dir.
        assert_eq!(
            repo_root_from_bin_path(Path::new("/Users/x/elsewhere/cli-entry.ts")),
            None
        );
    }

    #[test]
    fn has_cli_source_detects_src_cli_ts() {
        let dir = std::env::temp_dir().join(format!("mt2282-hcs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).expect("mkdir");
        assert!(!has_cli_source(&dir));
        std::fs::write(dir.join("src/cli.ts"), b"// test").expect("write");
        assert!(has_cli_source(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- mt#4233: lifecycle-entry naming + the class-word suffix ---

    /// The rename's whole point: `display_name` now CARRIES the class word, so
    /// alert prose must not append it. The title format was
    /// `"{display_name} daemon unhealthy"`, which was fine while the name was
    /// bare — but mt#4472 let the MCP entry raise these, and that entry was
    /// already called "MCP daemon", so every toast it raised in production from
    /// then until mt#4233 was titled "MCP daemon daemon unhealthy".
    #[test]
    fn the_unhealthy_title_says_daemon_exactly_once_for_every_entry() {
        for labels in [COCKPIT_LABELS, registry::MCP_LABELS] {
            let title = unhealthy_title(labels.display_name);
            assert_eq!(
                title.to_lowercase().matches("daemon").count(),
                1,
                "the class word must appear once, carried by the name itself: {title}"
            );
            assert!(
                title.starts_with(labels.display_name),
                "the toast must name the daemon it is about: {title}"
            );
        }
    }

    /// Every cockpit status line derives from the one name literal — including
    /// `LABEL_BUILDING`, which sits outside `DaemonLabels` because nothing else
    /// has a web bundle, and is therefore the single place the literal is still
    /// written twice. This test is what makes that duplication safe: a rename
    /// touching only one of the two fails here.
    #[test]
    fn every_cockpit_status_line_carries_the_daemon_name() {
        let prefix = format!("{}: ", COCKPIT_LABELS.display_name);
        for line in [
            COCKPIT_LABELS.running,
            COCKPIT_LABELS.stopped,
            COCKPIT_LABELS.starting,
            LABEL_BUILDING,
        ] {
            assert!(
                line.starts_with(&prefix),
                "a status line must read `<name>: <state>`, got: {line}"
            );
        }
    }

    /// The status lines two surfaces outside this crate assert VERBATIM, pinned
    /// so a rename cannot silently desync them: `scripts/smoke-status.sh` locates
    /// the tray's status row by the `"Cockpit daemon: "` title prefix and then
    /// compares the running/stopped lines exactly, and `README.md`'s status table
    /// lists all four. Neither is reachable from `cargo test`, so this is the
    /// only thing standing between a rename and a smoke check that SKIPs
    /// forever with "status menu item not found".
    #[test]
    fn the_cockpit_status_lines_are_pinned() {
        assert_eq!(COCKPIT_LABELS.display_name, "Cockpit daemon");
        assert_eq!(COCKPIT_LABELS.running, "Cockpit daemon: running");
        assert_eq!(COCKPIT_LABELS.stopped, "Cockpit daemon: stopped");
        assert_eq!(COCKPIT_LABELS.starting, "Cockpit daemon: starting...");
        assert_eq!(LABEL_BUILDING, "Cockpit daemon: rebuilding bundle...");
    }

    // --- mt#4233 / PR #3398 R1: operator-restart outcome, not action ---

    /// The reviewer's blocking finding, as a test. A spawned process is not a
    /// serving daemon: the first cut toasted "Restarted" as soon as `do_spawn`
    /// held a child, so a daemon that crash-loops on bind — spawned, then dead
    /// milliseconds later — reported success. Success must require the
    /// supervisor's own `running` label, which is set only after a health probe
    /// answered from the right service.
    #[test]
    fn a_restart_is_confirmed_only_by_a_healthy_poll() {
        let l = COCKPIT_LABELS;
        assert_eq!(
            classify_restart_outcome(Some(l.running), &l, 12),
            RestartOutcome::Confirmed
        );
        // Still booting — keep waiting rather than guessing either way.
        assert_eq!(
            classify_restart_outcome(Some(l.starting), &l, 12),
            RestartOutcome::Pending(11)
        );
    }

    /// The crash-loop case the finding named. `start failed: <tail>` is the
    /// label a daemon that exited within the respawn-throttle window gets, and
    /// it must report failure immediately — not wait out the confirm window,
    /// since the supervisor has already reached a verdict.
    #[test]
    fn a_crash_loop_reports_failure_without_waiting_out_the_window() {
        let l = COCKPIT_LABELS;
        for label in [
            "Cockpit daemon: start failed: TypeError (see logs)",
            "Cockpit daemon: bun not found",
            "Cockpit daemon: :3737 held by pid 4242 (not started by tray)",
            l.stopped,
        ] {
            assert_eq!(
                classify_restart_outcome(Some(label), &l, 12),
                RestartOutcome::Failed,
                "a non-running label is the supervisor's own verdict: {label}"
            );
        }
    }

    /// A daemon stuck on "starting..." forever must not leave the operator with
    /// no answer at all. The window is a backstop, not the normal path.
    #[test]
    fn a_daemon_that_never_becomes_healthy_reports_failure_at_the_deadline() {
        let l = COCKPIT_LABELS;
        assert_eq!(
            classify_restart_outcome(Some(l.starting), &l, 1),
            RestartOutcome::Failed
        );
        assert_eq!(
            classify_restart_outcome(Some(l.starting), &l, 0),
            RestartOutcome::Failed
        );
    }

    /// Per-entry, so a healthy COCKPIT cannot confirm a restart of the MCP
    /// daemon. Both label sets flow through the same function, and matching the
    /// wrong one is how a two-entry registry silently reports on the wrong
    /// process — which is this task's whole subject.
    #[test]
    fn one_daemons_running_label_does_not_confirm_the_others_restart() {
        let mcp = registry::MCP_LABELS;
        assert_eq!(
            classify_restart_outcome(Some(COCKPIT_LABELS.running), &mcp, 12),
            RestartOutcome::Failed,
            "the cockpit's label must not confirm an MCP restart"
        );
        assert_eq!(
            classify_restart_outcome(Some(mcp.running), &mcp, 12),
            RestartOutcome::Confirmed
        );
    }

    // --- mt#2299: adopt-decision + uptime + conflict + error-tail helpers ---

    #[test]
    fn uptime_label_renders_duration_and_source() {
        let now = UNIX_EPOCH + Duration::from_secs(1_000);
        let started = UNIX_EPOCH + Duration::from_secs(940); // 60s ago
        let src = UNIX_EPOCH + Duration::from_secs(3661);
        let l = uptime_label("Cockpit", Some(started), Some(src), now);
        assert!(l.starts_with("Cockpit uptime: 1m 0s"), "got: {l}");
        assert!(l.contains("src @ 01:01:01 UTC"), "got: {l}");
        assert_eq!(
            uptime_label("Cockpit", None, None, now),
            "Cockpit uptime: —"
        );
    }

    /// mt#3815: each daemon's line names itself, and an entry with no watched
    /// source tree renders no `(src @ …)` clause rather than `(src @ unknown)`
    /// — there is nothing to report there, and reporting "unknown" would make
    /// the absence look like a lookup that failed.
    #[test]
    fn uptime_label_is_per_daemon_and_omits_an_absent_source() {
        let now = UNIX_EPOCH + Duration::from_secs(1_000);
        let started = UNIX_EPOCH + Duration::from_secs(940);
        assert_eq!(
            uptime_label("MCP daemon", Some(started), None, now),
            "MCP daemon uptime: 1m 0s"
        );
        assert_eq!(
            uptime_label("MCP daemon", None, None, now),
            "MCP daemon uptime: —"
        );
    }

    #[test]
    fn conflict_label_names_holder_pid() {
        assert_eq!(
            conflict_label_for("Cockpit", "cockpit", DEFAULT_COCKPIT_PORT, Some(4242)),
            "Cockpit: :3737 held by pid 4242 (not started by tray)"
        );
        assert_eq!(
            conflict_label_for("Cockpit", "cockpit", DEFAULT_COCKPIT_PORT, None),
            "Cockpit: :3737 in use (not cockpit)"
        );
    }

    /// mt#3988: the label names the port the tray is actually supervising.
    /// Reporting `:3737 held by ...` on a tray configured to 4317 would be a
    /// diagnostic pointing at the wrong port during exactly the situation the
    /// label exists for.
    #[test]
    fn conflict_label_names_the_configured_port() {
        assert_eq!(
            conflict_label_for("Cockpit", "cockpit", CONFIGURED_PORT, Some(4242)),
            "Cockpit: :4317 held by pid 4242 (not started by tray)"
        );
        assert_eq!(
            conflict_label_for("Cockpit", "cockpit", CONFIGURED_PORT, None),
            "Cockpit: :4317 in use (not cockpit)"
        );
    }

    /// mt#3815: with two entries, a conflict label that said only "Cockpit"
    /// would attribute the MCP daemon's contended port to the wrong daemon.
    #[test]
    fn conflict_label_names_which_daemon_is_blocked() {
        assert_eq!(
            conflict_label_for("MCP daemon", "mcp", registry::MCP_PORT, Some(4242)),
            "MCP daemon: :48765 held by pid 4242 (not started by tray)"
        );
        assert_eq!(
            conflict_label_for("MCP daemon", "mcp", registry::MCP_PORT, None),
            "MCP daemon: :48765 in use (not mcp)"
        );
    }

    /// Every registered daemon must be expressible as a `Sup`, and each must get
    /// its OWN identity — a shared health path or service would make one entry's
    /// probe answer for the other. Checked over `DaemonId::ALL` rather than the
    /// two known entries, so a third one is covered the day it is added.
    #[test]
    fn the_registry_gives_every_daemon_a_distinct_identity() {
        let entries = build_registry(Ownership::NATIVE);
        assert_eq!(entries.len(), DaemonId::ALL.len());
        for (entry, id) in entries.iter().zip(DaemonId::ALL) {
            assert_eq!(entry.id, id, "registry order follows DaemonId::ALL");
            assert!(entry.daemon.port > 0);
            assert!(entry.daemon.health_path.starts_with('/'));
            assert!(!entry.daemon.expected_service.is_empty());
        }
        for (i, a) in entries.iter().enumerate() {
            for b in entries.iter().skip(i + 1) {
                assert_ne!(a.daemon.port, b.daemon.port, "one port per daemon");
                assert_ne!(
                    a.daemon.expected_service, b.daemon.expected_service,
                    "one identity per daemon"
                );
                assert_ne!(
                    a.daemon.labels.display_name, b.daemon.labels.display_name,
                    "one name per daemon, or the menu lines are ambiguous"
                );
            }
        }
    }

    /// The policy split is the load-bearing half of mt#3990's extraction: the
    /// cockpit carries build/source/db state and the MCP entry carries none.
    #[test]
    fn an_operator_stop_survives_every_automatic_path() {
        for action in [
            Lifecycle::Restart,
            Lifecycle::ChildExit,
            Lifecycle::NoChildTakeover,
        ] {
            assert_eq!(
                verdict_for(action, true, false),
                Verdict::Ignore,
                "{action:?}"
            );
        }
        assert_eq!(
            verdict_for(Lifecycle::OperatorRestart, true, false),
            Verdict::Proceed
        );
        assert_eq!(
            verdict_for(Lifecycle::Shutdown, true, false),
            Verdict::Proceed
        );
    }

    #[test]
    fn a_blocked_cutover_stops_every_action_but_a_retry() {
        for action in [
            Lifecycle::Stop,
            Lifecycle::Restart,
            Lifecycle::Shutdown,
            Lifecycle::Poll,
            Lifecycle::ChildExit,
            Lifecycle::NoChildTakeover,
        ] {
            for held in [false, true] {
                assert_eq!(
                    verdict_for(action, held, true),
                    Verdict::Ignore,
                    "{action:?}"
                );
            }
        }
        assert_eq!(
            verdict_for(Lifecycle::OperatorRestart, false, true),
            Verdict::RetryCutover
        );
    }

    #[test]
    fn a_failed_stop_is_reported_until_the_port_frees_or_the_operator_acts() {
        assert!(failed_stop_still_holds(true, true));
        assert!(
            !failed_stop_still_holds(true, false),
            "the port freed later"
        );
        assert!(
            !failed_stop_still_holds(false, true),
            "Start or Restart cleared the hold"
        );
    }

    #[test]
    fn with_no_hold_every_action_proceeds() {
        for action in [
            Lifecycle::Stop,
            Lifecycle::Restart,
            Lifecycle::OperatorRestart,
            Lifecycle::Shutdown,
            Lifecycle::Poll,
            Lifecycle::ChildExit,
            Lifecycle::NoChildTakeover,
        ] {
            assert_eq!(
                verdict_for(action, false, false),
                Verdict::Proceed,
                "{action:?}"
            );
        }
    }

    #[test]
    fn only_the_cockpit_entry_carries_cockpit_policy() {
        let mut entries = build_registry(Ownership::NATIVE);
        for entry in entries.iter_mut() {
            match entry.id {
                DaemonId::Cockpit => assert!(
                    entry.cockpit_mut().is_some(),
                    "the cockpit entry owns the bundle/source/db state"
                ),
                DaemonId::Mcp | DaemonId::Reviewer | DaemonId::Ops => assert!(
                    entry.cockpit_mut().is_none(),
                    "a second daemon must not inherit a build label or a db counter"
                ),
            }
        }
    }

    /// Each entry writes its own log files — a shared stderr filename would
    /// interleave two daemons' output into one status line's error tail.
    #[test]
    fn each_entry_spawns_its_own_command_and_logs() {
        let entries = build_registry(Ownership::NATIVE);
        let plans: Vec<_> = entries.iter().map(spawn_plan).collect();
        for (i, (args_a, out_a, err_a, _)) in plans.iter().enumerate() {
            assert!(!args_a.is_empty());
            for (args_b, out_b, err_b, _) in plans.iter().skip(i + 1) {
                assert_ne!(args_a, args_b);
                assert_ne!(out_a, out_b);
                assert_ne!(err_a, err_b);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Health-shape contract pin (mt#2629).
//
// `poll_health_detail` above parses `db` and `processStartedAtMs` out of the
// `/api/health` JSON body emitted by `src/cockpit/routes/health.ts`. There is
// no shared schema-generation tooling between the Rust supervisor and the TS
// server, so this module pins the contract two ways against the single
// checked-in fixture `contract/cockpit-health-shape.json` (repo root):
//
//   1. `fixture_declares_fields_rust_depends_on` — the fixture's own
//      `rustConsumedFields` list is included as fields in `fields`. Catches a
//      fixture edited out of sync with itself.
//   2. `health_route_source_still_emits_fields_rust_depends_on` — greps the
//      LIVE TypeScript source of health.ts (pulled in via `include_str!`, so
//      this re-reads on every compile) for each rustConsumedFields name. This
//      is what makes a same-PR rename in health.ts fail THIS cargo test
//      immediately, without needing the fixture regenerated first — the bun
//      side (`src/cockpit/health-contract.test.ts`) independently pins the
//      full field set + types against the same fixture by asserting the
//      LIVE server response matches it.
//
// See contract/README.md for the full contract note, including the
// port/process-detection semantics documented alongside this fixture.
#[cfg(test)]
mod health_contract {
    const HEALTH_SHAPE_FIXTURE: &str = include_str!("../../../contract/cockpit-health-shape.json");
    const HEALTH_ROUTE_SOURCE: &str = include_str!("../../../src/cockpit/routes/health.ts");

    /// Pull `rustConsumedFields` out of the fixture without a full serde
    /// struct — the fixture is a flat, hand-authored JSON doc and a tiny
    /// manual parse keeps this test from needing a schema type of its own.
    fn rust_consumed_fields(fixture_json: &serde_json::Value) -> Vec<String> {
        fixture_json
            .get("rustConsumedFields")
            .and_then(|v| v.as_array())
            .expect("fixture must declare a `rustConsumedFields` array")
            .iter()
            .map(|v| {
                v.as_str()
                    .expect("rustConsumedFields entries must be strings")
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn fixture_declares_fields_rust_depends_on() {
        let fixture: serde_json::Value =
            serde_json::from_str(HEALTH_SHAPE_FIXTURE).expect("fixture must be valid JSON");
        let fields = fixture
            .get("fields")
            .and_then(|v| v.as_object())
            .expect("fixture must declare a `fields` object");
        for name in rust_consumed_fields(&fixture) {
            assert!(
                fields.contains_key(&name),
                "contract/cockpit-health-shape.json's rustConsumedFields names `{name}`, \
                 but `fields` has no such key — the fixture is internally inconsistent"
            );
        }
    }

    #[test]
    fn health_route_source_still_emits_fields_rust_depends_on() {
        let fixture: serde_json::Value =
            serde_json::from_str(HEALTH_SHAPE_FIXTURE).expect("fixture must be valid JSON");
        for name in rust_consumed_fields(&fixture) {
            // health.ts emits fields as `res.json({ ..., <name>: <expr>, ... })` —
            // the literal `<name>:` token is a stable enough signature for this
            // source-text pin without parsing TypeScript.
            let needle = format!("{name}:");
            assert!(
                HEALTH_ROUTE_SOURCE.contains(&needle),
                "src/cockpit/routes/health.ts no longer appears to emit field `{name}` \
                 (searched for literal `{needle}`) — the Rust supervisor's \
                 poll_health_detail() parses this field. If you renamed it in health.ts, \
                 update supervisor.rs's parsing AND contract/cockpit-health-shape.json \
                 together (see contract/README.md)."
            );
        }
    }

    #[test]
    fn poll_health_detail_parsing_matches_fixture_sample() {
        // End-to-end (minus the HTTP hop): the fixture's `sample` object is
        // exactly the kind of JSON body `poll_health_detail` parses at
        // runtime. Exercise the same field-extraction logic here so a change
        // to that logic's field names is caught alongside the source-text
        // scan above.
        let fixture: serde_json::Value =
            serde_json::from_str(HEALTH_SHAPE_FIXTURE).expect("fixture must be valid JSON");
        let sample = fixture
            .get("sample")
            .expect("fixture must declare a `sample` object");

        let db = match sample.get("db").and_then(|v| v.as_str()) {
            Some("ok") => super::DbStatus::Ok,
            Some("degraded") => super::DbStatus::Degraded,
            Some("unreachable") => super::DbStatus::Unreachable,
            _ => super::DbStatus::Unknown,
        };
        assert_eq!(
            db,
            super::DbStatus::Ok,
            "fixture sample's `db` should decode to Ok"
        );

        let process_started_at_ms = sample.get("processStartedAtMs").and_then(|v| v.as_u64());
        assert_eq!(
            process_started_at_ms,
            Some(1_735_689_600_000),
            "fixture sample's `processStartedAtMs` should round-trip through the same \
             `.and_then(|v| v.as_u64())` extraction poll_health_detail() uses"
        );
    }
}

#[cfg(test)]
mod ownership_tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn external_reviewer_survives_supervisor_restart_controls_and_quit() {
        use std::io::{BufRead, BufReader};
        use std::process::{Child, Stdio};
        use SupervisorCmd::*;

        // Keep the child unreaped until teardown so its PID cannot be reused.
        struct Listener(Child);
        impl Drop for Listener {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        // Acknowledge each TERM synchronously and keep listening, so the same
        // process witnesses both supervisor runs and the native control.
        let mut listener = Listener(
            Command::new("/usr/bin/python3")
                .env_clear()
                .args([
                    "-I",
                    "-B",
                    "-u",
                    "-c",
                    r#"
import os, signal
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer
terms = 0
def record(*_):
    global terms
    terms += 1
    print("term", terms)
class Reviewer(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == "/health"
        print("probe", os.getpid(), terms)
        self.send_response_only(200)
        self.end_headers()
        self.wfile.write(b'{"service":"minsky-reviewer"}')
with TCPServer(("127.0.0.1", 0), Reviewer) as server:
    signal.signal(signal.SIGTERM, record)
    print(server.server_address[1])
    server.serve_forever()
"#,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let pid = listener.0.id();
        let stdout = listener.0.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if tx.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        let receive = || rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let port: u16 = receive().parse().unwrap();
        assert_ne!(port, 0);
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve("localhost", ([127, 0, 0, 1], port).into())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let external = Ownership::Selected {
            reviewer: Owner::External,
            package: Owner::Native,
        };
        let id = DaemonId::Reviewer;
        let mut terms = 0;
        for ownership in [external, external, Ownership::NATIVE] {
            let mut entries = build_registry(ownership);
            if let Some(sup) = entry_mut(&mut entries, id) {
                sup.daemon.port = port;
            }
            let mut events = [
                SupervisorEvent::Poll,
                SupervisorEvent::Command(Stop(id)),
                SupervisorEvent::Command(Start(id)),
                SupervisorEvent::Command(OperatorRestart(id)),
                SupervisorEvent::Command(AutoRestart(
                    id,
                    SourceChange {
                        changed_by: Instant::now(),
                        files: Default::default(),
                        commit: None,
                    },
                )),
                SupervisorEvent::Command(Restart(id)),
                SupervisorEvent::Command(Shutdown),
            ]
            .into_iter();
            // Complete the real idle gate on the next turn without a UI task.
            let cleared = std::cell::Cell::new(None);
            let mut seen = Vec::new();
            drive_supervisor(
                &mut entries,
                async || cleared.take().unwrap_or_else(|| events.next().unwrap()),
                |sup, op| {
                    assert_eq!(sup.id, id);
                    let generation = sup.idle_gate.request(op).unwrap();
                    cleared.set(Some(SupervisorEvent::Command(IdleGateCleared(
                        id, generation,
                    ))));
                    true
                },
                async |effect, sup| {
                    if sup.id != id {
                        return;
                    }
                    seen.push(effect);
                    assert_eq!(sup.daemon.port, port);
                    let ours = entry_is_ours(&client, sup).await;
                    assert!(ours);
                    assert_eq!(receive(), format!("probe {pid} {terms}"));
                    if matches!(
                        effect,
                        Effect::Stop | Effect::Restart | Effect::OperatorRestart | Effect::Shutdown
                    ) {
                        let target = stop_with_resolver(sup, &SpawnedPgids::default(), ours, |p| {
                            assert_eq!(p, port);
                            Some(pid)
                        });
                        assert!(
                            matches!(target, StopTarget::PortHolder {pid: actual} if actual == pid)
                        );
                        terms += 1;
                        assert_eq!(receive(), format!("term {terms}"));
                    }
                },
            )
            .await;
            assert!(events.next().is_none());
            if ownership == external {
                assert!(seen.is_empty());
                assert_eq!(terms, 0);
            } else {
                assert_eq!(
                    seen,
                    [
                        Effect::BringUp,
                        Effect::Poll,
                        Effect::Stop,
                        Effect::BringUp,
                        Effect::OperatorRestart,
                        Effect::AutoRestart,
                        Effect::Restart,
                        Effect::Shutdown
                    ]
                );
                assert_eq!(terms, 4);
            }
            // A response from the same PID is a barrier, not a timing guess.
            assert!(
                daemon_core::probe_health(&client, port, registry::REVIEWER_HEALTH_PATH)
                    .await
                    .is_ours(registry::REVIEWER_SERVICE)
            );
            assert_eq!(receive(), format!("probe {pid} {terms}"));
        }
    }

    #[test]
    fn external_reviewer_has_no_lifecycle_target_across_replacement_and_rollback() {
        // Re-exec only this Rust test, never the tray. Each process resolves
        // its own state path without changing the parallel runner's environment.
        const EXPECTED: &str = "TRAY_TEST_EXPECTED_ROLES";
        if let Ok(expected) = std::env::var(EXPECTED) {
            let mut active = build_registry(Ownership::load());
            assert_eq!(
                entry_mut(&mut active, DaemonId::Reviewer).is_some(),
                expected == "native"
            );
            let ops = entry_mut(&mut active, DaemonId::Ops).unwrap();
            if expected == "both external" {
                assert_eq!(spawn_plan(ops).3, &[("PACKAGE_LIFECYCLE_ENABLED", "false")]);
            } else {
                assert!(spawn_plan(ops).3.is_empty());
            }
            return;
        }

        let root = std::env::temp_dir().join(format!("tray-ownership-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let file = root.join("local-service-ownership.json");
        let bundle = root.join("bundle");
        let binary = bundle.join("test-runner");
        let restart = |expected: &str| {
            let result = Command::new(&binary)
                .env_clear()
                .env("MINSKY_STATE_DIR", &root)
                .env(EXPECTED, expected)
                .args(["--exact", std::thread::current().name().unwrap()])
                .output()
                .unwrap();
            assert!(result.status.success(), "{result:?}");
            assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
        };
        std::fs::create_dir(&bundle).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &binary).unwrap();
        restart("native");
        std::fs::write(
            &file,
            r#"{"version":1,"reviewer":"external","packageLifecycle":"native"}"#,
        )
        .unwrap();
        restart("reviewer external");
        std::fs::write(
            &file,
            r#"{"version":1,"reviewer":"external","packageLifecycle":"external"}"#,
        )
        .unwrap();
        let snapshot = Ownership::read(&root);
        restart("both external");
        std::fs::remove_file(&binary).unwrap();
        std::fs::remove_dir(&bundle).unwrap();
        std::fs::create_dir(&bundle).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &binary).unwrap();
        restart("both external");
        std::fs::remove_file(&file).unwrap();
        assert!(entry_mut(&mut build_registry(snapshot), DaemonId::Reviewer).is_none());
        restart("native");
        std::fs::create_dir(&file).unwrap();
        assert_eq!(Ownership::read(&root), Ownership::Invalid);
        std::fs::remove_dir(file).unwrap();
        std::fs::remove_file(binary).unwrap();
        std::fs::remove_dir(bundle).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn package_only_exclusion_preserves_ops_and_reviewer() {
        let selection =
            Ownership::parse(br#"{"version":1,"reviewer":"native","packageLifecycle":"external"}"#);
        let mut active = build_registry(selection);
        assert!(entry_mut(&mut active, DaemonId::Reviewer).is_some());
        let ops = entry_mut(&mut active, DaemonId::Ops).unwrap();
        let (args, _, _, env) = spawn_plan(ops);
        assert_eq!(args, registry::ops_spawn_args());
        assert_eq!(env, &[("PACKAGE_LIFECYCLE_ENABLED", "false")]);
        let fake = std::process::Command::new("/bin/sh")
            .env_clear()
            .env("PACKAGE_LIFECYCLE_ENABLED", "true")
            .env("ADOPTION_SWEEPER_ENABLED", "true")
            .envs(env.iter().copied())
            .args([
                "-c",
                r#"echo "$PACKAGE_LIFECYCLE_ENABLED"; echo "$ADOPTION_SWEEPER_ENABLED""#,
            ])
            .output()
            .unwrap();
        assert_eq!(fake.stdout, b"false\ntrue\n");
    }

    #[test]
    fn ambiguous_selections_leave_only_unrelated_services() {
        for bad in [
            "{}",
            r#"[1,"native","native"]"#,
            r#"{"version":1,"reviewer":{"native":null},"packageLifecycle":"native"}"#,
            r#"{"version":2,"reviewer":"native","packageLifecycle":"native"}"#,
            r#"{"version":1,"reviewer":"unknown","packageLifecycle":"native"}"#,
            r#"{"version":1,"reviewer":"native","packageLifecycle":"native","other":true}"#,
        ] {
            let selection = Ownership::parse(bad.as_bytes());
            assert_eq!(selection, Ownership::Invalid);
            assert_eq!(
                selection.daemons().collect::<Vec<_>>(),
                [DaemonId::Cockpit, DaemonId::Mcp, DaemonId::Ops]
            );
            assert_eq!(selection.package(), Owner::External);
        }
    }

    #[test]
    fn adopted_ops_must_report_one_disabled_idle_unscheduled_loop() {
        use serde_json::json;
        let idle =
            json!({"name":"package-lifecycle","enabled":false,"scheduled":false,"isRunning":false});
        assert_eq!(package_status(Some(&json!({"loops":[idle]}))), "disabled");
        for flag in ["enabled", "scheduled", "isRunning"] {
            let mut stale = idle.clone();
            stale[flag] = json!(true);
            assert_eq!(
                package_status(Some(&json!({"loops":[stale]}))),
                "ACTIVE - block transfer"
            );
        }
        for body in [None, Some(json!({})), Some(json!({"loops":[idle,idle]}))] {
            assert_eq!(package_status(body.as_ref()), "unknown - block transfer");
        }
    }
}
