// The tray's own diagnostics sink.
//
// The app normally starts from LaunchServices or as a Login Item, and both hand
// it `/dev/null` for stderr, so anything written there is discarded. Every
// diagnostic in this crate therefore goes through this module, which appends it
// to `~/.local/state/minsky/logs/tray.log` (beside the supervised daemons' own
// logs) and mirrors it to stderr for a `tauri dev` terminal.
//
// One JSON object per line. Every line carries `ts`, `tsMs`, `level`, `target`
// and `msg`. Daemon lifecycle records additionally carry an `event` field and
// typed fields beside it (see [`Event`]); those are a contract read by code
// outside this crate, so a consumer parses lines and filters on `event`, never
// on `msg`. The format is documented in `cockpit-tray/README.md`.
//
// Deliberately not `tauri-plugin-log`: its records are a level, a target and a
// message string with no typed fields, it only exists once the Tauri builder
// has registered it (`port.rs` logs before that), and this file belongs beside
// the daemon logs it is read together with.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::supervisor::source_change;
use serde::Serialize;

/// The log's filename inside the daemon log directory.
pub(crate) const TRAY_LOG: &str = "tray.log";

/// Size at which the log is rotated to `tray.log.1`. One rotated file is kept,
/// so the two together stay under twice this.
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

/// Version of the lifecycle-record fields. Written in the `tray.start` record.
pub(crate) const SCHEMA_VERSION: u32 = 1;

/// `exitClass` for a process the tray stopped itself, where `classify_exit`
/// was never consulted.
pub(crate) const EXIT_CLASS_STOPPED: &str = "stopped";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Level {
    /// A routine state transition.
    Info,
    /// Degraded but handled: a fallback, an alert, an escalation.
    Warn,
    /// An operation failed.
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

/// Why the tray stopped or started a daemon process, as far as it knows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Cause {
    /// Nothing in the tray asked for it: the process ended on its own, or was
    /// ended from outside.
    #[default]
    Unprompted,
    /// The tray's startup bring-up.
    Boot,
    /// The menu's Start.
    OperatorStart,
    /// The menu's Restart.
    OperatorRestart,
    /// The menu's Stop.
    OperatorStop,
    /// The supervisor restoring a daemon after an unprompted exit.
    Respawn,
    /// The backend-source watcher restarting the daemon onto new code.
    SourceChange,
    /// The not-ready watchdog restarting a daemon that cannot serve.
    WatchdogNotReady,
    /// An adopted daemon older than the current source, replaced at bring-up.
    StaleAdoption,
    /// The supervisor taking over a port whose adopted daemon went away.
    Takeover,
    /// The tray quitting.
    Shutdown,
}

impl Cause {
    /// Whether a tray-menu action by the operator is behind this.
    pub(crate) fn is_operator(self) -> bool {
        matches!(
            self,
            Cause::OperatorStart | Cause::OperatorRestart | Cause::OperatorStop
        )
    }
}

/// A machine-readable lifecycle record. Serialized flat into the log line, with
/// the variant name as its `event` field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "event")]
pub(crate) enum Event {
    /// A supervised daemon process ended.
    #[serde(rename = "daemon.exit", rename_all = "camelCase")]
    DaemonExit {
        daemon: &'static str,
        exit_class: &'static str,
        exit_code: Option<i32>,
        cause: Cause,
        operator: bool,
    },
    /// The tray started a daemon process.
    #[serde(rename = "daemon.spawn", rename_all = "camelCase")]
    DaemonSpawn {
        daemon: &'static str,
        pid: u32,
        cause: Cause,
        operator: bool,
    },
    /// A daemon the tray did not spawn came back as a new process.
    #[serde(rename = "daemon.external-restart", rename_all = "camelCase")]
    DaemonExternalRestart {
        daemon: &'static str,
        previous_started_at_ms: u64,
        started_at_ms: u64,
    },
    /// The tray restarts a daemon because the source it runs from changed.
    #[serde(rename = "daemon.source-change", rename_all = "camelCase")]
    DaemonSourceChange {
        daemon: &'static str,
        /// The commit the checkout was on.
        commit: Option<String>,
        file_count: usize,
        /// The first few, relative to the checkout.
        files: Vec<String>,
    },
    /// The tray launched.
    #[serde(rename = "tray.start", rename_all = "camelCase")]
    TrayStart {
        pid: u32,
        version: &'static str,
        schema: u32,
    },
}

