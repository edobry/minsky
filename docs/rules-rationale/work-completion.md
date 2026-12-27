# Work Completion — extended rationale

> Extracted from `.minsky/rules/work-completion.mdc` (a corpus trim). The compiled rule
> corpus carries only the per-turn directive; this file holds the incident narratives and
> extended cross-reference detail that motivated each section. Nothing here changes agent
> behavior — the directive text in the rule is the complete behavioral contract.

## External self-resolving waits: arm a watcher, don't delegate to the operator

**Why this section lives in `work-completion.mdc` rather than `decision-defaults.mdc`:** its
recommended sibling home was already near the per-rule 15,000-char compile ceiling; this section
fits thematically as another don't-hand-to-the-human-what-the-agent-can-do instance.

**Family kinship** (don't hand the human what the agent can do itself): `§Probe before deferring`
(`user-preferences.mdc`); the stop-at-handoff family; and
"long-paused subagent ≠ dead". This is the external-dependency-wait
instance — distinct from capability-deferral and from chain-walk-stop.

**The failure this prevents:** 3 merge-ready PRs blocked by a GitHub API 503 while the agent
delegated the wait instead of arming a poll. See
`feedback_external_self_resolving_wait_arm_a_watcher_not_delegate_to_operator`.

**Correct shape:** "GitHub is 503ing — I've armed a 30s background poll and will resume the
merge on recovery, no action needed from you."

### Choosing the wait

First name the event that actually unblocks the work, then ask who already owns reporting it.
A watcher added beside an existing notification buys nothing and costs a request per tick. Cancel
a redundant one that is already running, including a still-active tool cell.

| Case                                       | Mechanism                                                         | What it requests upstream                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An owner has already promised notification | None armed                                                        | Zero GitHub requests.                                                                                                                                                                                                                                                                                                                                                             |
| Unowned review                             | `session_pr_wait-for-review`                                      | One `pulls.get` for the PR creation time when `since` is omitted. Each poll: every page of `pulls.listReviews` (review bodies included), `pulls.get` for the head, then `pulls.get` plus `repos.listActivities` (or `repos.getCommit`) for the head's time. On timeout, one more round and one CI read (the requests of one CI poll). No diff, issue comments or inline comments. |
| Unowned CI                                 | `session_pr_checks` with `wait: true`                             | Each poll (30s by default): `pulls.get`, every page of `actions.listWorkflowRunsForRepo` for the head, `checks.listForRef`, `repos.getCombinedStatusForRef`. When everything passed, one more `pulls.get` for the merge state. No diff or comments.                                                                                                                               |
| One-off status read                        | `session_pr_get` without `reviews` or `content`                   | `pulls.get`, plus `pulls.list` to find the PR. Without a session for the PR, `pull_request_read` with method `get` returns the one PR object.                                                                                                                                                                                                                                     |
| Content review (not a wait)                | `session_pr_review_context`, or `pull_request_read` diff/comments | The diff, comments and review bodies. Read them once, when you intend to review them, never inside a wait.                                                                                                                                                                                                                                                                        |

The two session waits are not free: the review wait downloads review bodies on every poll even
though the result it hands back is trimmed. They are the narrowest waits that exist for those
events, and both are bounded by a timeout.

**Filtering afterwards does not reduce the fetch.** `jq`, a field selection in a script, or any
other local projection runs on a response that has already been downloaded. It can shrink what
reaches the conversation, but not what was requested or transferred, and a wait repeats that cost
on every tick. To fetch less, make a call that asks for less.

### Merge is not activation

A merged PR does not establish that an installed hook or a deployed change is active. The hook
still has to be installed where the agent runs, and a deploy still has to finish. When the work is
blocked on behaviour, the unblocking event is the activation, so a loop that watches for the merge
watches the wrong thing even when it is cheap.

The originating incident: an existing owner had promised to report when an installed guard was
active, and the agent started a 45-second loop over a full-PR fetch anyway. One cached snapshot of
that fetch was recorded at about 48,000 characters, mostly diff and comments, of which the loop
needed only the state. The directive then in force asked for a background poll and said nothing
about existing owners or about what the poll read.

## Temporary mechanism budget

**Why:** the `gh api PUT /merge` bypass for self-authored bot PRs
was framed in `feedback_gh_api_bypass.md` as "Escape hatch — not a default path."
Over 3 weeks it became the dominant merge mechanism (~17+ PRs, ~5/week). Four memory entries
observed "the bypass is becoming load-bearing" without escalating. The structural unblockers
sat in TODO/PLANNING the entire
time. The prioritization loop had no measurement variety for _operational pattern frequency over
time_ (Ashby).

See `feedback_temporary_mechanism_budget.md` for the bridge memory.

### How to apply

- When **writing** a memory or doc that names a workaround: include a budget. Format suggestion: `**Budget:** retire when <count> in <window> exceeded; tracking task: mt#NNNN.`
- When **reading** such a memory at use-time: count uses and check against budget. If exceeded, escalate before applying.
- **Ground threshold numbers in observed cadence, not generic defaults.** The 5-day default is calibrated to Minsky's actual loop frequency (~1/day workaround invocation, ~3/day total feedback-memory creation, multi-per-day task status changes). When defining a new budget, check the cadence of the specific signal first (calibration data files, memory mtimes, PR merge timestamps); pick a window where 2 events on the same pattern is unambiguously a signal, not noise.
- Until the structural detector (the attention-allocation noticer) exists, this is checklist-driven discipline.

## Recovery layer spec discipline

**Why:** a periodic-sweeper spec described what it does
(detect missed reviews + retrigger) but did not enumerate which silent-reviewer modes it covers
vs. doesn't. The implicit framing was "the silent-reviewer class is now covered." In reality the
sweeper runs in-process via `setInterval` _after_ drizzle migrations apply, so it is structurally
unable to recover when the service can't start (the actual failure mode). The sweeper task was marked
DONE → silent-reviewer class declared "covered" → the alerting and webhook-diagnosis tasks sat in
PLANNING for ~6 days → the very class they would have caught (service-down) crashed the reviewer
service silently for ~107 hours.

**Enumeration with no reader:** the discipline above can be
followed and still fail — a spec correctly enumerated `## Does NOT cover` (a top-level heading; the
canonical `### Does NOT cover` form is a subsection, but the reviewer instruction below is
heading-level-agnostic) with an entry stating non-commit authorization asks would "never" be
auto-closed. The shipped implementation closed them anyway and documented the
divergence as intentional in the changed file's own header comment. Every existing gate —
including the reviewer's `submit_spec_verification` Success-Criteria check — passed, because
none of them read the `### Does NOT cover` list at all; it existed only as prose. Cost: an
unanswered operator authorization ask was silently auto-closed when its parent task
merged. The behavior was fixed, and the process gap is closed by the
Mechanism subsection below.

### How to apply

- When **authoring** a recovery-layer task spec: include both subsections. List failure modes by name, not by area. If a failure mode lacks an owner task, file the owner task before marking the recovery-layer task READY.
- When **reviewing** a recovery-layer PR: verify the runtime behavior matches the spec's `### Covers` list. If the implementation can't actually recover from a listed mode, fix or move to `### Does NOT cover`. Separately, verify the implementation does NOT violate any `### Does NOT cover` entry — this is a mechanical instruction to the reviewer (see Mechanism below), not left to reviewer discretion.
- When **transitioning** a recovery-layer task to DONE: confirm every `### Does NOT cover` entry has an owner task and that those owners are at least READY. A DONE recovery-layer task with PLANNING-status non-coverage owners is the false-completion pattern.

### Mechanism: who consumes the `### Does NOT cover` enumeration (mt#3217)

The enumeration requirement above has a consumer: `services/reviewer/src/prompt.ts`'s
`submit_spec_verification` instruction (both the tool-emission and prose output-format variants)
walks each `### Does NOT cover` / `## Does NOT cover` entry, one verification call per entry,
using the same Met/Not Met/N/A contract already used for Success Criteria:

- **Met** — the diff's actual behavior leaves that case alone.
- **Not Met** — the diff's actual behavior violates the carve-out. A code comment documenting
  the violation as intentional is explicitly NOT accepted as evidence of compliance — this is
  the exact shape the mechanism targets.
- **N/A** — a later Success Criterion or Acceptance Test explicitly supersedes the carve-out.
  This defers to the reviewer's existing section-precedence hierarchy (Principle 12,
  `prompt.ts:193`) rather than amending it: a carve-out written at
  planning time still cannot out-rank a later, deliberate scope change — the exact staleness
  failure mode that hierarchy exists to prevent.

