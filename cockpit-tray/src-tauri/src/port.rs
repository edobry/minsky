// Cockpit port resolution for the tray (mt#3988).
//
// ## Why this module exists
//
// The tray and the cockpit daemon have to agree on one number. Before this
// module they did not share a source: `supervisor.rs` pinned `DAEMON_PORT` and
// `HEALTH_URL` to 3737, `menu.rs` pinned `COCKPIT_URL` and a SECOND port
// constant for the same-origin check (with a hand-maintained "must stay in
// sync" comment between them), and `watcher_backend.rs` pinned a third URL. A
// daemon on any other port was therefore invisible to the tray: not adopted,
// not driven by Start/Stop/Restart, and liable to have a second daemon spawned
// beside it. That is the 2026-06-04 incident — a manual daemon on `:4317`
// alongside a tray-spawned one on `:3737`, with the browser reading the stale
// one.
//
// The fix is not "replace a constant with a variable" but "resolve the port
// ONCE and derive every consumer from it", which is why the same-origin check
// now reads the same value the URL is built from instead of a copy of it.
//
// ## Where the value comes from
//
// The tray runs `config get cockpit.port` once at startup. This returns the
// configured value. The tray mirrors the daemon's fallback in
// `src/commands/cockpit/port.ts` when that lookup supplies no usable port.
//
// It asks through the SAME `(bun, repo_root)` pair `spawn_daemon` uses, not
// through whatever `minsky` happens to be on PATH. Those are not
// interchangeable: on the development machine this was written on, the `minsky`
// bin symlinks into a globally-installed copy while `resolve_repo_root` can
// prefer the launchd plist's `WorkingDirectory`, so the two can be different
// checkouts at different versions. Asking the tree we are about to spawn the
// daemon FROM is what makes "the tray and the daemon cannot disagree" true by
// construction rather than by coincidence.
//
// ## Failure is expected, and falls back rather than crashing
//
// A missing cockpit section or a tree that predates `cockpit.port` yields
// `Error: Configuration path 'cockpit.port' not found` — **on stdout, with exit
// code 0**. So this module parses the output and never consults the exit
// status: a lookup is successful only when it yields a number in port range.
// Anything else (old tree, no repo root, no bun, a hung CLI) falls back to
// 3737, which is exactly the behavior every one of the constants above had.

use std::path::PathBuf;
use std::process::Command;
use std::sync::mpsc;
use std::sync::OnceLock;
use std::time::Duration;

use crate::supervisor::{resolve_program, resolve_repo_root};

/// The port used when configuration supplies none. Mirrors
/// `DEFAULT_COCKPIT_PORT` in `src/commands/cockpit/port.ts`; the two are the
/// same fallback expressed on each side of the process boundary.
pub(crate) const DEFAULT_COCKPIT_PORT: u16 = 3737;

/// Ceiling on the startup config lookup. The measured cost is ~1.1s (bun
/// startup dominates), paid once on the setup thread before the tray icon
/// appears — see `init`. The timeout exists so a wedged CLI degrades to the
/// default instead of wedging tray launch with it.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

/// The lookup the tray runs against the daemon's own tree. A named constant so
/// the live test below exercises the SAME invocation production uses rather
/// than a copy that can drift from it.
const CONFIG_GET_ARGS: [&str; 5] = ["run", "src/cli.ts", "config", "get", "cockpit.port"];

/// The resolved port, written once by `init`.
static RESOLVED_PORT: OnceLock<u16> = OnceLock::new();

