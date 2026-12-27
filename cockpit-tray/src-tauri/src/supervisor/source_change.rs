//! A change to the source a daemon runs from, as a restart request (mt#5979).
//!
//! The watcher waits until each FILE has been quiet for its debounce time. A
//! merge writes its files over some milliseconds, so one merge arrives as several
//! groups. Each used to restart the daemon, up to five times in 170 ms. Two rules
//! make that one restart: a group that arrives while a restart is waiting joins
//! it, and a group that did not change after the running process was started is
//! already loaded.
use super::daemon_core::SupervisedDaemon;
use crate::tray_log::Event;
use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;
use std::time::Instant;

/// How many file names a log record carries beside their total number.
const LOGGED_FILES: usize = 5;

/// A group of changed files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceChange {
    /// None of the files changed after this moment.
    pub(crate) changed_by: Instant,
    /// Relative to the checkout.
    pub(crate) files: BTreeSet<String>,
    /// The commit the checkout was on when the group was reported.
    pub(crate) commit: Option<String>,
}

impl SourceChange {
    /// Take a later group into this one.
    pub(super) fn merge(&mut self, later: SourceChange) {
        self.changed_by = self.changed_by.max(later.changed_by);
        self.files.extend(later.files);
        self.commit = later.commit.or(self.commit.take());
    }

    /// Whether the running daemon was started from these files already. Only a
    /// child of ours counts: of an adopted process the start is not known to
    /// better than a second.
    pub(super) fn is_loaded_by(&self, daemon: &SupervisedDaemon) -> bool {
        daemon.child.is_some()
            && daemon
                .last_spawn
                .is_some_and(|started| started > self.changed_by)
    }

    /// For the log: the commit, the number of files and the first of them.
    pub(super) fn summary(&self) -> String {
        describe(
            self.commit.as_deref(),
            self.files.len(),
            &self.first_files(),
        )
    }

    fn first_files(&self) -> Vec<String> {
        self.files.iter().take(LOGGED_FILES).cloned().collect()
    }

    /// The tray log record of the restart this change causes.
    pub(super) fn record(&self, daemon: &'static str) -> Event {
        Event::DaemonSourceChange {
            daemon,
            commit: self.commit.clone(),
            file_count: self.files.len(),
            files: self.first_files(),
        }
    }
}

/// `commit 443e60a49, 7 files: src/a.ts, src/b.ts, ...`
pub(crate) fn describe(commit: Option<&str>, file_count: usize, first: &[String]) -> String {
    format!(
        "commit {}, {file_count} file{}: {}{}",
        commit.unwrap_or("unknown"),
        if file_count == 1 { "" } else { "s" },
        first.join(", "),
        if file_count > first.len() {
            ", ..."
        } else {
            ""
        },
    )
}

/// The commit a checkout is on, abbreviated. `None` outside a git checkout or
/// when git cannot be run.
pub(crate) fn checkout_commit(repo_root: &Path) -> Option<String> {
    let out = Command::new("git")
        .env("PATH", super::path_env())
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--short=9", "HEAD"])
        .output()
        .ok()?;
    let commit = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !commit.is_empty()).then_some(commit)
}

