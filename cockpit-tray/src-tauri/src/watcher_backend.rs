// Backend-source freshness + auto-restart (mt#2299).
//
// Complements the mt#2297 web-bundle auto-rebuild. When server-side cockpit
// source changes (server.ts, widget-registry.ts, widgets/**, config.ts,
// types.ts, ...), the RUNNING daemon's in-memory state is stale: the widget
// registry and route table are loaded at process start, so new widgets return
// "Widget not found" until the process restarts. The daemon spawns from SOURCE
// (`bun run src/cli.ts`), so a plain restart picks up backend changes with NO
// build step (unlike the web bundle). These helpers detect backend staleness
// (startup, for an ADOPTED daemon, via `supervisor::adopt_decision`) and watch
// backend source at runtime, dispatching `SupervisorCmd::AutoRestart`. All
// gated on BACKEND source presence via `cockpit_backend_root` (NOT
// `watcher_web::cockpit_source_root`, which requires the web tree — reviewer
// R1 B1), like mt#2297 gates the rebuild on web presence.
// Split out of main.rs (mt#2628).
//
// mt#3048 (RFC "Conversation-first drive" Phase 1 slice 6) adds a turn-active
// pre-restart gate: `SupervisorCmd::AutoRestart` (dispatched below, distinct
// from the operator-explicit `SupervisorCmd::Restart`) is handled in
// `supervisor::run_supervisor` by spawning a background task that awaits
// `wait_for_turn_idle_or_grace_expiry` (this module) — a cheap query against
// the daemon's `GET /api/driven-session/turn-active` signal
// (src/cockpit/routes/driven-sessions.ts) that defers for a BOUNDED grace
// period while a driven session's turn is actively streaming, then re-sends
// `SupervisorCmd::Restart` regardless of outcome once done. The wait runs on
// a spawned task rather than inline in the handler so it never blocks the
// supervisor's single-threaded select loop (R2 fix — see the `AutoRestart`
// match arm's comment in supervisor.rs). The watcher's OWN trigger conditions
// (`is_relevant_backend_change` etc. below) are unchanged by this — the gate
// sits between "a relevant change was detected" and "the restart actually
// happens", not in the detection logic itself.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEventKind, Debouncer};
use tauri::{AppHandle, Manager};

use crate::supervisor::source_change::SourceChange;
use crate::supervisor::{resolve_repo_root, DaemonId, SupervisorCmd, SupervisorHandle};
use crate::watcher_web::is_editor_temp_file;

// ---------------------------------------------------------------------------
// mt#3048 — turn-active pre-restart gate.
// ---------------------------------------------------------------------------

// The mt#3048 "is any driven session mid-turn" signal endpoint used to be a
// third hardcoded `http://localhost:3737/...` constant here (mt#3988). It is
// now built by `crate::port::turn_active_url` from the same resolved port the
// supervisor probes and the webview loads — this endpoint gates AUTO-RESTART,
// so a stale port would have failed open against the wrong daemon and restarted
// the right one mid-turn.

/// Bounded grace period an `AutoRestart` waits for a driven session's
/// in-flight turn to finish before proceeding with the restart anyway. NOT
/// indefinite — the RFC's "Hard cases (a)" explicitly rejects an unbounded
/// deferral (a driven session can sit idle between turns for hours-days, so
/// "no active turn" must never become "never restart"). Once this elapses
/// with a turn apparently still active, the restart proceeds regardless: the
/// mt#3038 resume machinery (cross-process advisory lock, `claude --resume`,
/// interruption-notice injection) is the designed recovery path for that
/// case, not a failure this gate exists to prevent.
const TURN_ACTIVE_GRACE: Duration = Duration::from_secs(60);

/// Poll cadence while waiting out `TURN_ACTIVE_GRACE` above.
const TURN_ACTIVE_POLL_INTERVAL: Duration = Duration::from_secs(5);

/// Pure JSON-shape parse for the `GET /api/driven-session/turn-active`
/// response body (`{ active: boolean, activeSessionIds: string[] }` — see
/// src/cockpit/routes/driven-sessions.ts) — split out of `turn_active` so
/// this logic is unit-testable without a live HTTP fetch (mirrors
/// `poll_health_detail`'s `DbStatus` decode, tested the same way against a
/// fixture sample below). A missing or non-boolean `active` field parses as
/// `false` — the same "fail open" posture as every other failure branch in
/// `turn_active`.
fn parse_turn_active_body(json: &serde_json::Value) -> bool {
    json.get("active")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Query the turn-active endpoint. Fails OPEN on ANY failure — connection error,
/// non-2xx status, or an unparseable/malformed body all count as "not
/// active" (`false`) — so a broken, slow, or not-yet-listening daemon never
/// blocks the watcher's restart (mirrors `supervisor::poll_health_detail`'s
/// defensive-parse posture: fail open on any network or parse failure). The
/// shared `client` already carries a bounded per-request timeout
/// (`run_supervisor`'s `reqwest::Client::builder().timeout(...)`), so the
/// common (no active turn) case costs one fast local HTTP round trip with no
/// perceptible added latency, and a hung/absent daemon costs no more than
/// that same bound before falling open.
async fn turn_active(client: &reqwest::Client) -> bool {
    let url = crate::port::turn_active_url(crate::port::cockpit_port());
    let resp = match client.get(url).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => return false,
    };
    let json: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return false,
    };
    parse_turn_active_body(&json)
}

/// Awaited from a background task `tokio::spawn`ed by
/// `supervisor::run_supervisor`'s `SupervisorCmd::AutoRestart` handler — NOT
/// inline in that handler (mt#3048 R2 fix): the supervisor's `tokio::select!`
/// loop is single-threaded, so an inline await here would block every other
/// command (Start/Stop/Restart/Shutdown/Rebuild) and the watchdog poll arm
/// for up to `TURN_ACTIVE_GRACE`. The background task re-sends
/// `SupervisorCmd::Restart` once this returns, so the actual stop/spawn
/// always happens back on the main loop via the `Restart` arm. Returns
/// immediately (no added latency) when the first check finds no active turn
/// — the routine common case. Otherwise polls at `TURN_ACTIVE_POLL_INTERVAL`
/// until either the signal reports idle or `TURN_ACTIVE_GRACE` elapses,
/// whichever comes first, then returns unconditionally — the caller always
/// proceeds with the restart after this returns, regardless of the last
/// observed value.
pub(crate) async fn wait_for_turn_idle_or_grace_expiry(client: &reqwest::Client) {
    if !turn_active(client).await {
        return;
    }
    let deadline = Instant::now() + TURN_ACTIVE_GRACE;
    while Instant::now() < deadline {
        tokio::time::sleep(TURN_ACTIVE_POLL_INTERVAL).await;
        if !turn_active(client).await {
            return;
        }
    }
    // Grace period elapsed with a turn (apparently) still active — proceed
    // with the restart anyway; the mt#3038 resume machinery recovers it.
}