A "Not Met" carve-out forces `REQUEST_CHANGES` through the existing `conclude_review`
instruction — no new merge gate or schema change is needed. Whether a carve-out is ALSO
restated as a testable Acceptance Test (the "acceptance-test convention") is good practice where feasible, but is not the hard gate — the
reviewer verifies carve-out entries directly against the diff regardless of whether they were
restated as an AT, so an author who forgets to add a matching AT does not lose coverage.

## Invocation path required for event/poll mechanisms

Full incident detail behind the three failure shapes:

- **Nothing calls it.** `pr_watch_run` shipped complete (polling logic, DB state,
  GitHub API client), but the production `pr-watch.ts` adapter wired a `stubGithubPrClient` that
  returns null/[]/[] for every query instead of a real Octokit-backed client, and no scheduler
  called `pr_watch_run` periodically. The mechanism existed but never fired.
- **It runs; a dependency inside it is dead.** A hook fired on every SubagentStop, but
  its domain import threw — 0 of 62 rows carried any column it owned, for two weeks. A
  post-merge scan fired on every merge; its transcript load threw, was swallowed by
  `catch { return null }`, and null means "nothing to do" — it never ran. Harder than the first
  shape: no missing caller to grep for, no error to find.
- **The change REMOVES the signal a consumer depended on.** The originating case was
  a DESIGN that stopped a behavior, not a line that deleted a call — which is why the prose bullet
  covers it and the diff-anchored surface below cannot. The inverse of the first shape and
  invisible to it: nothing new is uninvoked, so there is no missing caller to grep for. The
  removal is usually CORRECT; the finding is the missing account of what consumed the signal.