#[derive(Serialize)]
struct Line<'a> {
    ts: String,
    #[serde(rename = "tsMs")]
    ts_ms: u64,
    level: Level,
    target: &'a str,
    msg: &'a str,
    #[serde(flatten)]
    event: Option<&'a Event>,
}

/// One log line, without its trailing newline. Pure.
pub(crate) fn render_line(
    ts_ms: u64,
    level: Level,
    target: &str,
    msg: &str,
    event: Option<&Event>,
) -> String {
    serde_json::to_string(&Line {
        ts: rfc3339_utc(ts_ms),
        ts_ms,
        level,
        target,
        msg,
        event,
    })
    // Every field is a string, number, bool or null, so this cannot fail; the
    // fallback keeps a diagnostic from ever panicking the supervisor.
    .unwrap_or_else(|_| {
        format!("{{\"tsMs\":{ts_ms},\"level\":\"error\",\"msg\":\"unserializable log line\"}}")
    })
}

/// Unix epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ`. Pure.
///
/// Hand-rolled (the days-to-civil algorithm from Howard Hinnant's
/// `chrono`-compatible date paper) so a timestamp does not cost a date crate.
pub(crate) fn rfc3339_utc(ts_ms: u64) -> String {
    let ms = ts_ms % 1000;
    let secs = ts_ms / 1000;
    let (h, m, s) = ((secs / 3600) % 24, (secs / 60) % 60, secs % 60);
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

/// An append-only log file that rotates to `<name>.1` at a size limit.
///
/// More than one tray process can have this file open at once: a second launch
/// writes its `tray.start` line before the single-instance guard turns it away.
/// So nothing about the file is cached between writes. Each write checks that
/// its handle is still the file at `path` (reopening if another process rotated
/// it away) and reads the size from disk, and the check, any rotation and the
/// append all happen under one advisory lock shared by every writer.
pub(crate) struct Sink {
    /// `None` writes nowhere (the unit-test default, so tests never touch the
    /// operator's real log).
    path: Option<PathBuf>,
    file: Option<File>,
    max_bytes: u64,
}

/// Whether two metadata records name the same file.
#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(_a: &std::fs::Metadata, _b: &std::fs::Metadata) -> bool {
    true
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

impl Sink {
    pub(crate) fn at(path: Option<PathBuf>, max_bytes: u64) -> Self {
        Self {
            path,
            file: None,
            max_bytes,
        }
    }

    fn open(&mut self, path: &Path) -> Option<()> {
        self.file = Some(
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .ok()?,
        );
        Some(())
    }

    /// Whether the open handle is still the file a reader would find at `path`.
    fn handle_is_current(&self, path: &Path) -> bool {
        let Some(file) = self.file.as_ref() else {
            return false;
        };
        match (file.metadata(), std::fs::metadata(path)) {
            (Ok(ours), Ok(on_disk)) => same_file(&ours, &on_disk),
            _ => false,
        }
    }

    /// Append one line. A failure is dropped: the log must never take the
    /// supervisor down, and the stderr mirror has already been written.
    ///
    /// The whole write runs under an advisory lock on `<name>.lock`: checking
    /// that the handle is current, rotating, and appending. Without that, a
    /// writer could check its handle, lose the CPU while another process
    /// rotated, and append to the rotated file. If the lock cannot be taken the
    /// line is still appended, but the file is never rotated unlocked.
    pub(crate) fn write_line(&mut self, line: &str) {
        let Some(path) = self.path.clone() else {
            return;
        };
        if let Some(dir) = path.parent() {
            if std::fs::create_dir_all(dir).is_err() {
                return;
            }
        }
        let lock = OpenOptions::new()
            .create(true)
            .append(true)
            .open(with_suffix(&path, ".lock"))
            .ok()
            .filter(|lock| lock.lock().is_ok());
        self.write_line_locked(&path, line, lock.is_some());
        // `lock` drops here, releasing it.
    }

    fn write_line_locked(&mut self, path: &Path, line: &str, may_rotate: bool) {
        if !self.handle_is_current(path) && self.open(path).is_none() {
            return;
        }
        let incoming = line.len() as u64 + 1;
        let size = self
            .file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map_or(0, |m| m.len());
        if may_rotate && size > 0 && size + incoming > self.max_bytes {
            let _ = std::fs::rename(path, with_suffix(path, ".1"));
            self.file = None;
            if self.open(path).is_none() {
                return;
            }
        }
        let Some(file) = self.file.as_mut() else {
            return;
        };
        if writeln!(file, "{line}").is_err() {
            // Reopen on the next write rather than keep a handle that fails.
            self.file = None;
        }
    }
}

fn default_path() -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    Some(crate::supervisor::log_dir().join(TRAY_LOG))
}