/// Debounce window for the backend-source watcher (mt#2299). Larger than
/// `watcher_web::BUILD_DEBOUNCE` because a process restart is more disruptive
/// than a bundle rebuild (it drops websocket connections + in-memory caches),
/// so we coalesce a burst of backend edits into a single restart.
const RESTART_DEBOUNCE: Duration = Duration::from_secs(2);

/// Path to the cockpit server-side source dir under a repo root. This is the
/// PRESENCE gate — "is this a checkout with cockpit backend source?" (see
/// `cockpit_backend_root`) — and no longer the watched root: the daemon's
/// import closure is far wider than this directory (mt#5060), so the roots
/// come from [`daemon_source_tree`] instead.
pub(crate) fn cockpit_backend_src(repo_root: &Path) -> PathBuf {
    repo_root.join("src/cockpit")
}

/// The tree the daemon's ENTRY POINT lives in — `src/`, because the daemon is
/// spawned as `bun run src/cli.ts` (mt#5060).
///
/// Watching the entry point's own tree is a superset of the closure by
/// construction: a relative import from an entry under `src/` resolves within
/// `src/`, or — via the `@minsky/*` workspace packages — within `packages/*/src`,
/// which [`cockpit_backend_roots`] discovers separately. Measured on
/// 2026-09-11 with a `Bun.build` recording plugin over `src/cli.ts`: the static
/// closure is 1,194 in-repo files, 465 of them under `src/`, and only 143 of
/// those under `src/cockpit`. The other 322 (`src/adapters` 216, `src/commands`
/// 47, `src/mcp` 39, `src/utils` 10, `src/domain` 3, `src/generated` 2, …) were
/// unwatched, so a merge confined to them left the daemon serving stale code
/// with nothing to notice — the same defect mt#4230 closed on the `packages/`
/// side, one tree over.
///
/// Why a tree root rather than an exact closure: an exact list would be precise
/// for static imports and blind to dynamic ones, and it would need a bun
/// subprocess and a Rust↔bun contract at tray boot. The superset cannot miss a
/// closure file, cannot drift as new `src/` subdirectories appear, and the cost
/// of the extra coverage is a spurious restart on an edit to one of the ~89
/// non-test modules under `src/` the daemon never loads — the trade mt#4230
/// already accepted for `packages/`, measured at zero occurrences over the
/// 24h sample that reproduced the defect.
///
/// The narrowing is done by [`BACKEND_WALK_EXCLUDES`] and the file-class
/// check in [`is_backend_module_file`], both applied to root-RELATIVE
/// paths — so `src/cockpit/web/**` is still excluded here (the `web` component)
/// and stays `watcher_web`'s territory.
pub(crate) fn daemon_source_tree(repo_root: &Path) -> PathBuf {
    repo_root.join("src")
}

/// Runtime-closure roots BEYOND `src/` whose change invalidates the running
/// daemon (mt#4230).
///
/// The daemon runs `bun run src/cli.ts`, so its import closure is `src/**` plus
/// `packages/**` — not `src/cockpit` alone. Until mt#4230 every mechanism here
/// modelled it as `src/cockpit`, which made a `packages/domain`-only change
/// invisible to all three at once: no auto-restart, no adoption-staleness
/// detection, and an `(src @ …)` uptime hint that read as current while the
/// daemon served stale code. mt#4230 widened the `packages/**` half; mt#5060
/// widened the `src/**` half (see [`daemon_source_tree`]).
///
/// Scoped to each package's `src/` rather than the package root so the walk
/// skips `node_modules`, `dist`, and fixture trees without relying on
/// [`BACKEND_WALK_EXCLUDES`] to enumerate them.
///
/// Incident: 2026-08-17. mt#4212's fix was `packages/domain`-only; the daemon
/// kept serving the pre-merge commit for ~70 minutes while the bug recurred
/// live, and only an unrelated later commit that happened to touch
/// `src/cockpit` restarted it.
const WORKSPACE_PACKAGES_DIR: &str = "packages";

/// Every source root whose change should restart the daemon.
///
/// Always includes [`daemon_source_tree`] (`src/`, the entry point's tree —
/// mt#5060), then DISCOVERS `packages/*/src` rather than naming packages
/// (mt#4230, PR #3083 R2). The first cut hardcoded `packages/domain/src` +
/// `packages/shared/src` — currently an exhaustive list (`packages/` holds
/// exactly those two, and `src/cli.ts` imports exactly those two) — but a
/// hardcoded set reproduces THIS TASK'S OWN BUG one level up: the watched set
/// drifts from the real import closure, silently, and the tell is a daemon
/// serving stale code with nothing to notice. Discovery cannot drift.
///
/// Results are sorted so the root order is deterministic across runs (directory
/// iteration order is not guaranteed), which keeps the watch order and any
/// order-sensitive test stable.
///
/// A missing or unreadable `packages/` yields just the `src/` root, so a
/// packaged or partial checkout degrades to watching the entry tree alone
/// rather than failing.
pub(crate) fn cockpit_backend_roots(repo_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![daemon_source_tree(repo_root)];

    if let Ok(entries) = std::fs::read_dir(repo_root.join(WORKSPACE_PACKAGES_DIR)) {
        let mut discovered: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path().join("src"))
            .filter(|p| p.is_dir())
            .collect();
        discovered.sort();
        roots.extend(discovered);
    }

    roots
}

/// The repo root IF it resolves (has `src/cli.ts`) AND contains the backend
/// source dir (`src/cockpit`). Backend-restart analogue of
/// `watcher_web::cockpit_source_root` — gated on BACKEND source presence, NOT
/// the web tree. A checkout with backend source but no `src/cockpit/web`
/// (relocated/removed frontend) still gets auto-restart; `None` only on a
/// no-backend-source/packaged install (reviewer R1 B1, the originating cause
/// of the silent no-op).
pub(crate) fn cockpit_backend_root(path: &str) -> Option<PathBuf> {
    let root = resolve_repo_root(path)?;
    if cockpit_backend_src(&root).is_dir() {
        Some(root)
    } else {
        None
    }
}

/// Directory names excluded from the backend freshness walk AND watcher: `web`
/// (mt#2297 owns the frontend → rebuild path; backend restart must NOT fire on
/// web edits — acceptance test 6), plus deps/build/git internals, plus the
/// test-adjacent directory family (mt#4230, PR #3083 R1).
///
/// The last group arrived with the packages roots. This list was written for
/// `src/cockpit`, whose tree carries no fixture or mock directories, so the
/// per-file `.test.ts` suffix check was sufficient there. `packages/*/src` has
/// four such directories, and a non-test module inside one — currently one file,
/// `domain/src/transcripts/__fixtures__` — would restart the daemon on every
/// edit despite never being loaded at runtime. Measured at R1: 0 `.spec.ts` and
/// 544 `.test.ts` under the packages roots, so the suffix check already covered
/// the bulk; this closes the directory-shaped remainder.
const BACKEND_WALK_EXCLUDES: [&str; 8] = [
    "web",
    "node_modules",
    ".git",
    "dist",
    "__fixtures__",
    "__tests__",
    "__mocks__",
    "fixtures",
];