/// Resolve the cockpit port from configuration and publish it process-wide.
///
/// Called once, early in Tauri's `setup`, BEFORE `menu::build` and
/// `supervisor::spawn` — every consumer downstream reads `cockpit_port()`, so
/// resolving first is what removes the window in which a menu click could open
/// a window on one port while the supervisor probes another. It is deliberately
/// synchronous for that reason: ~1.1s of launch latency buys the guarantee that
/// no consumer can ever observe a pre-resolution value.
///
/// Idempotent: a second call leaves the first answer in place.
pub(crate) fn init(path: &str) -> u16 {
    let resolved = effective_port(config_output(path).as_deref());
    // Fails only if something already initialized it; the winner stands either
    // way, and `cockpit_port()` below reports whichever that was.
    let _ = RESOLVED_PORT.set(resolved);
    let port = cockpit_port();
    tray_info!("supervising cockpit on port {port}");
    port
}

/// The resolved cockpit port.
///
/// Falls back to the default when `init` has not run (unit tests, and any
/// startup path that reaches a consumer before setup). That fallback is the
/// pre-mt#3988 behavior, so the degraded case is never worse than what the
/// constants did.
pub(crate) fn cockpit_port() -> u16 {
    RESOLVED_PORT.get().copied().unwrap_or(DEFAULT_COCKPIT_PORT)
}

/// Read the raw configuration from the tree the daemon is spawned from.
fn config_output(path: &str) -> Option<String> {
    let repo_root = resolve_repo_root(path)?;
    let bun = resolve_program("bun", path)?;
    let lookup = start_lookup(Command::new(bun), repo_root, path);
    read_startup_lookup(|timeout| lookup.recv_timeout(timeout))
}

fn effective_port(output: Option<&str>) -> u16 {
    let Some(out) = output else {
        return DEFAULT_COCKPIT_PORT;
    };
    parse_port_output(out).unwrap_or_else(|| {
        tray_warn!(
            "could not read cockpit.port from configuration \
             (output: {:?}) — falling back to {DEFAULT_COCKPIT_PORT}",
            out.trim()
        );
        DEFAULT_COCKPIT_PORT
    })
}

type CommandOutput = std::io::Result<std::process::Output>;
type Lookup = mpsc::Receiver<CommandOutput>;
type LookupResult = Result<CommandOutput, mpsc::RecvTimeoutError>;

/// The worker sends its result after the child exits. Startup can stop waiting
/// at the deadline, but the live test needs to know when HOME is safe to remove.
fn start_lookup(mut command: Command, repo_root: PathBuf, path: &str) -> Lookup {
    command
        .args(CONFIG_GET_ARGS)
        .current_dir(repo_root)
        .env("PATH", path);
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let out = command.output();
        // A closed receiver means we already timed out; nothing to do.
        let _ = tx.send(out);
    });
    rx
}

/// Startup bounds the wait even when the CLI is slow to launch.
fn read_startup_lookup(receive: impl FnOnce(Duration) -> LookupResult) -> Option<String> {
    read_lookup(RESOLVE_TIMEOUT, receive)
}

fn read_lookup(
    timeout: Duration,
    receive: impl FnOnce(Duration) -> LookupResult,
) -> Option<String> {
    match receive(timeout) {
        Ok(Ok(out)) => Some(String::from_utf8_lossy(&out.stdout).into_owned()),
        Ok(Err(e)) => {
            tray_warn!("could not run the cockpit.port config lookup: {e}");
            None
        }
        Err(_) => {
            tray_warn!(
                "cockpit.port config lookup did not answer within {}s — \
                 falling back to {DEFAULT_COCKPIT_PORT}",
                timeout.as_secs()
            );
            None
        }
    }
}

/// Parse `config get cockpit.port`'s stdout into a port. Pure.
///
/// The whole trimmed output must parse — deliberately, because the failure this
/// guards is not a malformed number but a tree that answers
/// `Error: Configuration path 'cockpit.port' not found` with exit code 0. Exit
/// status carries no signal here, so the output has to.
///
/// Accepts a quoted scalar (`"4317"`) as well as a bare one: which of the two a
/// config reader emits is a formatting decision on the other side of the
/// process boundary, and neither form is ambiguous.
fn parse_port_output(out: &str) -> Option<u16> {
    let trimmed = out.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(trimmed);
    // `u16` gives the upper bound (65535) for free; 0 is not a port a daemon
    // can be reached on, so it is rejected rather than passed through.
    match unquoted.parse::<u16>() {
        Ok(0) | Err(_) => None,
        Ok(port) => Some(port),
    }
}

