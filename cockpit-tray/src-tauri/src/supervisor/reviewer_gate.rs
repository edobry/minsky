//! The reviewer's stop gate (mt#5352).
//!
//! The reviewer runs reviews that take minutes, each through a `claude` CLI
//! child in the reviewer's own process group. The supervisor's stop path sends
//! SIGTERM to that group and then SIGKILLs the direct child immediately, which
//! is right for the cockpit and the MCP daemon and wrong for a reviewer that is
//! halfway through a review: the review dies, and its recovery waits on a
//! 3-minute in-flight marker plus a sweeper tick of up to 10 minutes.
//!
//! So a reviewer stop or restart first waits until the reviewer reports no
//! in-flight reviews (`inflightCount` on `/health`), bounded by
//! [`REVIEWER_IDLE_CEILING`]. Once idle, the existing stop path is safe as it
//! stands: the group holds no `claude` children, and the reviewer's own
//! SIGTERM drain settles at once and exits.
//!
//! The wait runs on a spawned task, never inline in the supervisor loop: that
//! loop is single-threaded, and an inline wait of minutes would stall
//! supervision of every other daemon. Same pattern as the `AutoRestart`
//! turn-active gate (mt#3048).

use std::time::Duration;

use super::daemon_core::{probe_health, HealthProbe};
use super::registry::{REVIEWER_HEALTH_PATH, REVIEWER_SERVICE};

/// How often the gate re-reads `/health` while reviews are in flight.
pub(crate) const REVIEWER_IDLE_POLL: Duration = Duration::from_secs(2);

/// The longest the gate waits before stopping the reviewer anyway.
///
/// Derived from the reviewer's own drain bound, `DEFAULT_DRAIN_TIMEOUT_MS`
/// (280s, `services/reviewer/src/server.ts`), which was sized to cover one
/// review; the margin covers the poll interval. A review still running past
/// this is presumed stuck, and boot recovery plus the sweeper pick it up.
pub(crate) const REVIEWER_IDLE_CEILING: Duration = Duration::from_secs(290);

/// What a stop or restart of the reviewer does once the gate clears. Recorded
/// on the entry rather than carried by the background task, so a later click
/// replaces an earlier one and the latest operator intent is what runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GatedOp {
    Stop,
    Restart,
    OperatorRestart,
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

/// Wait until the reviewer on `port` is idle, or [`REVIEWER_IDLE_CEILING`]
/// elapses.
pub(crate) async fn wait_for_reviewer_idle(client: &reqwest::Client, port: u16) -> GateOutcome {
    let deadline = tokio::time::Instant::now() + REVIEWER_IDLE_CEILING;
    loop {
        let probe = probe_health(client, port, REVIEWER_HEALTH_PATH).await;
        if reviewer_is_idle(&probe) {
            return GateOutcome::Idle;
        }
        if tokio::time::Instant::now() >= deadline {
            return GateOutcome::CeilingReached;
        }
        tokio::time::sleep(REVIEWER_IDLE_POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::daemon_core::parse_health_body;

    fn reviewer_body(inflight: &str) -> HealthProbe {
        parse_health_body(
            200,
            &format!(r#"{{"status":"ok","service":"minsky-reviewer","inflightCount":{inflight}}}"#),
        )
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

    #[test]
    fn the_ceiling_covers_the_reviewers_own_drain_bound() {
        // DEFAULT_DRAIN_TIMEOUT_MS in services/reviewer/src/server.ts.
        let reviewer_drain = Duration::from_millis(280_000);
        assert!(REVIEWER_IDLE_CEILING > reviewer_drain);
    }
}