fn is_backend_excluded_dir(name: &std::ffi::OsStr) -> bool {
    BACKEND_WALK_EXCLUDES.iter().any(|e| name == *e)
}

/// True if a path (relative to the backend source root) lies under an excluded dir.
fn backend_path_is_excluded(path: &Path) -> bool {
    path.components().any(|c| match c {
        std::path::Component::Normal(name) => is_backend_excluded_dir(name),
        _ => false,
    })
}

/// A module file the daemon loads — `.ts`/`.mts`/`.cts`, plus `.json`
/// (mt#5060) — excluding test files (`*.test.{ts,mts,cts}`). The cockpit
/// backend is currently all `.ts`, but `.mts`/`.cts` are included so a future
/// ESM/CJS module still triggers a restart (reviewer R1 NB1). Operator config
/// (`~/.config/minsky/cockpit.json`) lives outside the watched tree entirely and
/// is loaded fresh per request, so it is intentionally not covered.
///
/// `.json` is a module class, not a data class, for this daemon: bun resolves a
/// JSON import at process start exactly like a TS module, and the closure
/// carries two — `src/generated/interceptor-catalog.json` (the `/interceptors`
/// page and the aggregates cache) and `src/generated/completion-manifest.json`.
/// Those are also the only `.json` files under `src/` outside the excluded
/// directories, so admitting the class costs nothing today. Until mt#5060 this
/// list was `.ts`-only, written for an all-TS `src/cockpit` — so even a WATCHED
/// `src/generated` would have dropped the catalog on the floor here, which is
/// why the root widening and this admission ship together.
fn is_backend_module_file(name: &str) -> bool {
    const EXTS: [&str; 4] = [".ts", ".mts", ".cts", ".json"];
    // `.spec.*` joins `.test.*` at mt#4230 R1. The packages roots carry 0 of
    // them today, so this is pre-emptive rather than a measured miss — but the
    // convention is live elsewhere in the ecosystem and a first `.spec.ts` under
    // `packages/*/src` would otherwise restart the daemon on every edit, with
    // nothing to make the cause visible.
    // `.test.json` / `.spec.json` join the list with the `.json` module class
    // (PR #3717 R1): none exist under the watched roots today, but a JSON
    // fixture named by the test-suffix convention outside an excluded directory
    // would otherwise restart the daemon on every edit.
    const TEST_EXTS: [&str; 8] = [
        ".test.ts",
        ".test.mts",
        ".test.cts",
        ".test.json",
        ".spec.ts",
        ".spec.mts",
        ".spec.cts",
        ".spec.json",
    ];
    EXTS.iter().any(|e| name.ends_with(e)) && !TEST_EXTS.iter().any(|e| name.ends_with(e))
}

/// True if a path **relative to a watched root** is a real server-side change
/// worth a daemon restart: a non-test module file (`is_backend_module_file`),
/// not under an excluded dir (esp. `web/`), not an editor temp file. Callers
/// pass a ROOT-relative path — `src/`-relative or `packages/<pkg>/src`-relative
/// (mirrors `watcher_web::is_relevant_source_change`, PR #1558). Under the
/// `src/` root (mt#5060) the cockpit's frontend arrives as `cockpit/web/…`, and
/// the `web` component exclusion is what keeps it out — it is matched anywhere
/// in the relative path, not only at its head.
fn is_relevant_backend_change(rel: &Path) -> bool {
    if backend_path_is_excluded(rel) {
        return false;
    }
    match rel.file_name().and_then(|n| n.to_str()) {
        Some(name) => is_backend_module_file(name) && !is_editor_temp_file(name),
        None => false,
    }
}

/// True if a filesystem event path is a change the running daemon loads: under
/// `src/`, or under `packages/<pkg>/src/` for any package, including one that
/// did not exist when the watch started.
fn is_relevant_watched_path(repo_root: &Path, path: &Path) -> bool {
    if let Ok(rel) = path.strip_prefix(daemon_source_tree(repo_root)) {
        return is_relevant_backend_change(rel);
    }
    let Ok(rel) = path.strip_prefix(repo_root.join(WORKSPACE_PACKAGES_DIR)) else {
        return false;
    };
    let mut parts = rel.components();
    let _package = parts.next();
    match parts.next() {
        Some(std::path::Component::Normal(dir)) if dir == "src" => {
            is_relevant_backend_change(parts.as_path())
        }
        _ => false,
    }
}

/// Newest mtime among relevant backend-source files under one watched `root`
/// (`src/` or a `packages/*/src`), skipping excluded dirs. `None` if `root` is
/// absent or has no relevant files.
pub(crate) fn newest_backend_mtime(root: &Path) -> Option<SystemTime> {
    fn walk(dir: &Path, root: &Path, newest: &mut Option<SystemTime>) {
        let entries = match std::fs::read_dir(dir) {
            Ok(e) => e,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            let p = entry.path();
            if file_type.is_dir() {
                if entry.file_name().is_empty() || is_backend_excluded_dir(&entry.file_name()) {
                    continue;
                }
                walk(&p, root, newest);
            } else if let Ok(rel) = p.strip_prefix(root) {
                if is_relevant_backend_change(rel) {
                    if let Ok(mtime) = entry.metadata().and_then(|m| m.modified()) {
                        if newest.map_or(true, |n| mtime > n) {
                            *newest = Some(mtime);
                        }
                    }
                }
            }
        }
    }
    let mut newest = None;
    walk(root, root, &mut newest);
    newest
}

/// Newest mtime across EVERY runtime-closure root (mt#4230) — the daemon is
/// stale if ANY of them is newer than it, so this is a max over the per-root
/// answers, not a walk of one privileged tree.
pub(crate) fn newest_backend_mtime_across(roots: &[PathBuf]) -> Option<SystemTime> {
    roots.iter().filter_map(|r| newest_backend_mtime(r)).max()
}

// A missed callback left the checkout stale for over five minutes in the
// fast-forward fixture. Sample at the same cadence as the turn-active check.
// There is one worker, no queued ticks and no diff on an unchanged checkout.
const REVISION_INTERVAL: Duration = TURN_ACTIVE_POLL_INTERVAL;
const GIT_TIMEOUT: Duration = RESTART_DEBOUNCE;

