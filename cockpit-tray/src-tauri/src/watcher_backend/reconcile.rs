//! Reconcile native source notifications with the checkout between events.
use super::{
    is_backend_excluded_dir, is_relevant_watched_path, SourceChange, RESTART_DEBOUNCE,
    TURN_ACTIVE_POLL_INTERVAL, WORKSPACE_PACKAGES_DIR,
};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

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

fn head(mut git: impl FnMut(&[&str]) -> Result<Vec<u8>, String>) -> Result<String, String> {
    let bytes = git(&["rev-parse", "--verify", "HEAD"])?;
    let hash = std::str::from_utf8(&bytes)
        .map_err(|err| err.to_string())?
        .trim();
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid checkout revision".into());
    }
    Ok(hash.to_owned())
}

pub(super) struct Revisions {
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

pub(super) enum Baseline {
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
    pub(super) fn read(repo: &Path) -> Self {
        // A worktree may have a .git file. Permission errors must not start
        // a scan of a checkout whose metadata is temporarily unavailable.
        Self::select(
            repo.join(".git").try_exists().unwrap_or(true),
            || {
                head(|args| git_bytes(repo, args))
                    .inspect_err(|err| tray_warn!("Backend checkout baseline unavailable: {err}"))
            },
            || snapshot(repo).inspect_err(|err| tray_warn!("Backend snapshot failed: {err}")),
        )
    }

    fn select(
        local_git: bool,
        read_head: impl FnOnce() -> Result<String, String>,
        scan: impl FnOnce() -> std::io::Result<Snapshot>,
    ) -> Self {
        if local_git {
            Self::Checkout(Revisions::new(read_head().ok()))
        } else {
            Self::Source(scan().ok())
        }
    }

    fn poll(&mut self, inputs: &mut impl Inputs) -> Result<Option<SourceChange>, String> {
        match self {
            Self::Source(previous) => poll_source(previous, inputs.snapshot(), inputs.now()),
            Self::Checkout(revisions) => {
                let revision = head(|args| inputs.git(args))?;
                revisions.poll(&revision, inputs.now(), |old, new| {
                    // --no-renames reports both sides, including moves out of scope.
                    inputs.git(&[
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
                    ])
                })
            }
        }
    }
}

// A missing file is a version in its own right. A failed metadata read
// is different: deliver it without claiming to know that file's version.
type Stamp = Option<Version>;

#[derive(Clone, Copy)]
struct Observation {
    stamp: Stamp,
    changed_by: Instant,
}

// A failed read does not erase the last measurement. Native echoes can
// still match it, but an independent checkout delta may be a rollback
// across a version we reported without measuring.
#[derive(Clone, Copy, Default)]
struct History {
    measured: Option<Observation>,
    last_failed: Option<Instant>,
}

impl History {
    fn suppresses(self, stamp: Option<Stamp>, changed_by: Instant, checkout: bool) -> bool {
        let Some(previous) = self.measured else {
            return false;
        };
        let confirmed = self
            .last_failed
            .is_none_or(|failed| failed < previous.changed_by);
        changed_by < previous.changed_by
            || (stamp == Some(previous.stamp) && (!checkout || confirmed))
    }

