# block-bulk-process-kill

**Event:** PreToolUse, on every tool that runs a shell command (`SHELL_COMMAND_TOOL_NAMES`) · **Posture:** denies ·
**Override:** `MINSKY_ALLOW_BULK_PROCESS_KILL=1`

## What it denies

- `kill` naming **three or more** PIDs (`BULK_PID_THRESHOLD`).
- `pkill` / `killall` naming a process in `INTERACTIVE_PROCESS_CLASSES` — `claude`, `node`,
  `bun`, the shells, the terminals, `ssh`, `tmux`, the editors.

It does **not** fire on a one- or two-PID kill, on `kill -0` / `kill -s 0` (liveness probes), or
on `pkill`/`killall` against an ordinary process (a stuck test runner, a dev server).

## Why it exists

The operator-deferral family's detector covers the **defer path**: prose in which the agent hands
a fixable thing to the operator. The **act path** emits no prose. The agent decides a capability
is unavailable and quietly builds around it, and the only trace is the workaround.

The failure mode this guards against: asked to **move** a set of live Claude Code sessions into
separate windows, an agent probes one channel (AppleScript's `move`, which returns OK and
silently does nothing), reads that as "the capability does not exist", and proposes `kill` on
every live session to destroy and recreate them. A non-destructive move (the iTerm2 Python API's
`Window.async_set_tabs()`) existed all along.

Two rules cover this in prose:

- `claim-confidence.mdc` — a negative bounded to one channel is a finding about THAT CHANNEL.
  "Run one search for the CAPABILITY itself, not the mechanism you already ruled out."
- `user-preferences.mdc §Probe before SELF-IMPROVISING` — the act-path variant of
  probe-before-deferring.

This guard is the deterministic layer under them, at the moment the destruction would happen.

## Why it denies rather than shipping calibration-first

The repo's calibration-first convention (ADR-024) targets heuristics with a real false-positive
surface — trigger-phrase matching over agent prose, where the corpus is unproven. This check
compares a structured command string against a fixed shape: no paraphrase axis, no judgment. That
is the same matcher class as `block-concurrent-bulk-mutation` and the process-listing check on
`block-secret-file-read`, which ship straight to deny.

The cost asymmetry agrees. A false positive costs one override on a command the operator can
immediately re-run. A false negative costs the working set.

## Known recall limits (misses, never false fires)

- **Expanded PID lists.** `kill $(pgrep -f claude)` names no literal PIDs, so the count cannot be
  taken and the guard is silent.
- **Process classes outside the list.** Deliberate: the list is about which targets constitute a
  working set, not about which verbs are dangerous.
- **PIDs the agent itself backgrounded.** Not excluded. The hook input carries no record of which
  PIDs the agent spawned, and inferring it from the process tree would be a guess with a silent
  failure mode — so the override covers the case.

Each of these degrades recall in the same direction as `chained-verification-commands`' documented
stale-pattern-list note: a miss, never a wrong deny.

### Retired recall limit: a redirection displacing the target

`pkill`/`killall` targets and `kill` PID counts are read after redirections are removed from the
argument list, so output plumbing never changes the verdict:

| Command                     | Target the guard reads | Denied |
| --------------------------- | ---------------------- | ------ |
| `pkill -f node`             | `node`                 | yes    |
| `pkill -f node 2>/dev/null` | `node`                 | yes    |
| `pkill -f node > /dev/null` | `node`                 | yes    |

The same argument list feeds `findKillInvocation`, which counts targets for `operator-deferral`'s
act-path surface, so `kill 4821 > /dev/null` counts one target there as well.

The removal happens at tokenization: `stripRedirections` strips redirections from the argument
list inside `eachKillSegment`, so every consumer sees the same arguments, and `isTargetToken` is
only a flag test. Keeping the redirection rule in one place is what stops the two consumers from
disagreeing about the same command.

A class the guard deliberately misses (`pkill -f minsky-mcp`) still misses with or without a
redirect; a regression test pins that.

## Relationship to the detector

`operator-deferral-detector`'s **surface F** (act-path workaround) records the same shape as an
observation — a destructive action in a turn with no capability search — and writes it to the
family's evaluation stream so the miss rate stays measurable. The detector cannot be the
load-bearing half: it ships `INJECTION_ENABLED = false`, so even a correct fire emits nothing to
the agent in the turn that matters. This guard is what actually stops the call.

## Cross-references

`hook-files.mdc` (index entry) · `docs/architecture/hooks/operator-deferral-detector.md`
(surface F) · mem#707 R8 · ADR-024 (the ladder this guard sits outside).
