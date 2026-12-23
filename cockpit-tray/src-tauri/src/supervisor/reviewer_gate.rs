//! Cancellable preflight for Reviewer and Ops (mt#5352, mt#5508).
//!
//! An operator can cancel a busy Stop in place until TERM closes admission.
//! The native Ops default also allows just five seconds after TERM. Keep
//! polling off the supervisor loop until idle or the respective ceiling.
//! The separate native drain covers work admitted between that check and TERM.

use std::time::Duration;

use super::daemon_core::{probe_health, HealthProbe};
use super::registry::{OPS_HEALTH_PATH, OPS_SERVICE, REVIEWER_HEALTH_PATH, REVIEWER_SERVICE};

/// How often the gate re-reads `/health` while reviews are in flight.
pub(crate) const REVIEWER_IDLE_POLL: Duration = Duration::from_secs(2);

/// The longest the gate waits before stopping the reviewer anyway.
///
/// Derived from the reviewer's own drain bound, `DEFAULT_DRAIN_TIMEOUT_MS`
/// (280s, `services/reviewer/src/server.ts`), which was sized to cover one
/// review; the margin covers the poll interval. A review still running past
/// this is presumed stuck, and boot recovery plus the sweeper pick it up.
pub(crate) const REVIEWER_IDLE_CEILING: Duration = Duration::from_secs(290);

/// How often the gate re-reads the ops daemon's `/health` while a loop runs.
/// Shorter than the reviewer's: a loop run is seconds, not minutes.
pub(crate) const OPS_IDLE_POLL: Duration = Duration::from_millis(500);

/// The longest the gate waits before stopping the ops daemon anyway.
///
/// From the loop runs recorded on the operator's machine up to 2026-12-20: the
/// package-lifecycle sweep took at most 2.2s over 13 runs, and the one
/// adoption-sweeper run took 38s. Ninety seconds is a little over twice the
/// longest. A loop cut off at the ceiling leaves a start with no finish in the
/// state file, which the next host disregards.
pub(crate) const OPS_IDLE_CEILING: Duration = Duration::from_secs(90);

/// What a stop or restart of a gated daemon does once the gate clears. Recorded
/// on the entry rather than carried by the background task, so a later click
/// replaces an earlier one and the latest operator intent is what runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GatedOp {
    Stop,
    Restart,
    OperatorRestart,
}

/// The entry's gate state: which operation is waiting, and which waiter may
/// release it.
///
/// Each waiter is stamped with the generation current when it started. A
/// cancel (a Start while a Stop waits) bumps the generation, so a waiter from
/// before the cancel can never release an operation requested after it: that
/// operation started its own waiter, and only that waiter's completion counts.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct IdleGate {
    pending: Option<GatedOp>,
    generation: u64,
}

impl IdleGate {
    /// Record `op` as the operation to run once the reviewer is idle. Returns
    /// the generation to stamp on a NEW waiter, or `None` when a waiter is
    /// already running for the current generation (it will release `op`).
    pub(crate) fn request(&mut self, op: GatedOp) -> Option<u64> {
        let wait_running = self.pending.is_some();
        self.pending = Some(op);
        if wait_running {
            None
        } else {
            self.generation += 1;
            Some(self.generation)
        }
    }

    /// Drop any waiting operation and orphan its waiter.
    pub(crate) fn cancel(&mut self) -> bool {
        let cancelled = self.pending.take().is_some();
        if cancelled {
            self.generation += 1;
        }
        cancelled
    }

    /// Withdraw a request whose waiter could not be started.
    pub(crate) fn abandon(&mut self) {
        self.pending = None;
    }

    /// A waiter stamped `generation` finished. Returns the operation to run
    /// now, or `None` when that waiter was orphaned by a cancel.
    pub(crate) fn release(&mut self, generation: u64) -> Option<GatedOp> {
        if generation != self.generation {
            return None;
        }
        self.pending.take()
    }
}

/// Why the gate let a stop through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GateOutcome {
    /// No reviews in flight, or nothing of ours answering to protect.
    Idle,
    /// Reviews were still in flight when the ceiling elapsed.
    CeilingReached,
}