#[cfg(all(test, unix))]
pub(crate) use tests::starts_for_changes;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::supervisor::{
        build_registry, drive_supervisor, entry_mut, DaemonId, Effect, Ownership, SupervisorCmd,
        SupervisorEvent,
    };
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::process::{Child, Stdio};
    use std::time::Duration;

    const ID: DaemonId = DaemonId::Cockpit;

    fn change(changed_by: Instant, files: &[&str]) -> SourceChange {
        SourceChange {
            changed_by,
            files: files.iter().map(|f| f.to_string()).collect(),
            commit: Some("443e60a49".to_string()),
        }
    }

    fn process() -> Child {
        Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .spawn()
            .unwrap()
    }

    /// Run the real command loop over `events`, where a waiting restart is let
    /// through once the events before it are used up. Returns the files behind
    /// each start.
    async fn starts(events: Vec<SupervisorEvent>, gate_after: usize) -> Vec<Vec<String>> {
        let mut entries = build_registry(Ownership::NATIVE);
        entry_mut(&mut entries, ID).unwrap().daemon.child = Some(process());
        let events = RefCell::new(VecDeque::from(events));
        // Restarts whose wait for a quiet moment is still running.
        let waiting = RefCell::new(0);
        let handled = RefCell::new(0);
        let mut starts = Vec::new();
        drive_supervisor(
            &mut entries,
            async || {
                let gate_open = *handled.borrow() >= gate_after || events.borrow().is_empty();
                if gate_open && *waiting.borrow() > 0 {
                    *waiting.borrow_mut() -= 1;
                    return SupervisorEvent::Command(SupervisorCmd::Restart(ID));
                }
                *handled.borrow_mut() += 1;
                events
                    .borrow_mut()
                    .pop_front()
                    .unwrap_or(SupervisorEvent::Command(SupervisorCmd::Shutdown))
            },
            |_, _| false,
            async |effect, sup| {
                if sup.id != ID {
                    return;
                }
                match effect {
                    Effect::AutoRestart => *waiting.borrow_mut() += 1,
                    Effect::Restart => {
                        let mut old = sup.daemon.child.replace(process()).unwrap();
                        old.kill().unwrap();
                        old.wait().unwrap();
                        sup.daemon.last_spawn = Some(Instant::now());
                        let files = sup.source_change.iter().flat_map(|c| c.files.clone());
                        starts.push(files.collect());
                    }
                    Effect::Shutdown => {
                        let mut child = sup.daemon.child.take().unwrap();
                        child.kill().unwrap();
                        child.wait().unwrap();
                    }
                    _ => {}
                }
            },
        )
        .await;
        starts
    }

    pub(crate) async fn starts_for_changes(changes: Vec<SourceChange>) -> Vec<Vec<String>> {
        starts(changes.into_iter().map(auto).collect(), 0).await
    }

    fn auto(change: SourceChange) -> SupervisorEvent {
        SupervisorEvent::Command(SupervisorCmd::AutoRestart(ID, change))
    }

    /// 2026-12-22, 19:29:47Z: one merge, several groups. Each group is reported
    /// after the restart for the one before it.
    #[tokio::test]
    async fn groups_of_one_change_start_the_daemon_once() {
        let merged = Instant::now();
        let groups = ["src/a.ts", "src/b.ts", "src/c.ts"].map(|f| auto(change(merged, &[f])));
        assert_eq!(starts(groups.into(), 0).await, [["src/a.ts"]]);
    }

    /// The same groups, reported while a conversation keeps the restart waiting.
    #[tokio::test]
    async fn a_group_that_arrives_while_a_restart_waits_joins_it() {
        let merged = Instant::now();
        let groups = ["src/a.ts", "src/b.ts", "src/c.ts"].map(|f| auto(change(merged, &[f])));
        assert_eq!(
            starts(groups.into(), 3).await,
            [["src/a.ts", "src/b.ts", "src/c.ts"]]
        );
    }

    #[tokio::test]
    async fn a_file_that_changes_after_the_start_restarts_it_again() {
        let now = Instant::now();
        let later = now + Duration::from_secs(3_600);
        let events = vec![
            auto(change(now, &["src/a.ts"])),
            auto(change(later, &["src/a.ts"])),
        ];
        assert_eq!(starts(events, 0).await, [["src/a.ts"], ["src/a.ts"]]);
    }

    #[test]
    fn a_change_is_loaded_only_by_a_child_started_after_it() {
        let mut entries = build_registry(Ownership::NATIVE);
        let daemon = &mut entry_mut(&mut entries, ID).unwrap().daemon;
        let changed = Instant::now();
        let before = change(changed, &["src/a.ts"]);
        daemon.last_spawn = Some(changed + Duration::from_millis(1));
        assert!(!before.is_loaded_by(daemon), "no child: an adopted process");
        daemon.child = Some(process());
        assert!(before.is_loaded_by(daemon));
        daemon.last_spawn = Some(changed);
        assert!(!before.is_loaded_by(daemon), "not certain, so restart");
        let mut child = daemon.child.take().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn a_record_names_the_commit_the_number_of_files_and_some_of_them() {
        let start = Instant::now();
        let mut all = change(start, &["src/1.ts", "src/2.ts", "src/3.ts"]);
        all.merge(SourceChange {
            commit: Some("5519304b0".to_string()),
            ..change(
                start + Duration::from_secs(1),
                &["src/3.ts", "src/4.ts", "src/5.ts", "src/6.ts"],
            )
        });
        assert_eq!(all.changed_by, start + Duration::from_secs(1));
        assert_eq!(
            all.record("cockpit"),
            Event::DaemonSourceChange {
                daemon: "cockpit",
                commit: Some("5519304b0".to_string()),
                file_count: 6,
                files: ["src/1.ts", "src/2.ts", "src/3.ts", "src/4.ts", "src/5.ts"]
                    .map(String::from)
                    .to_vec(),
            }
        );
        assert_eq!(
            all.summary(),
            "commit 5519304b0, 6 files: src/1.ts, src/2.ts, src/3.ts, src/4.ts, src/5.ts, ..."
        );
        assert_eq!(
            change(start, &["src/1.ts"]).summary(),
            "commit 443e60a49, 1 file: src/1.ts"
        );
    }

    #[test]
    fn the_commit_is_read_from_the_checkout() {
        let repo = std::env::temp_dir().join(format!("tray-commit-{}", std::process::id()));
        std::fs::create_dir_all(&repo).unwrap();
        assert_eq!(checkout_commit(&repo), None, "not a checkout");
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
        };
        git(&["init", "-q"]);
        git(&["commit", "-q", "--allow-empty", "--no-verify", "-m", "x"]);
        let commit = checkout_commit(&repo).unwrap();
        std::fs::remove_dir_all(&repo).unwrap();
        assert_eq!(commit.len(), 9);
        assert!(commit.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