fn git_bytes(repo: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    // Cap memory even when moving between unrelated trees. Never advance from
    // partial output or ask a partial clone to fetch missing objects.
    const LIMIT: u64 = 8 * 1024 * 1024;
    let mut child = Command::new("git")
        .env("PATH", crate::supervisor::path_env())
        .env("GIT_NO_LAZY_FETCH", "1")
        // Never fall back to a parent repository if the checkout disappears.
        .env("GIT_DIR", ".git")
        .env("GIT_WORK_TREE", ".")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_COMMON_DIR")
        .current_dir(repo)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|err| err.to_string())?;
    let pipe = child.stdout.take().expect("piped stdout");
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        pipe.take(LIMIT + 1).read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + GIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if !status.success() => {
                return Err(format!("git {} exited {status}", args[0]))
            }
            Ok(Some(_)) if reader.is_finished() => break,
            Ok(Some(_)) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(1))
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git {} failed or timed out: {result:?}", args[0]));
            }
        }
    }
    let bytes = reader
        .join()
        .map_err(|_| "git reader stopped")?
        .map_err(|err| err.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("oversized git output".into());
    }
    Ok(bytes)
}

fn head(repo: &Path) -> Result<String, String> {
    let bytes = git_bytes(repo, &["rev-parse", "--verify", "HEAD"])?;
    let hash = std::str::from_utf8(&bytes)
        .map_err(|err| err.to_string())?
        .trim();
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid checkout revision".into());
    }
    Ok(hash.to_owned())
}

struct Revisions {
    baseline: Option<String>,
    observed: Option<(String, Instant)>,
}

impl Revisions {
    fn new(baseline: Option<String>) -> Self {
        Self {
            baseline,
            observed: None,
        }
    }

    fn poll(
        &mut self,
        revision: &str,
        now: Instant,
        diff: impl FnOnce(&str, &str) -> Result<Vec<u8>, String>,
    ) -> Result<Option<SourceChange>, String> {
        use std::os::unix::ffi::OsStrExt;
        let Some(from) = self.baseline.as_deref() else {
            self.baseline = Some(revision.to_owned());
            return Ok(None);
        };
        if from == revision {
            self.observed = None;
            return Ok(None);
        }
        if self.observed.as_ref().map(|(hash, _)| hash.as_str()) != Some(revision) {
            self.observed = Some((revision.to_owned(), now));
        }
        let bytes = diff(from, revision)?;
        let files: std::collections::BTreeSet<_> = bytes
            .split(|b| *b == 0)
            .map(|name| Path::new(std::ffi::OsStr::from_bytes(name)))
            .filter(|path| is_relevant_watched_path(Path::new(""), path))
            .map(|path| path.display().to_string())
            .collect();
        let (hash, changed_by) = self.observed.take().expect("observed revision");
        self.baseline = Some(hash);
        Ok((!files.is_empty()).then(|| SourceChange {
            files,
            changed_by,
            commit: Some(revision.chars().take(9).collect()),
        }))
    }
}

type Version = (u64, u64, i64, i64);
type Snapshot = std::collections::BTreeMap<String, Version>;

fn version(m: &std::fs::Metadata) -> Version {
    use std::os::unix::fs::MetadataExt;
    (m.ino(), m.size(), m.ctime(), m.ctime_nsec())
}

// A source install can have src/cli.ts without a Git directory. Limit this
// metadata walk to those installs and to twice the measured 4,415 entries.
// An incomplete walk is a read failure, never evidence of file removal.
const MAX_ENTRIES: usize = 2 * 4415;

fn snapshot(repo: &Path) -> std::io::Result<Snapshot> {
    let mut files = Snapshot::new();
    let mut remaining = MAX_ENTRIES;
    let mut dirs = vec![PathBuf::from("src"), PathBuf::from(WORKSPACE_PACKAGES_DIR)];
    while let Some(dir) = dirs.pop() {
        let path = repo.join(&dir);
        match path.symlink_metadata() {
            Ok(meta) if !meta.is_dir() => continue,
            Err(err)
                if err.kind() == std::io::ErrorKind::NotFound && dir.components().count() == 1 =>
            {
                continue
            }
            Err(err) => return Err(err),
            Ok(_) => {}
        }
        for entry in std::fs::read_dir(path)? {
            remaining = remaining
                .checked_sub(1)
                .ok_or_else(|| std::io::Error::other("backend snapshot entry limit"))?;
            let entry = entry?;
            let name = entry.file_name();
            let rel = dir.join(&name);
            let kind = entry.file_type()?;
            if kind.is_dir() && !is_backend_excluded_dir(&name) {
                if dir.starts_with(WORKSPACE_PACKAGES_DIR)
                    && dir.components().count() == 2
                    && name != "src"
                {
                    continue;
                }
                dirs.push(rel);
            } else if kind.is_file() && is_relevant_watched_path(Path::new(""), &rel) {
                if let Some(file) = rel.to_str() {
                    files.insert(file.to_owned(), version(&entry.metadata()?));
                }
            }
        }
    }
    Ok(files)
}

fn compare_snapshot(
    before: &mut Snapshot,
    after: Snapshot,
    changed_by: Instant,
) -> Option<SourceChange> {
    let files: std::collections::BTreeSet<_> = before
        .keys()
        .chain(after.keys())
        .filter(|path| before.get(*path) != after.get(*path))
        .cloned()
        .collect();
    *before = after;
    (!files.is_empty()).then_some(SourceChange {
        changed_by,
        files,
        commit: None,
    })
}

enum Baseline {
    Checkout(Revisions),
    Source(Option<Snapshot>),
}

fn poll_source(
    previous: &mut Option<Snapshot>,
    result: std::io::Result<Snapshot>,
    now: Instant,
) -> Result<Option<SourceChange>, String> {
    let current = result.map_err(|err| err.to_string())?;
    if let Some(before) = previous {
        Ok(compare_snapshot(before, current, now))
    } else {
        *previous = Some(current);
        Ok(None)
    }
}

impl Baseline {
    fn read(repo: &Path) -> Self {
        // A worktree may have a .git file. Permission errors must not start
        // a scan of a checkout whose metadata is temporarily unavailable.
        Self::select(
            repo.join(".git").try_exists().unwrap_or(true),
            || head(repo),
            || snapshot(repo),
        )
    }

    fn select(
        local_git: bool,
        read_head: impl FnOnce() -> Result<String, String>,
        scan: impl FnOnce() -> std::io::Result<Snapshot>,
    ) -> Self {
        if local_git {
            Self::Checkout(Revisions::new(
                read_head()
                    .map_err(|err| eprintln!("Backend checkout baseline unavailable: {err}"))
                    .ok(),
            ))
        } else {
            Self::Source(
                scan()
                    .map_err(|err| eprintln!("Backend snapshot failed: {err}"))
                    .ok(),
            )
        }
    }

    fn poll(&mut self, repo: &Path) -> Result<Option<SourceChange>, String> {
        match self {
            Self::Source(previous) => poll_source(previous, snapshot(repo), Instant::now()),
            Self::Checkout(revisions) => {
                let revision = head(repo)?;
                revisions.poll(&revision, Instant::now(), |old, new| {
                    // --no-renames reports both sides, including moves out of scope.
                    git_bytes(
                        repo,
                        &[
                            "diff",
                            "--no-ext-diff",
                            "--no-renames",
                            "--name-only",
                            "-z",
                            old,
                            new,
                            "--",
                            "src",
                            WORKSPACE_PACKAGES_DIR,
                        ],
                    )
                })
            }
        }
    }
}