fn sink() -> &'static Mutex<Sink> {
    static SINK: OnceLock<Mutex<Sink>> = OnceLock::new();
    SINK.get_or_init(|| Mutex::new(Sink::at(default_path(), MAX_LOG_BYTES)))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn emit(level: Level, target: &str, msg: &str, event: Option<&Event>) {
    let target = target
        .strip_prefix("cockpit_tray::")
        .unwrap_or(if target == "cockpit_tray" {
            "main"
        } else {
            target
        });
    // The mirror is for a terminal (`tauri dev`); under a normal launch stderr
    // is /dev/null and this goes nowhere, which is why the file exists.
    let _ = writeln!(std::io::stderr(), "[{}] {target}: {msg}", level.as_str());
    let line = render_line(now_ms(), level, target, msg, event);
    if let Ok(mut sink) = sink().lock() {
        sink.write_line(&line);
    }
}

/// Write a diagnostic. Call through `tray_info!` / `tray_warn!` / `tray_error!`,
/// which supply the calling module as `target`.
pub(crate) fn log(level: Level, target: &str, msg: &str) {
    emit(level, target, msg, None);
}

/// The level and message for a lifecycle record. Pure.
pub(crate) fn describe(event: &Event) -> (Level, String) {
    match event {
        Event::DaemonExit {
            daemon,
            exit_class,
            exit_code,
            cause,
            ..
        } => {
            let level = match *exit_class {
                "crash" | "ceiling-kill" | "conflict" => Level::Warn,
                _ => Level::Info,
            };
            let code = exit_code.map_or("none".to_string(), |c| c.to_string());
            (
                level,
                format!(
                    "{daemon} daemon exited: class {exit_class}, code {code}, cause {}",
                    cause_str(*cause)
                ),
            )
        }
        Event::DaemonSpawn {
            daemon, pid, cause, ..
        } => (
            Level::Info,
            format!("{daemon} daemon spawned: pid {pid}, cause {}", cause_str(*cause)),
        ),
        Event::DaemonExternalRestart {
            daemon,
            previous_started_at_ms,
            started_at_ms,
        } => (
            Level::Warn,
            format!(
                "[watchdog] {daemon} daemon was restarted outside the tray: processStartedAtMs {previous_started_at_ms} → {started_at_ms}"
            ),
        ),
        Event::DaemonSourceChange {
            daemon,
            commit,
            file_count,
            files,
        } => (
            Level::Info,
            format!(
                "{daemon} daemon restarts for a source change: {}",
                source_change::describe(commit.as_deref(), *file_count, files),
            ),
        ),
        Event::TrayStart { pid, version, .. } => (
            Level::Info,
            format!("tray started: pid {pid}, version {version}"),
        ),
    }
}