// ---------------------------------------------------------------------------
// URL builders.
//
// Every cockpit URL in the tray is built here, from an explicit port, so that
// (a) there is one host convention rather than three literals, and (b) each one
// is unit-testable at a non-default port without touching the process-wide
// `RESOLVED_PORT`.
// ---------------------------------------------------------------------------

/// The cockpit origin: what the webview loads and what "Open Cockpit" opens.
pub(crate) fn cockpit_url(port: u16) -> String {
    format!("http://localhost:{port}")
}

// The cockpit's health URL used to be built here, as `health_url(port)`. It
// moved out in mt#3815: the supervisor now probes N daemons, each with its own
// health PATH carried on its registry entry, so the URL is composed generically
// by `daemon_core::probe_health` from `(port, health_path)`. Keeping a
// cockpit-specific builder beside that would be a second way to spell the same
// URL — which is the exact duplication mt#3988 removed from this module.

/// The mt#3048 "is any driven session mid-turn" endpoint the backend watcher
/// consults before an auto-restart.
pub(crate) fn turn_active_url(port: u16) -> String {
    format!("{}/api/driven-session/turn-active", cockpit_url(port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_bare_port() {
        assert_eq!(parse_port_output("3737\n"), Some(3737));
        assert_eq!(parse_port_output("  4317  \n"), Some(4317));
    }

    #[test]
    fn parses_a_quoted_port() {
        assert_eq!(parse_port_output("\"4317\"\n"), Some(4317));
    }

    const MISSING_PORT: &str = "Error: Configuration path 'cockpit.port' not found";

    /// A missing key is reported on stdout even when the CLI exits successfully.
    #[test]
    fn rejects_the_key_not_found_message() {
        assert_eq!(parse_port_output(&format!("{MISSING_PORT}\n")), None);
    }

    #[test]
    fn tray_uses_the_default_only_when_the_lookup_supplies_no_port() {
        assert_eq!(effective_port(None), 3737);
        assert_eq!(effective_port(Some(MISSING_PORT)), 3737);
        assert_eq!(effective_port(Some("4317\n")), 4317);
    }

    #[test]
    fn startup_falls_back_to_3737_after_a_five_second_lookup_timeout() {
        let mut requested = None;
        let output = read_startup_lookup(|timeout| {
            requested = Some(timeout);
            Err(mpsc::RecvTimeoutError::Timeout)
        });

        assert_eq!(requested, Some(Duration::from_secs(5)));
        assert_eq!(output, None);
        assert_eq!(effective_port(output.as_deref()), 3737);
    }

    #[test]
    fn rejects_empty_and_out_of_range_output() {
        assert_eq!(parse_port_output(""), None);
        assert_eq!(parse_port_output("   \n"), None);
        assert_eq!(parse_port_output("0\n"), None, "0 is not a reachable port");
        assert_eq!(parse_port_output("65536\n"), None, "above the u16 ceiling");
        assert_eq!(parse_port_output("-1\n"), None);
        assert_eq!(parse_port_output("4317 is the port\n"), None);
    }

    #[test]
    fn urls_follow_the_port_they_are_given() {
        assert_eq!(cockpit_url(4317), "http://localhost:4317");
        assert_eq!(
            turn_active_url(4317),
            "http://localhost:4317/api/driven-session/turn-active"
        );
    }

    /// The default-port renderings are pinned because they are what every
    /// replaced constant spelled out literally — this is the "nothing changed
    /// when nothing is configured" half of the change.
    #[test]
    fn urls_at_the_default_port_match_the_replaced_constants() {
        assert_eq!(cockpit_url(DEFAULT_COCKPIT_PORT), "http://localhost:3737");
        assert_eq!(
            turn_active_url(DEFAULT_COCKPIT_PORT),
            "http://localhost:3737/api/driven-session/turn-active"
        );
    }

    /// The repo root this crate lives in — the tree whose `src/cli.ts` answers
    /// the live lookup below.
    fn checkout_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent() // cockpit-tray/
            .and_then(|p| p.parent()) // repo root
            .expect("crate must live at <repo>/cockpit-tray/src-tauri")
            .to_path_buf()
    }

    /// Requires Bun and this checkout's CLI dependencies. Run with
    /// `cargo test -- --ignored`. Each child gets its own empty home so the
    /// developer's configuration cannot supply a port or mask a missing key.
    #[test]
    #[ignore = "live: runs `bun run src/cli.ts config get` against this checkout"]
    fn resolves_the_port_from_a_live_config_lookup() {
        // This test checks the CLI response even on a busy host. The regular
        // startup test covers the shorter deadline without waiting on a process.
        const LIVE_LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);

        let path = crate::supervisor::path_env();
        let bun = resolve_program("bun", &path).expect("bun must be on PATH for the live test");
        let lookup = |case: &str, config: Option<&str>, port: Option<&str>| {
            let home =
                std::env::temp_dir().join(format!("tray-port-{}-{case}", std::process::id()));
            std::fs::create_dir(&home).expect("create a fresh test home");
            if let Some(json) = config {
                let dir = home.join(".config/minsky");
                std::fs::create_dir_all(&dir).expect("create user config directory");
                std::fs::write(dir.join("config.json"), json).expect("write user config");
            }
            let mut command = Command::new(&bun);
            command.env_clear().env("HOME", &home);
            if let Some(value) = port {
                command.env("MINSKY_COCKPIT_PORT", value);
            }
            let result = start_lookup(command, checkout_root(), &path);
            let output = read_lookup(LIVE_LOOKUP_TIMEOUT, |timeout| result.recv_timeout(timeout));
            // The CLI may still be writing under HOME. Give it the existing
            // five seconds for cleanup only and discard any late answer.
            if output.is_none()
                && matches!(
                    result.recv_timeout(RESOLVE_TIMEOUT),
                    Err(mpsc::RecvTimeoutError::Timeout)
                )
            {
                panic!("{case} lookup still running after timeout, retaining {home:?}");
            }
            std::fs::remove_dir_all(home).expect("remove the test home");
            output.unwrap_or_else(|| panic!("{case} lookup must answer within the timeout"))
        };

        let missing = lookup("missing", None, None);
        assert_eq!(missing.trim(), MISSING_PORT);
        assert_eq!(parse_port_output(&missing), None);
        assert_eq!(effective_port(Some(&missing)), 3737);

        let section = lookup("section", Some(r#"{"cockpit":{}}"#), None);
        assert_eq!(parse_port_output(&section), Some(DEFAULT_COCKPIT_PORT));
        assert_eq!(effective_port(Some(&section)), 3737);

        let overridden = lookup("override", None, Some("4317"));
        assert_eq!(overridden.trim(), "4317");
        assert_eq!(parse_port_output(&overridden), Some(4317));
        assert_eq!(effective_port(Some(&overridden)), 4317);
    }

    /// `cockpit_port()` must be usable before `init` — unit tests and any early
    /// consumer reach it that way, and the answer has to be the old constant.
    #[test]
    fn falls_back_to_the_default_when_uninitialized() {
        // Not asserting `== DEFAULT` unconditionally: another test in this
        // binary may have initialized the OnceLock first. What must hold is
        // that the accessor answers a usable port either way.
        let port = cockpit_port();
        assert!(port > 0, "cockpit_port() must always answer a usable port");
        if RESOLVED_PORT.get().is_none() {
            assert_eq!(port, DEFAULT_COCKPIT_PORT);
        }
    }
}