/// Whether the reviewer can be stopped without killing a review. Pure, so the
/// decision is testable without a server.
///
/// Fails OPEN in every unclear case: a probe that does not reach the reviewer,
/// or a body without a readable `inflightCount`. The gate only ever delays a
/// stop, so the cost of opening wrongly is one interrupted review (which boot
/// recovery and the sweeper re-run), while the cost of closing wrongly is a
/// stop the operator asked for that never happens until the ceiling.
pub(crate) fn reviewer_is_idle(probe: &HealthProbe) -> bool {
    if !probe.is_ours(REVIEWER_SERVICE) {
        return true;
    }
    match probe
        .body
        .as_ref()
        .and_then(|b| b.get("inflightCount"))
        .and_then(|v| v.as_u64())
    {
        Some(0) | None => true,
        Some(_) => false,
    }
}

/// Whether the ops daemon can be stopped without cutting a loop short. Pure.
///
/// Fails OPEN like [`reviewer_is_idle`]: when nothing of ours answers, or the
/// body lists no loops, there is nothing to wait for.
pub(crate) fn ops_is_idle(probe: &HealthProbe) -> bool {
    if !probe.is_ours(OPS_SERVICE) {
        return true;
    }
    let Some(loops) = probe
        .body
        .as_ref()
        .and_then(|b| b.get("loops"))
        .and_then(|v| v.as_array())
    else {
        return true;
    };
    !loops
        .iter()
        .any(|l| l.get("isRunning").and_then(|v| v.as_bool()) == Some(true))
}

/// Wait with the service's own health predicate, polling interval and ceiling.
pub(super) async fn wait_for_idle(client: &reqwest::Client, port: u16, ops: bool) -> GateOutcome {
    let (path, is_idle, poll, ceiling) = if ops {
        (
            OPS_HEALTH_PATH,
            ops_is_idle as fn(&HealthProbe) -> bool,
            OPS_IDLE_POLL,
            OPS_IDLE_CEILING,
        )
    } else {
        (
            REVIEWER_HEALTH_PATH,
            reviewer_is_idle as fn(&HealthProbe) -> bool,
            REVIEWER_IDLE_POLL,
            REVIEWER_IDLE_CEILING,
        )
    };
    wait_until_idle(client, port, path, is_idle, poll, ceiling).await
}