    fn record(&mut self, stamp: Option<Stamp>, changed_by: Instant) {
        if let Some(stamp) = stamp {
            if self
                .measured
                .is_none_or(|other| changed_by >= other.changed_by)
            {
                self.measured = Some(Observation { stamp, changed_by });
            }
        } else {
            self.last_failed = Some(self.last_failed.map_or(changed_by, |t| t.max(changed_by)));
        }
    }
}

#[derive(Default)]
struct Deliveries {
    latest: std::collections::HashMap<String, History>,
    order: std::collections::VecDeque<String>,
}

impl Deliveries {
    fn collect(
        &mut self,
        native: Option<NativeBatch>,
        checkout: Option<SourceChange>,
        stat: impl Fn(&str) -> std::io::Result<Stamp>,
    ) -> Option<SourceChange> {
        // Both channels compare against the same pre-batch state. Only
        // the accepted observations update the next batch's history.
        let mut reported_by: Option<Instant> = None;
        let mut accepted = std::collections::BTreeMap::new();
        let mut consider = |file: String, stamp: Option<Stamp>, changed_by: Instant, checkout| {
            let previous = self.latest.get(&file).copied().unwrap_or_default();
            if previous.suppresses(stamp, changed_by, checkout) {
                return;
            }
            reported_by = Some(reported_by.map_or(changed_by, |time| time.max(changed_by)));
            accepted
                .entry(file)
                .or_insert(previous)
                .record(stamp, changed_by);
        };

        let mut commit = None;
        if let Some(NativeBatch { change, versions }) = native {
            commit = change.commit;
            for file in change.files {
                let stamp = versions.get(&file).copied().flatten();
                consider(file, stamp, change.changed_by, false);
            }
        }
        if let Some(change) = checkout {
            commit = change.commit.or(commit);
            for file in change.files {
                let stamp = stat(&file).ok();
                consider(file, stamp, change.changed_by, true);
            }
        }

        let changed_by = reported_by?;
        let files = accepted
            .into_iter()
            .map(|(file, observation)| {
                // Evict one old entry rather than forgetting every other path.
                if !self.latest.contains_key(&file) {
                    if self.order.len() == MAX_ENTRIES {
                        if let Some(oldest) = self.order.pop_front() {
                            self.latest.remove(&oldest);
                        }
                    }
                    self.order.push_back(file.clone());
                }
                self.latest.insert(file.clone(), observation);
                file
            })
            .collect();
        Some(SourceChange {
            changed_by,
            files,
            commit,
        })
    }
}

// A queued notification can outlive a child replacement and another editor
// save. Keep each stamp with the observation that supplied changed_by.
type Observed = std::collections::HashMap<String, Option<Stamp>>;

pub(super) struct NativeBatch {
    change: SourceChange,
    versions: Observed,
}

impl NativeBatch {
    pub(super) fn observe(repo: &Path, change: SourceChange) -> Self {
        Self::capture(change, |file| file_stamp(repo, file))
    }