// A path can arrive through either channel first. Only suppress the other
// channel for the same on-disk version. HEAD alone would hide editor saves.
type Stamp = Option<Version>;

#[derive(Default)]
struct Deliveries(std::collections::HashMap<String, (Stamp, bool)>);

impl Deliveries {
    fn accept(&mut self, file: &str, stamp: Stamp, native: bool) -> bool {
        if self.0.get(file) == Some(&(stamp, !native)) {
            return false;
        }
        if self.0.len() >= MAX_ENTRIES {
            self.0.clear();
        }
        self.0.insert(file.to_owned(), (stamp, native));
        true
    }

    fn filter(&mut self, repo: &Path, change: &mut SourceChange, native: bool) {
        change.files.retain(|file| {
            let stamp = match repo.join(file).symlink_metadata() {
                Ok(m) => Some(version(&m)),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return true,
            };
            self.accept(file, stamp, native)
        });
    }
}

pub(crate) struct BackendWatcher {
    _native: Debouncer<RecommendedWatcher>,
    stop: std::sync::mpsc::Sender<Option<SourceChange>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for BackendWatcher {
    fn drop(&mut self) {
        let _ = self.stop.send(None);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn reconcile(
    repo: PathBuf,
    mut baseline: Baseline,
    rx: std::sync::mpsc::Receiver<Option<SourceChange>>,
    on_change: impl Fn(SourceChange),
) {
    use std::sync::mpsc::RecvTimeoutError;
    let mut seen = Deliveries::default();
    // A source-only tree has no revision boundary. Reserve part of the
    // interval for writes to settle before dispatch.
    let interval = match &baseline {
        Baseline::Checkout(_) => REVISION_INTERVAL,
        Baseline::Source(_) => REVISION_INTERVAL - RESTART_DEBOUNCE,
    };
    let mut next = Instant::now() + interval;
    let mut pending = None;
    let mut degraded = false;
    loop {
        let wait = next.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(None) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(Some(mut change)) => {
                seen.filter(&repo, &mut change, true);
                if !change.files.is_empty() {
                    on_change(change);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        if Instant::now() < next {
            continue;
        }
        if let Some(change) = pending.take() {
            on_change(change);
            next = Instant::now() + interval;
            continue;
        }
        let result = baseline.poll(&repo);
        match result {
            Ok(change) => {
                if degraded {
                    eprintln!("Backend checkout comparison recovered");
                    degraded = false;
                }
                if let Some(mut change) = change {
                    seen.filter(&repo, &mut change, false);
                    if !change.files.is_empty() {
                        pending = Some(change);
                    }
                }
            }
            Err(err) if !degraded => {
                eprintln!("Backend checkout comparison failed: {err}");
                degraded = true;
            }
            Err(_) => {}
        }
        next = Instant::now()
            + if pending.is_some() {
                RESTART_DEBOUNCE
            } else {
                interval
            };
    }
}

/// Start the runtime backend-source watcher over the daemon's source (`src/`
/// plus `packages/*/src`). Mirrors `watcher_web::start_web_watcher` but
/// dispatches `SupervisorCmd::AutoRestart` (not `Rebuild`) on a larger debounce
/// — `AutoRestart`, not the operator-explicit `Restart`, so the mt#3048
/// turn-active gate applies (see this module's top-of-file doc comment).
/// `web/**` events are filtered out (mt#2297 owns them), so a frontend edit
/// never triggers a backend restart. Hold the returned `BackendWatcher` alive for
/// the watch to persist.
pub(crate) fn start_backend_watcher(app: &AppHandle, repo_root: &Path) -> Option<BackendWatcher> {
    let tx = app.try_state::<SupervisorHandle>()?.0.clone();
    watch_backend_tree(repo_root, move |change| {
        // Addressed to the cockpit entry: this watcher watches the
        // COCKPIT's backend source tree (mt#3815).
        let _ = tx.send(SupervisorCmd::AutoRestart(DaemonId::Cockpit, change));
    })
}

/// The watch behind [`start_backend_watcher`], with the restart request left to
/// the caller so it can be tested without an `AppHandle`. `on_change` runs once
/// per debounced batch that holds at least one relevant change. The debounce is
/// per file, so files written together can arrive in several batches; the
/// supervisor makes one restart of them (mt#5979).
fn watch_backend_tree(
    repo_root: &Path,
    on_change: impl Fn(SourceChange) + Send + 'static,
) -> Option<BackendWatcher> {
    // `packages/` itself is watched, not each `packages/*/src` (mt#5789): a list
    // of packages read here would miss every one added while the tray runs.
    // The narrowing to `src/` happens per event instead.
    let watch_roots = [
        daemon_source_tree(repo_root),
        repo_root.join(WORKSPACE_PACKAGES_DIR),
    ];
    let checkout = repo_root.to_path_buf();
    let revisions = Baseline::read(&checkout);
    let has_git = matches!(revisions, Baseline::Checkout(_));
    let (stop, rx) = std::sync::mpsc::channel();
    let native = stop.clone();
    let repo_root = repo_root.to_path_buf();
    let mut debouncer = new_debouncer(RESTART_DEBOUNCE, move |res: DebounceEventResult| {
        let mut events = match res {
            Ok(events) => events,
            Err(err) => {
                eprintln!("Backend notifier error: {err}");
                return;
            }
        };
        events.retain(|e| is_relevant_watched_path(&repo_root, &e.path));
        if events.is_empty() {
            return;
        }
        // `Any` means the file has been quiet for the whole debounce time. The
        // other kind is still being written.
        let now = Instant::now();
        let quiet = events.iter().all(|e| e.kind == DebouncedEventKind::Any);
        let quiet_since = now.checked_sub(RESTART_DEBOUNCE).filter(|_| quiet);
        let _ = native.send(Some(SourceChange {
            changed_by: quiet_since.unwrap_or(now),
            files: events
                .iter()
                .map(|e| e.path.strip_prefix(&repo_root).unwrap_or(&e.path))
                .map(|path| path.display().to_string())
                .collect(),
            commit: has_git
                .then(|| head(&repo_root).ok())
                .flatten()
                .map(|hash| hash[..9].to_owned()),
        }));
    })
    .ok()?;
    // Every root is watched by the SAME debouncer, so a burst spanning two of
    // them coalesces into one restart rather than one per root.
    //
    // Partial failure degrades rather than failing closed (mt#4230, PR #3083 R1).
    // `.ok()?` inside this loop would abort the whole function on ONE bad root,
    // dropping the debouncer and with it EVERY watch — so an unreadable
    // `packages/` would silently disable auto-restart for `src/` too.
    // Watching some roots strictly beats watching none; the count is returned to
    // the caller's decision below.
    let watched = watch_roots
        .iter()
        .filter(|root| {
            debouncer
                .watcher()
                .watch(root, RecursiveMode::Recursive)
                .is_ok()
        })
        .count();

    // Zero successful watches means the debouncer would sit inert forever, which
    // is indistinguishable from "no changes are happening" — report it as the
    // absence it is, so the caller's `Option` still carries a truthful signal.
    if watched == 0 {
        return None;
    }
    let worker = std::thread::Builder::new()
        .name("backend-revisions".into())
        .spawn(move || reconcile(checkout, revisions, rx, on_change))
        .map_err(|err| eprintln!("Cannot start backend watcher: {err}"))
        .ok()?;
    Some(BackendWatcher {
        _native: debouncer,
        stop,
        worker: Some(worker),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn failed_diff_retries_from_last_good_revision_and_keeps_first_sighting() {
        let now = Instant::now();
        let mut revisions = Revisions::new(Some("old".into()));
        assert!(revisions
            .poll("new", now, |_, _| Err("read failed".into()))
            .is_err());
        let change = revisions
            .poll("new", now + REVISION_INTERVAL, |from, to| {
                assert_eq!((from, to), ("old", "new"));
                Ok(
                    b"src/deleted.ts\0src/cockpit/web/renamed.ts\0packages/p/src/a\nb.ts\0"
                        .to_vec(),
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(change.changed_by, now);
        assert_eq!(change.commit.as_deref(), Some("new"));
        assert_eq!(
            change.files.into_iter().collect::<Vec<_>>(),
            ["packages/p/src/a\nb.ts", "src/deleted.ts"]
        );
        assert!(revisions
            .poll("new", now, |_, _| panic!("equal HEAD"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn first_read_and_web_only_changes_advance_without_a_restart() {
        let now = Instant::now();
        let mut revisions = Revisions::new(None);
        assert!(revisions
            .poll("old", now, |_, _| panic!("no baseline"))
            .unwrap()
            .is_none());
        assert!(revisions
            .poll("web", now, |_, _| Ok(b"src/web/a.ts\0".to_vec()))
            .unwrap()
            .is_none());
        assert!(revisions
            .poll("web", now, |_, _| panic!("equal HEAD"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn both_delivery_orders_preserve_later_edits_and_deletions() {
        for native_first in [true, false] {
            let mut seen = Deliveries::default();
            let file = "src/a.ts";
            let first = Some((1, 2, 3, 4));
            assert!(seen.accept(file, first, native_first));
            assert!(!seen.accept(file, first, !native_first));
            assert!(seen.accept(file, Some((1, 2, 3, 5)), true));
            assert!(seen.accept(file, None, false));
            assert!(!seen.accept(file, None, true));
        }
    }

    #[test]
    fn source_snapshot_reports_additions_edits_and_removals_once() {
        let mut before = Snapshot::from([
            ("src/removed.ts".to_owned(), (1, 2, 3, 4)),
            ("src/edit.ts".to_owned(), (2, 2, 3, 4)),
        ]);
        let after = Snapshot::from([
            ("src/new.ts".to_owned(), (3, 2, 3, 4)),
            ("src/edit.ts".to_owned(), (2, 2, 3, 5)),
        ]);
        let now = Instant::now();
        let change = compare_snapshot(&mut before, after.clone(), now).unwrap();
        assert_eq!(
            change.files.into_iter().collect::<Vec<_>>(),
            ["src/edit.ts", "src/new.ts", "src/removed.ts"]
        );
        assert!(compare_snapshot(&mut before, after, now).is_none());
    }

    #[test]
    fn nested_source_install_never_uses_the_parent_revision() {
        let baseline = Baseline::select(false, || panic!("no local .git"), || Ok(Snapshot::new()));
        assert!(matches!(baseline, Baseline::Source(Some(_))));
    }

    #[test]
    fn broken_local_git_read_does_not_walk_the_source_tree() {
        let baseline = Baseline::select(true, || Err("unavailable".into()), || panic!("no scan"));
        assert!(matches!(
            baseline,
            Baseline::Checkout(Revisions { baseline: None, .. })
        ));
    }

    #[test]
    fn incomplete_snapshot_is_not_a_removal() {
        let files = Snapshot::from([("src/module.ts".to_owned(), (1, 2, 3, 4))]);
        let mut previous = Some(files.clone());
        let failed = Err(std::io::Error::other("incomplete"));
        assert!(poll_source(&mut previous, failed, Instant::now()).is_err());
        assert_eq!(previous, Some(files));
        let removed = poll_source(&mut previous, Ok(Snapshot::new()), Instant::now())
            .unwrap()
            .unwrap();
        assert_eq!(
            removed.files.into_iter().collect::<Vec<_>>(),
            ["src/module.ts"]
        );
    }

    fn touch(path: &Path, mtime: SystemTime) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        File::create(path).expect("create");
        // Set mtime via `filetime` (a dev-dependency) for deterministic,
        // toolchain-version-independent control of the freshness comparison.
        filetime::set_file_mtime(path, filetime::FileTime::from_system_time(mtime))
            .expect("set mtime");
    }

    fn tmp(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mt2297-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn backend_roots_include_the_daemons_real_import_closure() {
        // mt#4230: the daemon runs `bun run src/cli.ts`, so a `packages/**`
        // change invalidates it exactly as a `src/cockpit` change does.
        // mt#5060: and so does a change anywhere else under `src/` — the root
        // is the entry point's tree, not the cockpit subdirectory.
        let repo = tmp("roots-full");
        for d in ["src/cockpit", "packages/domain/src", "packages/shared/src"] {
            std::fs::create_dir_all(repo.join(d)).expect("mkdir");
        }

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(roots.len(), 3, "all three roots present: {roots:?}");
        assert!(roots.contains(&repo.join("src")));
        assert!(
            !roots.contains(&repo.join("src/cockpit")),
            "the cockpit subdirectory is covered by the `src/` root, not listed beside it: {roots:?}"
        );
        assert!(roots.contains(&repo.join("packages/domain/src")));
        assert!(roots.contains(&repo.join("packages/shared/src")));
    }

    #[test]
    fn backend_roots_cover_a_src_subdirectory_nobody_named_in_code() {
        // mt#5060: the originating gap was `src/generated` (and `src/adapters`,
        // `src/domain`, …) — 322 of the daemon's 465 `src/` closure files sat
        // outside the `src/cockpit` root. A tree root covers a subdirectory
        // that appears nowhere in this crate, so the watched set never needs
        // editing when the daemon starts importing from a new one.
        let repo = tmp("roots-src-tree");
        let base = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let newer = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000);
        touch(&repo.join("src/cockpit/server.ts"), base);
        touch(&repo.join("src/zzz-future/module.ts"), newer);

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(
            newest_backend_mtime_across(&roots),
            Some(newer),
            "a module under an unnamed `src/` subdirectory counts: {roots:?}"
        );
    }

    #[test]
    fn newest_mtime_across_sees_a_generated_json_only_change() {
        // The file that motivated mt#5060, as a unit test: only
        // `src/generated/interceptor-catalog.json` is new. Two independent
        // predicates used to drop it — the root (`src/cockpit` did not contain
        // it) and the module class (`.ts`-only rejected it). Both are fixed;
        // this walk exercises them together, the negative control below pins
        // the root half, and `is_relevant_backend_change_filters_web_test_and_nonts`
        // pins the module-class half on its own.
        let repo = tmp("across-generated-json");
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let new = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000);
        touch(&repo.join("src/cockpit/server.ts"), old);
        touch(&repo.join("src/generated/interceptor-catalog.json"), new);

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(newest_backend_mtime_across(&roots), Some(new));
        // Negative control on the ROOT half: the single `src/cockpit` walk this
        // change replaces cannot see the newer file at all.
        assert_eq!(newest_backend_mtime(&cockpit_backend_src(&repo)), Some(old));
    }

    #[test]
    fn backend_roots_discover_a_package_nobody_named_in_code() {
        // R2: the watched set must not need editing when a package is added —
        // a hardcoded list is the same drift this task exists to fix, one level
        // up. `zzz-future` appears nowhere in this crate.
        let repo = tmp("roots-discovery");
        for d in ["src/cockpit", "packages/zzz-future/src"] {
            std::fs::create_dir_all(repo.join(d)).expect("mkdir");
        }

        let roots = cockpit_backend_roots(&repo);

        assert!(
            roots.contains(&repo.join("packages/zzz-future/src")),
            "discovered roots: {roots:?}"
        );
    }

    #[test]
    fn backend_roots_skip_a_package_with_no_src_dir() {
        // A package directory that is not a source tree (no `src/`) contributes
        // nothing — discovery must not watch a path that does not exist.
        let repo = tmp("roots-nosrc");
        std::fs::create_dir_all(repo.join("src/cockpit")).expect("mkdir");
        std::fs::create_dir_all(repo.join("packages/docs-only")).expect("mkdir");

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(roots, vec![repo.join("src")]);
    }

    #[test]
    fn newest_mtime_across_ignores_test_adjacent_dirs_under_packages() {
        // R1 BLOCKING: the exclusion list was written for `src/cockpit`, which
        // has no fixture/mock dirs. `packages/*/src` has four, and a non-test
        // module inside one would restart the daemon on every edit.
        let repo = tmp("across-fixtures");
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let new = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000);
        touch(&repo.join("src/cockpit/server.ts"), old);
        touch(
            &repo.join("packages/domain/src/transcripts/__fixtures__/sample.ts"),
            new,
        );
        touch(&repo.join("packages/domain/src/tests/__mocks__/db.ts"), new);
        touch(&repo.join("packages/domain/src/repo/fixtures/seed.ts"), new);
        touch(
            &repo.join("packages/domain/src/detectors/__tests__/helper.ts"),
            new,
        );
        touch(&repo.join("packages/domain/src/parser.spec.ts"), new);

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(
            newest_backend_mtime_across(&roots),
            Some(old),
            "every changed file is test-adjacent and must not count"
        );
    }

    #[test]
    fn backend_roots_degrade_when_packages_are_absent() {
        // A packaged or partial checkout watches the entry tree alone rather
        // than a `packages/` path that does not exist.
        let repo = tmp("roots-partial");
        std::fs::create_dir_all(repo.join("src/cockpit")).expect("mkdir");

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(roots, vec![repo.join("src")]);
    }

    #[test]
    fn newest_mtime_across_sees_a_packages_only_change() {
        // The originating incident, as a unit test: the cockpit tree is OLD and
        // only `packages/domain/src` is new. Walking `src/cockpit` alone — the
        // pre-mt#4230 behavior — reports the old mtime and the daemon is judged
        // fresh while serving stale code.
        let repo = tmp("across");
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let new = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000);
        touch(&repo.join("src/cockpit/server.ts"), old);
        touch(&repo.join("packages/domain/src/tasks.ts"), new);

        let roots = cockpit_backend_roots(&repo);

        // Negative control: the single-root walk this change replaces cannot
        // see the newer file at all.
        assert_eq!(newest_backend_mtime(&cockpit_backend_src(&repo)), Some(old));
        // The widened walk does.
        assert_eq!(newest_backend_mtime_across(&roots), Some(new));
    }

    #[test]
    fn newest_mtime_across_applies_the_relevance_filter_in_every_root() {
        // The excludes are not `src/cockpit`-specific — a test file or a
        // `node_modules` entry under a packages root must not count either,
        // or widening the roots would restart the daemon on every test edit.
        let repo = tmp("across-filter");
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let new = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000);
        touch(&repo.join("src/cockpit/server.ts"), old);
        touch(&repo.join("packages/domain/src/tasks.test.ts"), new);
        touch(
            &repo.join("packages/domain/src/node_modules/dep/index.ts"),
            new,
        );
        touch(&repo.join("packages/domain/src/README.md"), new);

        let roots = cockpit_backend_roots(&repo);

        assert_eq!(
            newest_backend_mtime_across(&roots),
            Some(old),
            "only irrelevant files changed under the packages root"
        );
    }

    #[test]
    fn is_relevant_backend_change_filters_web_test_and_nonts() {
        // Real server-side .ts edits trigger a restart.
        assert!(is_relevant_backend_change(Path::new("server.ts")));
        assert!(is_relevant_backend_change(Path::new("widget-registry.ts")));
        assert!(is_relevant_backend_change(Path::new("widgets/agents.ts")));
        assert!(is_relevant_backend_change(Path::new("config.ts")));
        // web/** is mt#2297's territory — must NOT restart the daemon (test 6).
        assert!(!is_relevant_backend_change(Path::new("web/App.tsx")));
        assert!(!is_relevant_backend_change(Path::new(
            "web/dist/index.html"
        )));
        // deps/git internals excluded.
        assert!(!is_relevant_backend_change(Path::new(
            "node_modules/x/y.ts"
        )));
        assert!(!is_relevant_backend_change(Path::new(".git/HEAD")));
        // non-module, test files, and editor temp files excluded.
        assert!(!is_relevant_backend_change(Path::new("README.md")));
        assert!(!is_relevant_backend_change(Path::new("server.test.ts")));
        assert!(!is_relevant_backend_change(Path::new(
            "widgets/.agents.ts.swp"
        )));
        // mt#5060: paths are now `src/`-relative, so the cockpit's own modules
        // arrive under a `cockpit/` prefix and its frontend under
        // `cockpit/web/` — the `web` exclusion must still catch the latter
        // when it is NOT the first component (test 6 under the wider root).
        assert!(is_relevant_backend_change(Path::new("cockpit/server.ts")));
        assert!(is_relevant_backend_change(Path::new(
            "adapters/shared/commands/calibration.ts"
        )));
        assert!(!is_relevant_backend_change(Path::new(
            "cockpit/web/App.tsx"
        )));
        assert!(!is_relevant_backend_change(Path::new(
            "cockpit/web/lib/entity-codec.ts"
        )));
        // mt#5060: `.json` is a module class — bun resolves a JSON import at
        // process start — and the two generated artifacts the daemon imports
        // are the only `.json` under `src/` outside excluded dirs. A `.json`
        // under an excluded dir stays excluded by the directory rule.
        assert!(is_relevant_backend_change(Path::new(
            "generated/interceptor-catalog.json"
        )));
        assert!(is_relevant_backend_change(Path::new(
            "generated/completion-manifest.json"
        )));
        assert!(!is_relevant_backend_change(Path::new(
            "__fixtures__/sample.json"
        )));
        assert!(!is_relevant_backend_change(Path::new(
            "cockpit/web/package.json"
        )));
        // A JSON file named by the test-suffix convention is a test artifact,
        // not a module (PR #3717 R1).
        assert!(!is_relevant_backend_change(Path::new(
            "adapters/fixture.test.json"
        )));
        assert!(!is_relevant_backend_change(Path::new(
            "adapters/fixture.spec.json"
        )));
        // .mts/.cts modules trigger; their test variants don't (reviewer R1 NB1).
        assert!(is_relevant_backend_change(Path::new("server.mts")));
        assert!(is_relevant_backend_change(Path::new("server.cts")));
        assert!(!is_relevant_backend_change(Path::new("server.test.mts")));
        assert!(!is_relevant_backend_change(Path::new("server.test.cts")));
    }

    #[test]
    fn newest_backend_mtime_ignores_web_test_and_excluded() {
        let dir = tmp("backend");
        let base = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000);
        touch(&dir.join("server.ts"), base);
        touch(
            &dir.join("widgets/agents.ts"),
            base + Duration::from_secs(10),
        );
        // Newer files that must NOT count: web/** (mt#2297), test files, deps.
        touch(&dir.join("web/App.tsx"), base + Duration::from_secs(100));
        touch(&dir.join("server.test.ts"), base + Duration::from_secs(100));
        touch(
            &dir.join("node_modules/x.ts"),
            base + Duration::from_secs(100),
        );
        assert_eq!(
            newest_backend_mtime(&dir),
            Some(base + Duration::from_secs(10))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // -----------------------------------------------------------------------
    // mt#5789 — the live watch, against the real filesystem notifier.
    // -----------------------------------------------------------------------

    /// A scratch checkout with one existing package, and a running watch that
    /// reports each restart request on the returned channel.
    fn watched_repo(
        label: &str,
    ) -> (
        PathBuf,
        std::sync::mpsc::Receiver<SourceChange>,
        BackendWatcher,
    ) {
        let repo = tmp(label);
        std::fs::create_dir_all(repo.join("src/cockpit")).expect("mkdir");
        std::fs::create_dir_all(repo.join("packages/domain/src")).expect("mkdir");
        // The notifier reports resolved paths (`/private/var/…` on macOS).
        let repo = repo.canonicalize().expect("canonicalize");
        let (tx, rx) = std::sync::mpsc::channel();
        let watcher = watch_backend_tree(&repo, move |change| {
            let _ = tx.send(change);
        })
        .expect("watcher");
        (repo, rx, watcher)
    }

    fn write_module(path: &Path) {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, "export {};\n").expect("write");
    }

    #[test]
    fn a_package_created_after_the_watcher_starts_is_watched() {
        let (repo, rx, watcher) = watched_repo("watch-new-package");

        let before = Instant::now();
        write_module(&repo.join("packages/zzz-new/src/module.ts"));

        let requested = rx.recv_timeout(RESTART_DEBOUNCE * 5);
        drop(watcher);
        let _ = std::fs::remove_dir_all(&repo);
        let change = requested.expect("no restart request for the new package");
        assert_eq!(
            change.files.into_iter().collect::<Vec<_>>(),
            ["packages/zzz-new/src/module.ts"]
        );
        // The time of the change, not of the report two seconds later: a daemon
        // started in between has the file.
        assert!(change.changed_by > before);
        assert!(change.changed_by <= Instant::now() - RESTART_DEBOUNCE);
    }

    #[test]
    fn many_new_packages_do_not_restart_the_daemon_in_a_loop() {
        // An update of the checkout can add many folders at once. Folders and
        // files outside `src/` ask for nothing; source added together is
        // coalesced by the debounce, and the requests then stop.
        const PACKAGES: usize = 20;
        let (repo, rx, watcher) = watched_repo("watch-many-packages");
        let package = |i: usize| repo.join(format!("packages/zzz-{i}"));

        for i in 0..PACKAGES {
            std::fs::create_dir_all(package(i).join("src")).expect("mkdir");
            write_module(&package(i).join("index.ts"));
            write_module(&package(i).join("node_modules/dep/src/index.ts"));
        }
        let without_source = rx.recv_timeout(RESTART_DEBOUNCE * 3);

        for i in 0..PACKAGES {
            write_module(&package(i).join("src/module.ts"));
        }
        let mut requests = 0;
        while rx.recv_timeout(RESTART_DEBOUNCE * 3).is_ok() {
            requests += 1;
            if requests > PACKAGES {
                break;
            }
        }
        drop(watcher);
        let _ = std::fs::remove_dir_all(&repo);

        assert!(without_source.is_err(), "no source changed yet");
        assert!(
            (1..=3).contains(&requests),
            "{PACKAGES} new packages asked for {requests} restarts"
        );
    }

    // -----------------------------------------------------------------------
    // mt#3048 — turn-active signal parsing (pure logic; no live HTTP fetch).
    // -----------------------------------------------------------------------

    #[test]
    fn parse_turn_active_body_true_when_active_is_true() {
        let json: serde_json::Value = serde_json::json!({
            "active": true,
            "activeSessionIds": ["a-1"],
        });
        assert!(parse_turn_active_body(&json));
    }

    #[test]
    fn parse_turn_active_body_false_when_active_is_false() {
        let json: serde_json::Value = serde_json::json!({
            "active": false,
            "activeSessionIds": [],
        });
        assert!(!parse_turn_active_body(&json));
    }

    #[test]
    fn parse_turn_active_body_fails_open_when_active_is_missing() {
        // Malformed/older/mismatched response shape — never crash, never
        // block the watcher: treat as "not active".
        let json: serde_json::Value = serde_json::json!({ "activeSessionIds": [] });
        assert!(!parse_turn_active_body(&json));
    }

    #[test]
    fn parse_turn_active_body_fails_open_when_active_is_the_wrong_type() {
        let json: serde_json::Value = serde_json::json!({ "active": "yes" });
        assert!(!parse_turn_active_body(&json));
    }

    #[test]
    fn parse_turn_active_body_fails_open_on_a_non_object_body() {
        let json: serde_json::Value = serde_json::json!([1, 2, 3]);
        assert!(!parse_turn_active_body(&json));
    }
}