fn cause_str(cause: Cause) -> String {
    serde_json::to_value(cause)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Write a lifecycle record.
pub(crate) fn event(event: Event) {
    let (level, msg) = describe(&event);
    emit(level, "supervisor", &msg, Some(&event));
}

/// The record for a supervised daemon process that ended.
///
/// `action` is the lifecycle action in progress (the spawn's cause). An exit
/// has a narrower vocabulary than a spawn, so the recorded `cause` is
/// [`exit_cause`] of it, while `operator` still follows the action: a stale
/// daemon replaced because the operator clicked Start is a `stale-adoption`
/// exit that the operator initiated.
pub(crate) fn daemon_exit(
    daemon: &'static str,
    exit_class: &'static str,
    exit_code: Option<i32>,
    action: Cause,
    stale_adoption: bool,
) -> Event {
    Event::DaemonExit {
        daemon,
        exit_class,
        exit_code,
        cause: exit_cause(action, stale_adoption),
        operator: action.is_operator(),
    }
}

/// The cause recorded on a `daemon.exit`, given the action in progress. Pure.
///
/// Always one of the documented exit causes: `unprompted`, `operator-restart`,
/// `operator-stop`, `source-change`, `watchdog-not-ready`, `stale-adoption`,
/// `shutdown`. The spawn-only causes cannot stop a daemon except by replacing a
/// stale adopted one, which is `stale-adoption` whoever began it.
pub(crate) fn exit_cause(action: Cause, stale_adoption: bool) -> Cause {
    if stale_adoption {
        return Cause::StaleAdoption;
    }
    match action {
        Cause::Unprompted
        | Cause::OperatorRestart
        | Cause::OperatorStop
        | Cause::SourceChange
        | Cause::WatchdogNotReady
        | Cause::StaleAdoption
        | Cause::Shutdown => action,
        // Spawn-only causes. None of them stops a daemon outside the
        // stale-adoption path handled above; if one ever does, record it as
        // nobody's request rather than emit a cause no reader expects.
        Cause::Boot | Cause::OperatorStart | Cause::Respawn | Cause::Takeover => Cause::Unprompted,
    }
}

/// The record for a daemon process the tray started.
pub(crate) fn daemon_spawn(daemon: &'static str, pid: u32, cause: Cause) -> Event {
    Event::DaemonSpawn {
        daemon,
        pid,
        cause,
        operator: cause.is_operator(),
    }
}

/// Write the once-per-launch `tray.start` record.
pub(crate) fn mark_started() {
    event(Event::TrayStart {
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION"),
        schema: SCHEMA_VERSION,
    });
}

/// A routine state transition.
macro_rules! tray_info {
    ($($arg:tt)*) => {
        $crate::tray_log::log($crate::tray_log::Level::Info, module_path!(), &format!($($arg)*))
    };
}

/// Degraded but handled: a fallback, an alert, an escalation.
macro_rules! tray_warn {
    ($($arg:tt)*) => {
        $crate::tray_log::log($crate::tray_log::Level::Warn, module_path!(), &format!($($arg)*))
    };
}

/// An operation failed.
macro_rules! tray_error {
    ($($arg:tt)*) => {
        $crate::tray_log::log($crate::tray_log::Level::Error, module_path!(), &format!($($arg)*))
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> serde_json::Value {
        serde_json::from_str(line).expect("every log line is one JSON object")
    }

    #[test]
    fn timestamps_render_as_rfc3339_utc() {
        assert_eq!(rfc3339_utc(0), "1970-01-01T00:00:00.000Z");
        // A leap day, and the last millisecond of a year.
        assert_eq!(rfc3339_utc(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
        assert_eq!(rfc3339_utc(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
        assert_eq!(rfc3339_utc(1_798_761_600_000), "2027-01-01T00:00:00.000Z");
    }

    #[test]
    fn a_plain_line_carries_the_five_common_fields_and_no_event() {
        let v = parse(&render_line(
            1_709_210_096_789,
            Level::Error,
            "hotkey",
            "failed to register \"summon\"\nline two",
            None,
        ));
        assert_eq!(v["ts"], "2024-02-29T12:34:56.789Z");
        assert_eq!(v["tsMs"], 1_709_210_096_789u64);
        assert_eq!(v["level"], "error");
        assert_eq!(v["target"], "hotkey");
        assert_eq!(v["msg"], "failed to register \"summon\"\nline two");
        assert!(v.get("event").is_none());
    }

    #[test]
    fn a_message_with_a_newline_stays_on_one_line() {
        let line = render_line(1, Level::Info, "t", "a\nb", None);
        assert!(!line.contains('\n'));
    }

    #[test]
    fn levels_are_distinguishable_in_the_rendered_line() {
        let level = |l| parse(&render_line(1, l, "t", "m", None))["level"].clone();
        assert_eq!(level(Level::Info), "info");
        assert_eq!(level(Level::Warn), "warn");
        assert_eq!(level(Level::Error), "error");
    }

    #[test]
    fn a_crash_exit_is_one_record_with_class_crash_and_not_operator() {
        let event = daemon_exit("mcp", "crash", None, Cause::Unprompted, false);
        let (level, msg) = describe(&event);
        let v = parse(&render_line(5, level, "supervisor", &msg, Some(&event)));
        assert_eq!(v["event"], "daemon.exit");
        assert_eq!(v["daemon"], "mcp");
        assert_eq!(v["exitClass"], "crash");
        assert!(v["exitCode"].is_null());
        assert_eq!(v["cause"], "unprompted");
        assert_eq!(v["operator"], false);
        assert_eq!(v["level"], "warn");
        assert_eq!(v["tsMs"], 5);
    }

    #[test]
    fn a_clean_self_exit_is_recorded_with_a_non_crash_class() {
        let event = daemon_exit("cockpit", "clean-stop", Some(0), Cause::Unprompted, false);
        let (level, msg) = describe(&event);
        let v = parse(&render_line(5, level, "supervisor", &msg, Some(&event)));
        assert_eq!(v["exitClass"], "clean-stop");
        assert_eq!(v["exitCode"], 0);
        assert_eq!(v["level"], "info");
    }

    #[test]
    fn an_operator_restart_is_marked_on_both_the_exit_and_the_spawn() {
        let exit = daemon_exit(
            "reviewer",
            EXIT_CLASS_STOPPED,
            None,
            Cause::OperatorRestart,
            false,
        );
        let spawn = daemon_spawn("reviewer", 4242, Cause::OperatorRestart);
        let exit_v = parse(&render_line(1, Level::Info, "supervisor", "x", Some(&exit)));
        let spawn_v = parse(&render_line(
            2,
            Level::Info,
            "supervisor",
            "x",
            Some(&spawn),
        ));
        assert_eq!(exit_v["exitClass"], "stopped");
        assert_eq!(exit_v["cause"], "operator-restart");
        assert_eq!(exit_v["operator"], true);
        assert_eq!(spawn_v["event"], "daemon.spawn");
        assert_eq!(spawn_v["pid"], 4242);
        assert_eq!(spawn_v["cause"], "operator-restart");
        assert_eq!(spawn_v["operator"], true);
    }

    const EXIT_CAUSES: [Cause; 7] = [
        Cause::Unprompted,
        Cause::OperatorRestart,
        Cause::OperatorStop,
        Cause::SourceChange,
        Cause::WatchdogNotReady,
        Cause::StaleAdoption,
        Cause::Shutdown,
    ];
    const ALL_CAUSES: [Cause; 11] = [
        Cause::Unprompted,
        Cause::Boot,
        Cause::OperatorStart,
        Cause::OperatorRestart,
        Cause::OperatorStop,
        Cause::Respawn,
        Cause::SourceChange,
        Cause::WatchdogNotReady,
        Cause::StaleAdoption,
        Cause::Takeover,
        Cause::Shutdown,
    ];

    #[test]
    fn an_exit_record_only_ever_carries_a_documented_exit_cause() {
        for action in ALL_CAUSES {
            for stale in [false, true] {
                let cause = exit_cause(action, stale);
                assert!(
                    EXIT_CAUSES.contains(&cause),
                    "{action:?} (stale={stale}) recorded as {cause:?}"
                );
            }
        }
    }

    #[test]
    fn a_stale_daemon_replaced_by_an_operator_start_is_a_stale_adoption_exit_by_the_operator() {
        let event = daemon_exit(
            "cockpit",
            EXIT_CLASS_STOPPED,
            None,
            Cause::OperatorStart,
            true,
        );
        let v = parse(&render_line(
            1,
            Level::Info,
            "supervisor",
            "x",
            Some(&event),
        ));
        assert_eq!(v["cause"], "stale-adoption");
        assert_eq!(v["operator"], true);
        // The same replacement at boot is nobody's click.
        let event = daemon_exit("cockpit", EXIT_CLASS_STOPPED, None, Cause::Boot, true);
        let v = parse(&render_line(
            1,
            Level::Info,
            "supervisor",
            "x",
            Some(&event),
        ));
        assert_eq!(v["cause"], "stale-adoption");
        assert_eq!(v["operator"], false);
    }

    #[test]
    fn only_menu_actions_count_as_operator_initiated() {
        for cause in [
            Cause::OperatorStart,
            Cause::OperatorRestart,
            Cause::OperatorStop,
        ] {
            assert!(cause.is_operator(), "{cause:?}");
        }
        for cause in [
            Cause::Unprompted,
            Cause::Boot,
            Cause::Respawn,
            Cause::SourceChange,
            Cause::WatchdogNotReady,
            Cause::StaleAdoption,
            Cause::Takeover,
            Cause::Shutdown,
        ] {
            assert!(!cause.is_operator(), "{cause:?}");
        }
    }

    #[test]
    fn causes_serialize_in_kebab_case() {
        assert_eq!(cause_str(Cause::WatchdogNotReady), "watchdog-not-ready");
        assert_eq!(cause_str(Cause::SourceChange), "source-change");
        assert_eq!(cause_str(Cause::Unprompted), "unprompted");
    }

    #[test]
    fn external_restart_and_tray_start_carry_their_typed_fields() {
        let restart = Event::DaemonExternalRestart {
            daemon: "cockpit",
            previous_started_at_ms: 10,
            started_at_ms: 20,
        };
        let v = parse(&render_line(
            1,
            Level::Warn,
            "supervisor",
            "x",
            Some(&restart),
        ));
        assert_eq!(v["event"], "daemon.external-restart");
        assert_eq!(v["previousStartedAtMs"], 10);
        assert_eq!(v["startedAtMs"], 20);

        let start = Event::TrayStart {
            pid: 7,
            version: "0.1.0",
            schema: SCHEMA_VERSION,
        };
        let v = parse(&render_line(
            1,
            Level::Info,
            "supervisor",
            "x",
            Some(&start),
        ));
        assert_eq!(v["event"], "tray.start");
        assert_eq!(v["schema"], 1);
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tray-log-test-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_sink_appends_lines_and_creates_its_directory() {
        let dir = scratch_dir("append");
        let path = dir.join("nested").join(TRAY_LOG);
        let mut sink = Sink::at(Some(path.clone()), MAX_LOG_BYTES);
        sink.write_line("{\"a\":1}");
        sink.write_line("{\"a\":2}");
        // A second writer on the same file appends rather than truncating.
        let mut again = Sink::at(Some(path.clone()), MAX_LOG_BYTES);
        again.write_line("{\"a\":3}");
        let body = std::fs::read_to_string(&path).unwrap();
        assert_eq!(body, "{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_sink_rotates_at_the_size_limit_and_keeps_one_old_file() {
        let dir = scratch_dir("rotate");
        let path = dir.join(TRAY_LOG);
        let rotated = dir.join("tray.log.1");
        // Each line is 10 bytes with its newline; the limit holds two.
        let mut sink = Sink::at(Some(path.clone()), 20);
        for line in [
            "line-0001",
            "line-0002",
            "line-0003",
            "line-0004",
            "line-0005",
        ] {
            sink.write_line(line);
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "line-0005\n");
        assert_eq!(
            std::fs::read_to_string(&rotated).unwrap(),
            "line-0003\nline-0004\n",
            "the rotated file is the previous full one; the one before it is gone"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_writer_follows_the_file_after_another_process_rotates_it() {
        let dir = scratch_dir("two-writers");
        let path = dir.join(TRAY_LOG);
        let rotated = dir.join("tray.log.1");
        // Two sinks on one path stand in for two tray processes.
        let mut first = Sink::at(Some(path.clone()), 20);
        let mut second = Sink::at(Some(path.clone()), 20);
        first.write_line("line-0001");
        second.write_line("line-0002");
        // The second writer rotates; the first still holds the old file.
        second.write_line("line-0003");
        first.write_line("line-0004");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "line-0003\nline-0004\n",
            "the first writer reopened the live file instead of writing to the rotated one"
        );
        assert_eq!(
            std::fs::read_to_string(&rotated).unwrap(),
            "line-0001\nline-0002\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_writers_lose_no_line_and_never_write_to_the_rotated_file() {
        let dir = scratch_dir("concurrent");
        let path = dir.join(TRAY_LOG);
        let rotated = dir.join("tray.log.1");
        // 4 writers x 50 lines x 10 bytes = 2000 bytes against a 1500-byte
        // limit: exactly one rotation, so both files together must hold every
        // line. A writer that appended to the rotated file after the rename
        // would push it past the limit it was rotated at.
        const WRITERS: usize = 4;
        const LINES: usize = 50;
        const LIMIT: u64 = 1500;
        let handles: Vec<_> = (0..WRITERS)
            .map(|w| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let mut sink = Sink::at(Some(path), LIMIT);
                    for n in 0..LINES {
                        sink.write_line(&format!("w{w}-n{n:05}"));
                        std::thread::yield_now();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        let old = std::fs::read_to_string(&rotated).unwrap();
        let live = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            old.len() as u64,
            LIMIT,
            "nothing was appended after rotation"
        );
        let mut lines: Vec<&str> = old.lines().chain(live.lines()).collect();
        assert_eq!(lines.len(), WRITERS * LINES);
        assert!(lines.iter().all(|l| l.len() == 9), "no torn lines");
        lines.sort_unstable();
        lines.dedup();
        assert_eq!(lines.len(), WRITERS * LINES, "every line exactly once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_writer_recreates_the_log_if_it_was_deleted() {
        let dir = scratch_dir("deleted");
        let path = dir.join(TRAY_LOG);
        let mut sink = Sink::at(Some(path.clone()), MAX_LOG_BYTES);
        sink.write_line("before");
        std::fs::remove_file(&path).unwrap();
        sink.write_line("after");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "after\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_sink_with_no_path_writes_nothing_and_does_not_panic() {
        let mut sink = Sink::at(None, MAX_LOG_BYTES);
        sink.write_line("dropped");
        assert!(sink.file.is_none());
    }

    #[test]
    fn a_source_change_is_written_with_its_commit_and_files() {
        let event = Event::DaemonSourceChange {
            daemon: "cockpit",
            commit: Some("443e60a49".to_string()),
            file_count: 7,
            files: vec!["src/a.ts".to_string(), "src/b.ts".to_string()],
        };
        let (level, msg) = describe(&event);
        let line = render_line(0, level, "supervisor", &msg, Some(&event));
        let v: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["event"], "daemon.source-change");
        assert_eq!(v["daemon"], "cockpit");
        assert_eq!(v["commit"], "443e60a49");
        assert_eq!(v["fileCount"], 7);
        assert_eq!(v["files"], serde_json::json!(["src/a.ts", "src/b.ts"]));
        assert_eq!(
            v["msg"],
            "cockpit daemon restarts for a source change: commit 443e60a49, 7 files: src/a.ts, src/b.ts, ..."
        );
    }

    #[test]
    fn unit_tests_never_write_the_operators_real_log() {
        assert!(default_path().is_none());
    }
}