    fn capture(change: SourceChange, stamp: impl Fn(&str) -> std::io::Result<Stamp>) -> Self {
        let versions = change
            .files
            .iter()
            .map(|file| (file.clone(), stamp(file).ok()))
            .collect();
        Self { change, versions }
    }
}

fn file_stamp(repo: &Path, file: &str) -> std::io::Result<Stamp> {
    match repo.join(file).symlink_metadata() {
        Ok(m) => Ok(Some(version(&m))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

#[derive(Default)]
pub(super) struct Health {
    degraded: bool,
}
impl Health {
    fn transition(&mut self, healthy: bool) -> Option<bool> {
        if self.degraded != healthy {
            return None;
        }
        self.degraded = !healthy;
        Some(healthy)
    }

    pub(super) fn observe<T, E: std::fmt::Display>(&mut self, label: &str, result: &Result<T, E>) {
        if let Some(healthy) = self.transition(result.is_ok()) {
            if healthy {
                tray_info!("{label} recovered");
            } else if let Err(err) = result {
                tray_warn!("{label} failed: {err}");
            }
        }
    }
}

enum Signal {
    Stop,
    Tick,
    Native(NativeBatch),
}

trait Inputs {
    fn now(&self) -> Instant;
    fn wait(&mut self, deadline: Instant) -> Signal;
    fn git(&mut self, args: &[&str]) -> Result<Vec<u8>, String>;
    fn snapshot(&self) -> std::io::Result<Snapshot>;
    fn stamp(&self, file: &str) -> std::io::Result<Stamp>;
}

struct Checkout {
    repo: PathBuf,
    rx: std::sync::mpsc::Receiver<Option<NativeBatch>>,
}
impl Inputs for Checkout {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn wait(&mut self, deadline: Instant) -> Signal {
        use std::sync::mpsc::RecvTimeoutError;
        match self
            .rx
            .recv_timeout(deadline.saturating_duration_since(self.now()))
        {
            Ok(None) | Err(RecvTimeoutError::Disconnected) => Signal::Stop,
            Ok(Some(change)) => Signal::Native(change),
            Err(RecvTimeoutError::Timeout) => Signal::Tick,
        }
    }
    fn git(&mut self, args: &[&str]) -> Result<Vec<u8>, String> {
        git_bytes(&self.repo, args)
    }
    fn snapshot(&self) -> std::io::Result<Snapshot> {
        snapshot(&self.repo)
    }
    fn stamp(&self, file: &str) -> std::io::Result<Stamp> {
        file_stamp(&self.repo, file)
    }
}

pub(super) fn run(
    repo: PathBuf,
    baseline: Baseline,
    rx: std::sync::mpsc::Receiver<Option<NativeBatch>>,
    on_change: impl Fn(SourceChange),
) {
    drive(baseline, &mut Checkout { repo, rx }, on_change);
}

fn drive(
    mut baseline: Baseline,
    inputs: &mut impl Inputs,
    mut on_change: impl FnMut(SourceChange),
) {
    let mut seen = Deliveries::default();
    let interval = match &baseline {
        Baseline::Checkout(_) => REVISION_INTERVAL,
        Baseline::Source(_) => REVISION_INTERVAL - RESTART_DEBOUNCE,
    };
    let mut next = inputs.now() + interval;
    let mut pending: Option<SourceChange> = None;
    let mut health = Health {
        degraded: matches!(
            &baseline,
            Baseline::Checkout(Revisions { baseline: None, .. }) | Baseline::Source(None)
        ),
    };
    loop {
        match inputs.wait(next) {
            Signal::Stop => return,
            Signal::Native(mut batch) => {
                // The next child loads the whole checkout. Compare the
                // revision even if the notification itself is a duplicate.
                let mut checkout = None;
                if matches!(baseline, Baseline::Checkout(_)) {
                    let result = baseline.poll(inputs);
                    health.observe("Backend checkout comparison", &result);
                    if let Ok(committed) = result {
                        checkout = committed;
                        if let Baseline::Checkout(revisions) = &baseline {
                            batch.change.commit = revisions
                                .baseline
                                .as_ref()
                                .map(|hash| hash.chars().take(9).collect());
                        }
                    }
                }
                if let Some(mut change) =
                    seen.collect(Some(batch), checkout, |file| inputs.stamp(file))
                {
                    if let Some(earlier) = pending.take() {
                        change.files.extend(earlier.files);
                        change.changed_by = change.changed_by.max(earlier.changed_by);
                    }
                    on_change(change);
                }
            }
            Signal::Tick => {}
        }
        if inputs.now() < next {
            continue;
        }
        if let Some(change) = pending.take() {
            on_change(change);
            next = inputs.now() + interval;
            continue;
        }
        let result = baseline.poll(inputs);
        health.observe("Backend checkout comparison", &result);
        if let Ok(Some(change)) = result {
            pending = seen.collect(None, Some(change), |file| inputs.stamp(file));
        }
        next = inputs.now()
            + if pending.is_some() {
                RESTART_DEBOUNCE
            } else {
                interval
            };
    }
}
#[cfg(test)]
mod tests {
    use super::*;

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
            let mut accept = |file: &str, stamp, native: bool| {
                let change = SourceChange {
                    changed_by: Instant::now(),
                    files: [file.to_owned()].into(),
                    commit: None,
                };
                if native {
                    let batch = NativeBatch::capture(change, |_| Ok(stamp));
                    seen.collect(Some(batch), None, |_| panic!("no checkout"))
                        .is_some()
                } else {
                    seen.collect(None, Some(change), |_| Ok(stamp)).is_some()
                }
            };
            let file = "src/a.ts";
            let first = Some((1, 2, 3, 4));
            assert!(accept(file, first, native_first));
            assert!(!accept(file, first, !native_first));
            assert!(accept(file, Some((1, 2, 3, 5)), true));
            assert!(accept(file, None, false));
            assert!(!accept(file, None, true));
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

    use crate::supervisor::source_change::starts_for_changes;
    use std::collections::VecDeque;

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const V1: Stamp = Some((1, 2, 3, 4));
    const V2: Stamp = Some((1, 2, 3, 5));

    // First cache one version. When the next native batch is handled,
    // Git has advanced independently and the same path is in both inputs.
    async fn overlapping_reports(
        cached: Stamp,
        native: Stamp,
        checkout: Stamp,
        mixed: bool,
    ) -> Vec<Vec<String>> {
        let now = Instant::now();
        let batch = |stamp: Stamp, other: bool, changed_by: Instant| {
            let mut files = vec!["src/a.ts".to_owned()];
            if other {
                files.push("src/other.ts".to_owned());
            }
            NativeBatch::capture(
                SourceChange {
                    changed_by,
                    files: files.into_iter().collect(),
                    commit: None,
                },
                |_| Ok(stamp),
            )
        };
        let mut fixture = Fixture {
            clock: now + Duration::from_secs(3600),
            head: A,
            // This pair models a later save. A duplicate checkout must
            // neither supply nor replace its actual change timestamp.
            queued: [
                (A, Some(batch(cached, false, now))),
                (B, Some(batch(native, mixed, now + Duration::from_secs(60)))),
            ]
            .into(),
            changed_paths: b"src/a.ts\0",
            version_b: checkout,
            steps: [(B, None), (B, None)].into(),
            diffs: Vec::new(),
        };
        let mut reports = Vec::new();
        drive(
            Baseline::Checkout(Revisions::new(Some(A.into()))),
            &mut fixture,
            |change| reports.push(change),
        );
        assert_eq!(fixture.diffs, [(A.to_owned(), B.to_owned())]);
        starts_for_changes(reports).await
    }

    #[tokio::test]
    async fn stale_native_duplicate_cannot_mask_a_silent_commit() {
        assert_eq!(
            overlapping_reports(V1, V1, V2, false).await,
            [["src/a.ts"], ["src/a.ts"]]
        );
    }

    #[tokio::test]
    async fn differing_native_version_survives_a_duplicate_checkout_stamp() {
        assert_eq!(
            overlapping_reports(V1, V2, V1, false).await,
            [["src/a.ts"], ["src/a.ts"]]
        );
    }

    #[tokio::test]
    async fn mixed_batch_keeps_the_new_checkout_version_and_unrelated_edit() {
        assert_eq!(
            overlapping_reports(V1, V1, V2, true).await,
            [vec!["src/a.ts"], vec!["src/a.ts", "src/other.ts"]]
        );
    }

    #[tokio::test]
    async fn matching_versions_already_reported_do_not_restart() {
        assert_eq!(overlapping_reports(V1, V1, V1, false).await, [["src/a.ts"]]);
    }

    #[tokio::test]
    async fn queued_version_cannot_mask_deletion_or_recreation() {
        assert_eq!(
            overlapping_reports(V1, V1, None, false).await,
            [["src/a.ts"], ["src/a.ts"]]
        );
        assert_eq!(
            overlapping_reports(None, None, V2, false).await,
            [["src/a.ts"], ["src/a.ts"]]
        );
    }

    const C: &str = "cccccccccccccccccccccccccccccccccccccccc";

    fn native_at(stamp: Stamp, changed_by: Instant) -> NativeBatch {
        NativeBatch::capture(
            SourceChange {
                files: ["src/a.ts".to_string()].into(),
                changed_by,
                commit: None,
            },
            |_| Ok(stamp),
        )
    }

    // A poll served V2 before a late native observation of V1 arrived.
    // A subsequent V2 notification must still find V2 in the cache.
    async fn late_notification(head: &'static str) -> Vec<Vec<String>> {
        let now = Instant::now();
        let mut fixture = Fixture {
            clock: now,
            head: A,
            queued: [
                (B, None),
                (B, None),
                (head, Some(native_at(V1, now - RESTART_DEBOUNCE))),
                (head, Some(native_at(V2, now + REVISION_INTERVAL))),
            ]
            .into(),
            changed_paths: b"src/a.ts\0",
            version_b: V2,
            steps: VecDeque::new(),
            diffs: Vec::new(),
        };
        let mut reports = Vec::new();
        drive(
            Baseline::Checkout(Revisions::new(Some(A.into()))),
            &mut fixture,
            |change| reports.push(change),
        );
        assert_eq!(fixture.diffs.len(), if head == B { 1 } else { 2 });
        starts_for_changes(reports).await
    }

    #[tokio::test]
    async fn older_notification_cannot_promote_an_already_served_checkout() {
        assert_eq!(late_notification(C).await, [["src/a.ts"]]);
    }

    #[tokio::test]
    async fn older_notification_cannot_rewind_the_cache_on_unchanged_head() {
        assert_eq!(late_notification(B).await, [["src/a.ts"]]);
    }

    #[tokio::test]
    async fn repeated_native_deletion_is_one_change_until_recreation() {
        let now = Instant::now();
        let later = now + REVISION_INTERVAL;
        let mut fixture = Fixture {
            clock: later,
            head: A,
            queued: [None, None, V1, V1, None, None]
                .into_iter()
                .enumerate()
                .map(|(i, stamp)| (A, Some(native_at(stamp, if i == 0 { now } else { later }))))
                .collect(),
            changed_paths: b"",
            version_b: V2,
            steps: VecDeque::new(),
            diffs: Vec::new(),
        };
        let mut reports = Vec::new();
        drive(
            Baseline::Checkout(Revisions::new(Some(A.into()))),
            &mut fixture,
            |change| reports.push(change),
        );
        assert_eq!(reports.len(), 3);
        assert_eq!(
            starts_for_changes(reports).await,
            [["src/a.ts"], ["src/a.ts"], ["src/a.ts"]]
        );
    }

    #[test]
    fn a_batch_keeps_the_latest_accepted_version_in_either_order() {
        let now = Instant::now();
        let later = now + RESTART_DEBOUNCE;
        for (native_time, checkout_time, latest) in [(now, later, V2), (later, now, V1)] {
            let mut seen = Deliveries::default();
            let native = native_at(V1, native_time);
            let checkout = native_at(V2, checkout_time).change;
            let change = seen
                .collect(Some(native), Some(checkout), |_| Ok(V2))
                .unwrap();
            assert_eq!(change.changed_by, later);
            assert_eq!(change.files.into_iter().collect::<Vec<_>>(), ["src/a.ts"]);
            let duplicate = native_at(latest, later);
            assert!(seen
                .collect(Some(duplicate), None, |_| panic!("no checkout"))
                .is_none());
        }
    }

    fn unavailable(_: &str) -> std::io::Result<Stamp> {
        Err(std::io::Error::other("stat failed"))
    }

    #[tokio::test]
    async fn failed_metadata_does_not_replace_a_known_version_in_either_order() {
        let now = Instant::now();
        let later = now + RESTART_DEBOUNCE;
        let delayed = later + REVISION_INTERVAL;
        for known in [V2, None] {
            for native_known in [true, false] {
                for (native_time, checkout_time) in [(now, later), (later, now), (now, now)] {
                    let mut seen = Deliveries::default();
                    let mut native = native_at(known, native_time);
                    if !native_known {
                        native = NativeBatch::capture(native.change, unavailable);
                    }
                    let checkout = native_at(known, checkout_time).change;
                    let first = seen
                        .collect(Some(native), Some(checkout), |file| {
                            if native_known {
                                unavailable(file)
                            } else {
                                Ok(known)
                            }
                        })
                        .unwrap();
                    assert_eq!(first.changed_by, native_time.max(checkout_time));
                    let mut reports = vec![first];
                    reports.extend(seen.collect(
                        Some(native_at(known, delayed)),
                        None,
                        unavailable,
                    ));
                    assert_eq!(starts_for_changes(reports).await, [["src/a.ts"]]);
                }
            }
        }
    }

    #[test]
    fn failed_only_batch_retains_known_history_and_does_not_hide_another_save() {
        let first = Instant::now();
        let saved = first + RESTART_DEBOUNCE;
        let failed = saved + RESTART_DEBOUNCE;
        let mut seen = Deliveries::default();
        assert!(seen
            .collect(Some(native_at(V1, first)), None, unavailable)
            .is_some());
        let unknown = NativeBatch::capture(native_at(V1, failed).change, unavailable);
        assert_eq!(
            seen.collect(Some(unknown), None, unavailable)
                .unwrap()
                .changed_by,
            failed
        );
        assert!(seen
            .collect(Some(native_at(V1, failed)), None, unavailable)
            .is_none());
        // The save was observed after V1 but queued before the stat failure.
        // A failed stat is not evidence that the watcher has seen V2.
        assert_eq!(
            seen.collect(Some(native_at(V2, saved)), None, unavailable)
                .unwrap()
                .changed_by,
            saved
        );
        assert!(seen
            .collect(Some(native_at(V2, failed)), None, unavailable)
            .is_none());
    }

    #[test]
    fn failed_read_with_a_stale_sample_preserves_a_newer_known_version() {
        let now = Instant::now();
        let mut seen = Deliveries::default();
        assert!(seen
            .collect(Some(native_at(V2, now)), None, unavailable)
            .is_some());
        let late = now + RESTART_DEBOUNCE;
        let stale = native_at(V1, now - RESTART_DEBOUNCE);
        let checkout = native_at(V2, late).change;
        assert_eq!(
            seen.collect(Some(stale), Some(checkout), unavailable)
                .unwrap()
                .changed_by,
            late
        );
        assert!(seen
            .collect(Some(native_at(V2, late)), None, unavailable)
            .is_none());
    }

    #[test]
    fn overflowing_delivery_history_keeps_recent_versions_deduplicated() {
        let now = Instant::now();
        let mut seen = Deliveries::default();
        let checkout = SourceChange {
            changed_by: now,
            files: (0..MAX_ENTRIES).map(|i| format!("src/{i}.ts")).collect(),
            commit: None,
        };
        assert_eq!(
            seen.collect(None, Some(checkout), |_| Ok(V1))
                .unwrap()
                .files
                .len(),
            MAX_ENTRIES
        );
        for version in [V1, V2, V1] {
            let change = native_at(version, now);
            assert!(seen
                .collect(Some(change), None, |_| panic!("no checkout"))
                .is_some());
        }
        assert_eq!(seen.latest.len(), MAX_ENTRIES);
        assert_eq!(seen.order.len(), MAX_ENTRIES);
        assert!(seen
            .collect(Some(native_at(V1, now)), None, |_| panic!("no checkout"))
            .is_none());
    }

    const UNREADABLE: &str = "dddddddddddddddddddddddddddddddddddddddd";

    #[tokio::test]
    async fn silent_rollback_after_unmeasured_recreation_or_removal_starts_again() {
        for version_b in [None, V2] {
            let mut fixture = Fixture {
                clock: Instant::now(),
                head: A,
                queued: VecDeque::new(),
                changed_paths: b"src/a.ts\0",
                version_b,
                // Each revision gets a poll and a debounce tick. A delayed
                // notification for the rollback must not add a fourth start.
                steps: [
                    (B, None),
                    (B, None),
                    (UNREADABLE, None),
                    (UNREADABLE, None),
                    (B, None),
                    (B, None),
                    (B, Some(vec!["src/a.ts"])),
                ]
                .into(),
                diffs: Vec::new(),
            };
            let mut reports = Vec::new();
            drive(
                Baseline::Checkout(Revisions::new(Some(A.into()))),
                &mut fixture,
                |change| reports.push(change),
            );
            assert_eq!(fixture.diffs.len(), 3);
            assert_eq!(
                starts_for_changes(reports).await,
                [["src/a.ts"], ["src/a.ts"], ["src/a.ts"]]
            );
        }
    }

    #[test]
    fn native_repeats_cannot_confirm_an_unmeasured_change_for_the_next_delta() {
        let now = Instant::now();
        let failed = now + REVISION_INTERVAL;
        let later = failed + REVISION_INTERVAL;
        for known in [V1, None] {
            for native_failed in [true, false] {
                let mut seen = Deliveries::default();
                assert!(seen
                    .collect(Some(native_at(known, now)), None, unavailable)
                    .is_some());
                let missed = native_at(known, failed).change;
                let report = if native_failed {
                    seen.collect(
                        Some(NativeBatch::capture(missed, unavailable)),
                        None,
                        unavailable,
                    )
                } else {
                    seen.collect(None, Some(missed), unavailable)
                };
                assert!(report.is_some());
                assert!(seen
                    .collect(Some(native_at(known, later)), None, unavailable)
                    .is_none());
                let delta = native_at(known, later).change;
                assert!(seen
                    .collect(Some(native_at(known, failed)), Some(delta), |_| Ok(known))
                    .is_some());
                assert!(seen
                    .collect(None, Some(native_at(known, later).change), |_| Ok(known))
                    .is_none());
            }
        }
    }

    #[test]
    fn mixed_batch_keeps_native_dedup_and_uses_the_last_measurement_for_checkout() {
        let now = Instant::now();
        let later = now + REVISION_INTERVAL;
        let next = later + REVISION_INTERVAL;
        for (measured, failed, needs_report) in [(now, later, true), (later, now, false)] {
            for native_known in [true, false] {
                let mut seen = Deliveries::default();
                let known = native_at(None, measured);
                let missed = native_at(None, failed).change;
                let change = if native_known {
                    seen.collect(Some(known), Some(missed), unavailable)
                } else {
                    seen.collect(
                        Some(NativeBatch::capture(missed, unavailable)),
                        Some(known.change),
                        |_| Ok(None),
                    )
                };
                assert_eq!(change.unwrap().changed_by, later);
                assert!(seen
                    .collect(Some(native_at(None, next)), None, unavailable)
                    .is_none());
                let delta = native_at(None, next).change;
                assert_eq!(
                    seen.collect(None, Some(delta), |_| Ok(None)).is_some(),
                    needs_report
                );
            }
        }
    }

    #[test]
    fn queued_earlier_save_cannot_confirm_a_later_unmeasured_change() {
        let now = Instant::now();
        let failed = now + REVISION_INTERVAL;
        let mut seen = Deliveries::default();
        assert!(seen
            .collect(Some(native_at(V1, now)), None, unavailable)
            .is_some());
        assert!(seen
            .collect(None, Some(native_at(None, failed).change), unavailable)
            .is_some());
        assert!(seen
            .collect(
                Some(native_at(V2, now + RESTART_DEBOUNCE)),
                None,
                unavailable
            )
            .is_some());
        let delta = native_at(V2, failed + REVISION_INTERVAL).change;
        assert!(seen.collect(None, Some(delta), |_| Ok(V2)).is_some());
    }

    struct Fixture {
        clock: Instant,
        head: &'static str,
        queued: VecDeque<(&'static str, Option<NativeBatch>)>,
        changed_paths: &'static [u8],
        version_b: Stamp,
        steps: VecDeque<(&'static str, Option<Vec<&'static str>>)>,
        diffs: Vec<(String, String)>,
    }

    impl Inputs for Fixture {
        fn now(&self) -> Instant {
            self.clock
        }
        fn wait(&mut self, deadline: Instant) -> Signal {
            if let Some((head, change)) = self.queued.pop_front() {
                self.head = head;
                return match change {
                    Some(batch) => Signal::Native(batch),
                    None => {
                        self.clock = deadline;
                        Signal::Tick
                    }
                };
            }
            let Some((head, files)) = self.steps.pop_front() else {
                return Signal::Stop;
            };
            self.head = head;
            if let Some(files) = files {
                self.clock += Duration::from_millis(1);
                Signal::Native(NativeBatch::capture(
                    SourceChange {
                        changed_by: self.clock - RESTART_DEBOUNCE,
                        files: files.into_iter().map(String::from).collect(),
                        commit: None,
                    },
                    |file| self.stamp(file),
                ))
            } else {
                self.clock = deadline;
                Signal::Tick
            }
        }
        fn git(&mut self, args: &[&str]) -> Result<Vec<u8>, String> {
            match args {
                ["rev-parse", "--verify", "HEAD"] => Ok(self.head.as_bytes().to_vec()),
                ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, to, "--", "src", "packages"] =>
                {
                    self.diffs.push((from.to_string(), to.to_string()));
                    Ok(self.changed_paths.to_vec())
                }
                _ => panic!("unexpected git operation {args:?}"),
            }
        }
        fn stamp(&self, _file: &str) -> std::io::Result<Stamp> {
            if self.head == UNREADABLE {
                return unavailable(_file);
            }
            Ok(if self.head == A { V1 } else { self.version_b })
        }
        fn snapshot(&self) -> std::io::Result<Snapshot> {
            panic!("checkout must not be scanned")
        }
    }

    async fn simulate(
        steps: Vec<(&'static str, Option<Vec<&'static str>>)>,
        expected_starts: usize,
    ) {
        let mut fixture = Fixture {
            clock: Instant::now(),
            head: A,
            queued: VecDeque::new(),
            changed_paths: b"src/a.ts\0src/b.ts\0src/web/c.ts\0",
            version_b: V2,
            steps: steps.into(),
            diffs: Vec::new(),
        };
        let mut reports = Vec::new();
        let baseline = Baseline::Checkout(Revisions::new(Some(A.into())));
        drive(baseline, &mut fixture, |change| reports.push(change));
        assert!(fixture.steps.is_empty());
        assert_eq!(reports.len(), expected_starts);
        let expected = [(A, B), (B, A)]
            .into_iter()
            .take(expected_starts)
            .map(|(a, b)| (String::from(a), String::from(b)))
            .collect::<Vec<_>>();
        assert_eq!(fixture.diffs, expected);
        assert_eq!(
            starts_for_changes(reports).await,
            vec![vec!["src/a.ts", "src/b.ts"]; expected_starts]
        );
    }

    #[tokio::test]
    async fn queued_save_cannot_hide_an_edit_after_a_replacement_started() {
        let now = Instant::now();
        let change = |file: &str, changed_by| SourceChange {
            changed_by,
            files: [String::from(file)].into(),
            commit: None,
        };
        // The supervisor starts a child for another file after the first
        // observation. Its test harness assigns the child the actual time of
        // that start, so put the second save safely on the other side of it.
        let first = change("src/a.ts", now - RESTART_DEBOUNCE);
        let second = change("src/a.ts", now + Duration::from_secs(3600));
        let mut fixture = Fixture {
            clock: second.changed_by + RESTART_DEBOUNCE,
            head: A,
            // During worker processing both stats would return the second version.
            queued: [
                (
                    A,
                    Some(NativeBatch::capture(first, |_| Ok(Some((1, 2, 3, 3))))),
                ),
                (A, Some(NativeBatch::capture(second, |_| Ok(V1)))),
            ]
            .into(),
            changed_paths: b"",
            version_b: V2,
            steps: VecDeque::new(),
            diffs: Vec::new(),
        };
        let mut reports = vec![change("src/other.ts", now)];
        let baseline = Baseline::Checkout(Revisions::new(Some(A.into())));
        drive(baseline, &mut fixture, |change| reports.push(change));

        assert!(fixture.diffs.is_empty(), "HEAD did not change");
        assert_eq!(
            starts_for_changes(reports).await,
            [["src/other.ts"], ["src/a.ts"]]
        );
    }

    #[tokio::test]
    async fn missed_notification_and_late_native_delivery_start_once() {
        simulate(
            vec![(B, None), (B, None), (B, Some(vec!["src/b.ts"])), (B, None)],
            1,
        )
        .await;
    }

    #[tokio::test]
    async fn partial_delivery_then_poll_and_remaining_group_start_once() {
        simulate(
            vec![
                (B, Some(vec!["src/a.ts"])),
                (B, None),
                (B, Some(vec!["src/b.ts"])),
                (B, None),
            ],
            1,
        )
        .await;
    }

    #[tokio::test]
    async fn complete_native_delivery_then_poll_starts_once() {
        simulate(
            vec![
                (B, Some(vec!["src/a.ts", "src/b.ts"])),
                (B, None),
                (B, None),
            ],
            1,
        )
        .await;
    }

    #[tokio::test]
    async fn native_restart_then_missed_rollback_starts_again() {
        simulate(
            vec![(B, Some(vec!["src/a.ts"])), (A, None), (A, None), (A, None)],
            2,
        )
        .await;
    }

    #[test]
    fn repeated_errors_and_recoveries_emit_one_transition_each() {
        let mut state = Health::default();
        assert_eq!(state.transition(false), Some(false));
        assert_eq!(state.transition(false), None);
        assert_eq!(state.transition(true), Some(true));
        assert_eq!(state.transition(true), None);
    }
}
