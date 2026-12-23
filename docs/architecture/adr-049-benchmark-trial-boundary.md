# ADR-049: Isolate each native coding benchmark trial

**The call is to give each stock or Minsky run its own disposable OpenShell sandbox and count every model request it admits, including requests from descendants, until teardown finishes.**

## Status

Proposed

## Context

A paired trial asks what changes when we enable Minsky in the same native coding client.
Both arms need the same task revision, prompt, model, effort, budget, tools and external
restrictions. Each starts from a fresh checkout. Only the intended Minsky integration
changes. A wrapper that disables delegation in one arm changes the comparison.

Trusting just the executable misses what it launches. In a synthetic Claude Code test,
a repository script read a login file with owner-only permissions because it ran as
the same user. In a separate test, stopping the parent left a nested connection alive
until sandbox deletion. Blocking every descendant would also prevent ordinary agent
delegation. Giving a worker a reusable login would let that authority outlive the trial.

## Decision

We bind model access to one trial and let the native client and its descendants share
that trial's permitted destinations and budget. We keep reusable credentials, grading,
request records and control of teardown outside the worker, and protect the active
harness independently of the writable checkout.

## Consequences

- **Fidelity.** Keep native Codex WebSockets and Claude Code HTTPS. Count each admitted
  generation separately, even on a reused socket. Record discovery, upgrades and
  warm-ups separately. Attribute any reported usage from warm-ups to the trial.
  A request admitted by the meter does not prove that the provider completed it.
- **Measurement.** Record native token usage when available, model requests and elapsed
  time per arm. Missing evidence stays unknown. Shared quota is an account guardrail.
  A transport interruption or incomplete accounting leaves the pair unscored. A completed
  attempt with an incorrect patch remains a task failure under the frozen rubric.
- **Lifetime.** Start timing at provisioning. Retire the sandbox, supervisor, workspace
  volume and provider, then close the trial lease and reconcile its requests. Include
  teardown in elapsed time and report shared cluster setup and disposal separately.
  If cleanup cannot be verified, stop further launches and quarantine the pair.
- **Integrity.** Verify protected files and the intended integration before accepting
  evidence. A matching snapshot cannot rule out a transient edit. Keep hidden tests
  and grading authority outside the checkout. Record a guard denial separately from
  the resulting file state and task outcome.
- **Residual risk.** Any permitted descendant can consume the trial budget. Reassess
  that choice before admitting untrusted code. A gateway that inspects traffic can see
  prompts and code. Minimize retained records and exclude payloads and secrets.

The unscored marker edits established feasibility only. This decision grants no
permission to inspect traffic, intermediate subscription credentials, spend money or
launch scored runs. A new run needs an authorized provider path and a verified
subscription-only configuration. Removing a local grant does not revoke it upstream.

## Cross-references

- [Trial accounting](../../evals/agent/accounting.py)
- [Claude Code authentication and credential use](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
- Project records mem#1427 (lifetime and synthetic login tests), mem#1431 (Codex)
  and mem#1432 (Claude Code).
