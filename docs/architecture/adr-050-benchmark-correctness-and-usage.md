# ADR-050: Separate benchmark correctness from request usage

**Keep a verified correctness result when request counts disagree and report the affected attempt’s usage as unknown.**

## Status

Proposed

## Context

A blind grader evaluates a submitted change. A separate meter records requests
through teardown. A receiver can observe a message after the last meter snapshot.
In a forced gateway restart, the sender and test receiver agreed on 182 deliveries,
while the replacement gateway's last view covered 149. This test used a fake
provider. It cannot tell us how often ordinary runs lose counts.

Discarding both task outcomes for that discrepancy could change the measured
success rate if one condition has longer runs or more requests.

## Decision

This amends only the incomplete-accounting clause in
[ADR-049](adr-049-benchmark-trial-boundary.md). The supervisor must still
attempt to account for every request, including those made by child processes.

When only the request counts disagree, preserve both blind verdicts, including
failures. Require independent confirmation of the intended conditions, submitted
change, access cutoff and cleanup. Keep both original counts and the reason under
operator control. Mark that attempt’s usage unknown and leave the pair out of
usage and efficiency comparisons.

A count discrepancy cannot excuse a transport interruption, crossed trial
identities, an unresolved completion or invalid grading evidence. If access or
cleanup is uncertain, withhold the pair and prevent the next launch.

## Consequences

Reports must distinguish the number of pairs with verified outcomes from the
number with comparable usage. Unknown usage contributes neither a zero nor an
estimate. Timing keeps its own eligibility check. Blind graders need no access to
meter records or client labels.

## Cross-references

- [Paired comparison and release rules](../../evals/agent/PAIRED_COMPARISON.md)
- [Offline launcher controls](../../evals/agent/PAIRED_LAUNCHER.md)
