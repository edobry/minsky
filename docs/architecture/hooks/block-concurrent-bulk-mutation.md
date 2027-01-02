# block-concurrent-bulk-mutation

Denies invoking a repo script in its EXECUTE mode while another process is already running that
same script.

- **Event / matcher:** `PreToolUse` on every tool that runs a shell command (`SHELL_COMMAND_TOOL_NAMES`), routed through the guard
  dispatcher's `GUARD_REGISTRY` (ADR-028 D1).
- **Posture:** denies. Not calibration-first — see [Why it denies](#why-it-denies).
- **Override:** `MINSKY_ALLOW_CONCURRENT_BULK_MUTATION=1`.

## What it checks

Two steps, in order:

1. **Trigger (pure).** Does a top-level segment of the command invoke a `scripts/<name>.ts` AND
   carry an execute-class flag (`--execute` or `--apply`) as a whole argument? Segment splitting is
   quote-aware (shared with `chained-verification-commands` via `command-shape`), so a separator or
   a flag inside quotes can neither manufacture nor suppress a match.
2. **Probe (impure).** `pgrep -f <script basename>`, then `ps` on the returned pids for elapsed
   time. Any live process other than this one denies. The notice includes the process ID and
   elapsed time. The guard never requests the other process’s arguments from `ps` because
   they can contain credentials.

Matching on the **basename** is deliberate: two runs of one script may spell the path differently
(one relative, one absolute), and the basename is what makes them the same script.

## Why the trigger is not a curated script list

A maintained list of bulk-mutation script paths would over-fire less than `--execute` alone, so it
looks attractive. Measured: **30 scripts** under `scripts/` accept `--execute`, and some are
plainly benign (`smoke-*`, `verify-npm-pack-install`).

That measurement inverts the conclusion rather than supporting it. The deny condition is not _this
script is dangerous_ — it is _a second copy of this script is already running_, which is near-never
intended for a smoke test exactly as much as for a backfill. Keying on the concurrency removes the
need for a list, and with it the list's failure mode: a newly added script sitting silently outside
the guard.

## Why it denies

The repo-wide observer convention is calibration-first, aimed at heuristics with a real
false-positive surface — trigger-phrase matching over agent prose, where the corpus is unproven.
This check has no such surface: a structured command string against a fixed flag set, then a yes/no
question to the process table. No paraphrase axis, no judgment. Same matcher class as
`block-secret-file-read`'s secret-emitting-script check, which also ships straight to deny.

The cost asymmetry agrees. A false positive costs one override on a command the operator re-runs
immediately; a false negative is a second writer on production state.

## Fail-open, deliberately

If the process probe throws, the guard returns **no** processes and the command proceeds. An
unreadable `ps` must not be indistinguishable from a real collision — this guard exists to catch a
duplicate run, not to stand between the operator and their tooling.

## Canary

The registry canary expects `calibration`, not `deny`, and that is not an oversight: the deny
depends on the host's process table, which a canary cannot arrange without actually starting a
second process. So the canary exercises the real (pure) trigger and stops — `run` short-circuits in
canary mode before the probe, so no canary shells out. The deny path's coverage lives in
`block-concurrent-bulk-mutation.test.ts`, where the probe is injected.

## Originating incident

Every other duplication gate in the repo binds to a **task-graph** surface (`parallel-work-guard`
on `tasks_create`/`session_start`/`tasks_dispatch`, `/plan-task` gate (g), the duplicate-check
record, the duplicate-signature scan). The **execution** surface had none, so an agent could run
`bun scripts/<backfill>.ts --execute` against production while another actor was already running
the identical script, leaving two concurrent writers on one production table. Both runs exit 0;
the collision surfaces only by chance, for example when an unfamiliar PID appears in `pgrep`
output while tailing the log. The "bulk mutations require a task wrapper" rule is prose, and
nothing else enforced it at execution time.

The reasoning error behind it: an approval answers _may this be done_; it never answers _is it
already being done_. The denial message carries that correction, including the second-order tell
of misidentifying the running process's owner by reading a peer session's log **filename**.

## Cross-references

- `hook-files.mdc` — the gate index entry.
- ADR-028 D1 — the dispatcher/registry design this registers under.

## "Invoking" is literal

The script must sit in COMMAND POSITION with the flag after it, and a newline separates segments.
Earlier the two questions were asked independently of one SEGMENT, so a command that merely
MENTIONED a script beside an unrelated `--execute` denied: a heredoc body documenting a test
command, or a script path passed as `--spec-file`.

It is the first execution-surface member of the duplication-gate family, every other one of which binds to a task-graph surface (mem#999).