The hook slice is mechanized by
`custom/require-hook-domain-bootstrap` (`code-style.mdc`).

The third shape has a merge-time calibration surface
(`.minsky/hooks/consumer-account-evidence.ts`), log-only per the ADR-024 ladder — it
never denies. It fires on a PR touching `src/`, `packages/` or `cockpit-tray/` (NOT `scripts/`: a
one-shot script exits to set its own status code, and nothing supervises it) whose diff removes —
or newly guards — a call from a closed token set: `process.exit(`, an emit
(`.emit`/`.tryEmit`/`recordDisconnect`/`sendLoggingMessage`), a close
(`.close`/`.unlisten`/`.unwatch`/`.unsubscribe`), or a state-file write (`local-mcp.json`,
`*-state.json`). A bare `return`/`throw`, `console.*`, and `clearInterval`/`clearTimeout` are
deliberately excluded — stopping your own timer signals nobody else. The PR discharges it with a
`Consumer account:` section naming what consumed the signal and what replaces it.

### How to apply

- **Authoring:** add an `### Invocation path` subsection naming (a) what starts it, (b) where the wiring lives, (c) what config controls it.
- **Implementing:** verify production wiring by searching production callsites, not just the handler. A stub reachable from production code is a silent failure; stubs belong only in test seams.
- **Reviewing:** grep the entry point for a non-test, non-stub caller — and where normal output is "nothing", ask what distinguishes _found nothing_ from _never ran_.
- **Evidence test** (what caught both above): find a positive artifact — a row, a file, a log line — proving the mechanism has EVER succeeded in production.