/// The loop behind both waits, with the idle test, interval and ceiling as
/// parameters so a test can run it in milliseconds.
async fn wait_until_idle(
    client: &reqwest::Client,
    port: u16,
    health_path: &str,
    is_idle: fn(&HealthProbe) -> bool,
    poll: Duration,
    ceiling: Duration,
) -> GateOutcome {
    let deadline = tokio::time::Instant::now() + ceiling;
    loop {
        let probe = probe_health(client, port, health_path).await;
        if is_idle(&probe) {
            return GateOutcome::Idle;
        }
        if tokio::time::Instant::now() >= deadline {
            return GateOutcome::CeilingReached;
        }
        tokio::time::sleep(poll).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::daemon_core::parse_health_body;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpListener};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn reviewer_body(inflight: &str) -> HealthProbe {
        parse_health_body(
            200,
            &format!(r#"{{"status":"ok","service":"minsky-reviewer","inflightCount":{inflight}}}"#),
        )
    }

    #[test]
    fn a_waiter_orphaned_by_a_start_cannot_release_a_later_restart() {
        let mut gate = IdleGate::default();
        let old = gate
            .request(GatedOp::Stop)
            .expect("first request starts a waiter");
        gate.cancel(); // Start while the Stop waits
        let new = gate
            .request(GatedOp::Restart)
            .expect("a request after a cancel starts its own waiter");
        assert_ne!(old, new);
        // The old waiter finishes first, e.g. at its ceiling.
        assert_eq!(
            gate.release(old),
            None,
            "the orphaned waiter releases nothing"
        );
        assert_eq!(gate.release(new), Some(GatedOp::Restart));
        assert_eq!(gate.release(new), None, "an operation runs once");
    }

    #[test]
    fn a_second_click_replaces_the_waiting_operation_without_a_second_waiter() {
        let mut gate = IdleGate::default();
        let gen = gate.request(GatedOp::Restart).expect("starts a waiter");
        assert_eq!(
            gate.request(GatedOp::Stop),
            None,
            "the running waiter is reused"
        );
        assert_eq!(
            gate.release(gen),
            Some(GatedOp::Stop),
            "the latest click wins"
        );
    }

    #[test]
    fn a_cancel_with_nothing_waiting_leaves_the_running_generation_alone() {
        let mut gate = IdleGate::default();
        gate.cancel();
        let gen = gate.request(GatedOp::Stop).expect("starts a waiter");
        assert_eq!(gate.release(gen), Some(GatedOp::Stop));
    }

    #[test]
    fn a_reviewer_with_reviews_in_flight_is_not_idle() {
        assert!(!reviewer_is_idle(&reviewer_body("1")));
        assert!(!reviewer_is_idle(&reviewer_body("3")));
    }

    #[test]
    fn a_reviewer_with_no_reviews_in_flight_is_idle() {
        assert!(reviewer_is_idle(&reviewer_body("0")));
    }

    #[test]
    fn an_unreadable_count_fails_open() {
        assert!(reviewer_is_idle(&parse_health_body(
            200,
            r#"{"status":"ok","service":"minsky-reviewer"}"#
        )));
        assert!(reviewer_is_idle(&reviewer_body(r#""2""#)));
    }

    #[test]
    fn nothing_of_ours_answering_fails_open() {
        assert!(reviewer_is_idle(&HealthProbe::unreachable()));
        assert!(
            reviewer_is_idle(&parse_health_body(
                200,
                r#"{"status":"ok","service":"minsky-mcp","inflightCount":4}"#
            )),
            "another service's in-flight count says nothing about the reviewer"
        );
    }

    /// A stand-in reviewer on an ephemeral port. Each request is answered with
    /// the next in-flight count from `counts`, the last one repeating. Returns
    /// the port and a counter of requests served.
    fn fake_reviewer(counts: Vec<u32>) -> (u16, Arc<AtomicUsize>) {
        fake_reviewer_with_start(counts, || {})
    }

    fn fake_reviewer_with_start(
        counts: Vec<u32>,
        before_first_reply: impl FnOnce() + Send + 'static,
    ) -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind an ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        let served = Arc::new(AtomicUsize::new(0));
        let served_in_thread = Arc::clone(&served);
        std::thread::spawn(move || {
            let mut start = Some(before_first_reply);
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let n = served_in_thread.fetch_add(1, Ordering::SeqCst);
                if let Some(start) = start.take() {
                    start();
                }
                let count = counts[n.min(counts.len() - 1)];
                let body = format!(
                    r#"{{"status":"ok","service":"minsky-reviewer","inflightCount":{count}}}"#
                );
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (port, served)
    }

    #[tokio::test]
    async fn the_gate_waits_while_reviews_are_in_flight_then_clears() {
        let (port, served) = fake_reviewer(vec![2, 1, 0]);
        let client = reqwest::Client::new();
        let outcome = wait_until_idle(
            &client,
            port,
            REVIEWER_HEALTH_PATH,
            reviewer_is_idle,
            Duration::from_millis(10),
            Duration::from_secs(10),
        )
        .await;
        assert_eq!(outcome, GateOutcome::Idle);
        assert_eq!(
            served.load(Ordering::SeqCst),
            3,
            "the gate must keep polling through both busy answers and stop at the idle one"
        );
    }

    const CEILING_MS: usize = 100;
    const POLL_MS: usize = 10;

    // With no client timers or DNS fallback, the poll sleep is the only
    // timer that can advance paused Tokio time while loopback I/O is pending.
    async fn busy_reviewer(first_latency: Duration) -> (GateOutcome, Arc<AtomicUsize>) {
        let (requested, first_request) = tokio::sync::oneshot::channel();
        let (reply, release) = std::sync::mpsc::channel();
        // Return idle on an extra request so a missing sleep fails instead of spinning.
        let mut counts = vec![1; 1 + CEILING_MS / POLL_MS];
        counts.push(0);
        let (port, served) = fake_reviewer_with_start(counts, move || {
            requested.send(()).expect("first request");
            release.recv().expect("release first response");
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve("localhost", (Ipv4Addr::LOCALHOST, port).into())
            .pool_idle_timeout(None)
            .build()
            .expect("loopback client");
        let wait = wait_until_idle(
            &client,
            port,
            REVIEWER_HEALTH_PATH,
            reviewer_is_idle,
            Duration::from_millis(POLL_MS as u64),
            Duration::from_millis(CEILING_MS as u64),
        );
        tokio::pin!(wait);
        tokio::select! {
            result = &mut wait => panic!("gate exited before first response: {result:?}"),
            request = first_request => request.expect("first request reached the fixture"),
        }
        tokio::time::advance(first_latency).await;
        reply.send(()).expect("fixture awaiting reply");
        let outcome = wait.await;
        (outcome, served)
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_first_busy_probe_can_exhaust_the_ceiling() {
        let (outcome, served) = busy_reviewer(Duration::from_millis(CEILING_MS as u64)).await;
        assert_eq!(outcome, GateOutcome::CeilingReached);
        assert_eq!(served.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_gate_gives_up_at_the_ceiling() {
        let start = tokio::time::Instant::now();
        let (outcome, served) = busy_reviewer(Duration::ZERO).await;
        assert_eq!(outcome, GateOutcome::CeilingReached);
        assert!(
            served.load(Ordering::SeqCst) >= 2,
            "it polled more than once before giving up"
        );
        let elapsed = start.elapsed();
        let ceiling = Duration::from_millis(CEILING_MS as u64);
        assert!(elapsed >= ceiling, "gate gave up early at {elapsed:?}");
        assert!(
            elapsed < ceiling + Duration::from_millis(POLL_MS as u64),
            "gate polled past the ceiling at {elapsed:?}"
        );
    }

    fn ops_body(loops: &str) -> HealthProbe {
        parse_health_body(
            200,
            &format!(r#"{{"status":"ok","service":"minsky-ops","loops":{loops}}}"#),
        )
    }

    #[test]
    fn an_ops_daemon_with_a_loop_mid_run_is_not_idle() {
        assert!(!ops_is_idle(&ops_body(
            r#"[{"name":"adoption-sweeper","isRunning":false},{"name":"package-lifecycle","isRunning":true}]"#
        )));
    }

    #[test]
    fn an_ops_daemon_with_no_loop_running_is_idle() {
        assert!(ops_is_idle(&ops_body(
            r#"[{"name":"adoption-sweeper","isRunning":false},{"name":"package-lifecycle","isRunning":false}]"#
        )));
        assert!(ops_is_idle(&ops_body("[]")));
    }

    #[test]
    fn an_unreadable_ops_body_fails_open() {
        assert!(ops_is_idle(&parse_health_body(
            200,
            r#"{"status":"ok","service":"minsky-ops"}"#
        )));
        assert!(ops_is_idle(&ops_body(r#"[{"name":"package-lifecycle"}]"#)));
        assert!(
            ops_is_idle(&parse_health_body(
                200,
                r#"{"status":"ok","service":"minsky-reviewer","loops":[{"isRunning":true}]}"#
            )),
            "another service's loops say nothing about the ops daemon"
        );
    }

    /// A stand-in ops daemon. Each request is answered with the next
    /// `isRunning` value from `running`, the last one repeating.
    fn fake_ops_daemon(running: Vec<bool>) -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind an ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        let served = Arc::new(AtomicUsize::new(0));
        let served_in_thread = Arc::clone(&served);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let n = served_in_thread.fetch_add(1, Ordering::SeqCst);
                let is_running = running[n.min(running.len() - 1)];
                let body = format!(
                    r#"{{"status":"ok","service":"minsky-ops","loops":[{{"name":"package-lifecycle","isRunning":{is_running}}}]}}"#
                );
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (port, served)
    }

    #[tokio::test]
    async fn the_ops_gate_waits_for_the_running_loop_then_clears() {
        let (port, served) = fake_ops_daemon(vec![true, true, false]);
        let client = reqwest::Client::new();
        let outcome = wait_until_idle(
            &client,
            port,
            OPS_HEALTH_PATH,
            ops_is_idle,
            Duration::from_millis(10),
            Duration::from_secs(10),
        )
        .await;
        assert_eq!(outcome, GateOutcome::Idle);
        assert_eq!(served.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn the_ops_gate_gives_up_at_the_ceiling() {
        let (port, _served) = fake_ops_daemon(vec![true]);
        let client = reqwest::Client::new();
        let outcome = wait_until_idle(
            &client,
            port,
            OPS_HEALTH_PATH,
            ops_is_idle,
            Duration::from_millis(10),
            Duration::from_millis(100),
        )
        .await;
        assert_eq!(outcome, GateOutcome::CeilingReached);
    }

    #[tokio::test]
    async fn the_ops_gate_clears_at_once_when_no_daemon_answers() {
        // Bind and drop, so the port is one nothing listens on.
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .expect("bind an ephemeral port")
            .local_addr()
            .expect("local addr")
            .port();
        let client = reqwest::Client::new();
        let outcome = wait_until_idle(
            &client,
            port,
            OPS_HEALTH_PATH,
            ops_is_idle,
            Duration::from_millis(10),
            Duration::from_secs(10),
        )
        .await;
        assert_eq!(outcome, GateOutcome::Idle);
    }

    #[test]
    fn the_ceiling_covers_the_reviewers_own_drain_bound() {
        // DEFAULT_DRAIN_TIMEOUT_MS in services/reviewer/src/server.ts.
        let reviewer_drain = Duration::from_millis(280_000);
        assert!(REVIEWER_IDLE_CEILING > reviewer_drain);
    }
}
