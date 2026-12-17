# truncated-outcome-read-detector

**Event:** `PreToolUse` (guard-dispatcher, `GUARD_REGISTRY`), matcher `Bash|mcp__minsky__session_exec`
**Mode:** calibration-first — log-only, `denyCapable: false`
**Log:** `.minsky/truncated-outcome-read-calibration.jsonl`
**Override:** `MINSKY_SKIP_TRUNCATED_OUTCOME_READ=1` (plus the shared `MINSKY_HOOK_OVERRIDE` channel)
**Fail posture:** open — a pure string parse; any throw leaves the command untouched

## What it detects

A command that pipes an **outcome-bearing** command into a **positional truncator**:

| Half            | Members                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| outcome-bearing | `minsky session commit`, `session update`, `session pr create`, `session pr merge`, `minsky git push`, `git push` |
| truncator       | `tail`, `head`                                                                                                    |

Both halves are required. Either alone is ordinary.

## Why truncation and not suppression

`terminal-command-best-practices.mdc` already bans `>/dev/null` on a result you must read. The
failure this detector targets suppresses nothing — it runs `minsky session commit … 2>&1 | tail -6`
and reports the push as done off the tail. The push had not landed.

**Suppression is conspicuous; truncation is not.** `>/dev/null` leaves an empty screen. A plausible
six-line tail looks exactly like output that was read, and the field you needed is simply not among
the lines — there is no error to notice, only a gap. This is
`claim-confidence.mdc §Absence in a derived view` applied to your own terminal: the tail is a
derived view, accurate about itself and silent about the question being asked of it.

## The trigger worth internalizing: a mode switch that never switched back

In the typical shape the PREVIOUS commit in the same session used `--json`, and its
`"pushed": true` WAS read. That commit is rejected by the pre-commit lint gate, so the author
switches to non-JSON plus `tail` to see the failure — the right move for diagnosis. After fixing
the warning, the re-run stays in the diagnostic mode.

One command serves two sub-operations that want opposite filters:

- **Diagnosing** a failure — you want the error text, so you truncate toward it.
- **Confirming** an outcome — you want specific fields, so truncation is fatal.

Nothing in the shell marks where you cross back. That is why this ships as a detector rather than
another line of prose asking for recall at exactly the moment attention is on the outcome.

## Deliberately narrow

Does NOT fire on:

- `| grep <field>` or `| jq …` — a **targeted** read is the remedy this detector recommends. Firing
  here would tell the author to stop doing the correct thing. `grep` is deliberately not a
  truncator here for this reason.
- a read-only command truncated the same way (`git log | head -20`) — ordinary; firing would
  produce the unmatchable noise that erodes trust in a detector's true positives.
- an outcome-bearing command with no pipeline.
- a heredoc body that merely CONTAINS the shape. No special handling is needed: the check reads the
  leading command of the pipeline's FIRST stage, which for `cat > f <<'EOF' … EOF` is `cat`. This
  avoids structurally the hazard that heredoc bodies are matchable text.

## Not governed by ADR-024

ADR-024's ladder scopes itself to `UserPromptSubmit` guidance hooks matching behavioral trigger
phrases in the agent's own prose; neither of its axes applies to a command string. It is tempting
to conclude the opposite — that Rung 1's markdown-elision prescription answers the heredoc hazard
— and that is **wrong**: `elideMarkdownNonProse` elides markdown code spans, and a shell heredoc
is not markdown. The sibling `chained-verification-commands-detector` records the same conclusion
for the same matcher class. Recorded here because a future reader reaching for ADR-024 would make
the same mistake.

## Why calibration-first rather than deny

Three command-string guards (`block-bulk-process-kill`, `block-concurrent-bulk-mutation`,
`block-secret-file-read`) ship DENYING, on the argument that a structured command string has no
paraphrase axis so ADR-024's ladder does not govern. That argument does not transfer, and the
difference matters because copying the wrong precedent here would block legitimate work: those
guards match commands that are **categorically wrong to run**. This one matches a command that is
**usually fine** — truncating output is ordinary — and wrong only when the truncated fields were
the ones about to be relied on. That is a precision axis, it needs measuring, and calibration-first
is the right default rather than a scheduling compromise.

Flipping to enforcing is an operator decision, routed via `/calibration-review`.

## Record shape

```json
{
  "timestamp": "…",
  "sessionId": "…",
  "toolName": "Bash",
  "mutatingCommand": "minsky session commit --task 'mt#NNNN' 'msg' 2>&1",
  "filter": "tail",
  "phrase": "minsky session commit --task 'mt#NNNN' 'msg' 2>&1 | tail",
  "outcome": "matched"
}
```

`timestamp` is ADR-028 §D4's spelling; older records carry `ts` instead, and both shared readers
accept either.

`phrase` carries the violation SHAPE rather than the raw command, because a raw command is
near-unique and would satisfy the sweep's distinct-phrase gate by construction, rendering it inert.

## Cross-references

`terminal-command-best-practices.mdc` (the rule this enforces) · `CLAUDE.md §Sequence Dependent
Tool Calls` (the field-reading requirement) · `chained-verification-commands-detector.md` (sibling,
same matcher class) · the `pushed` / `pushUnconfirmed` fields on commit/push results, which exist
and are returned but do not by themselves get read · the bridge memory for this family.

## The enumeration arm

### What changed

The detector's first arm fires when a **state-mutating** command's output is positionally
truncated, and excludes read-only commands on purpose:

> a read-only command truncated the same way (`git log | head -20`) — truncating a read is
> ordinary and firing on it would produce the unmatchable noise that erodes trust in a
> detector's true positives

That exclusion is correct for a **sample** and wrong for an **enumeration**. The distinction is
not read-vs-mutate:

| Shape       | Example            | Are the dropped lines part of the question? |
| ----------- | ------------------ | ------------------------------------------- | ------------------------------------------------------------------ |
| Sample      | `git log           | head -20`                                   | No — you want the recent few. Nothing is concluded about the rest. |
| Enumeration | `minsky mcp --help | head -15`                                   | **Yes** — the listing exists to answer "what is the complete set?" |

Truncating an enumeration manufactures an absence, and the absence is what the next claim rests
on. So the arm keys on the first stage carrying `--help`, independent of the mutating-command
patterns.

### Originating incident (2026-08-16)

An agent enumerating the `mcp` subcommand set runs `bun src/cli.ts mcp --help | head -15` and
`minsky mcp --help | head -12`. Because Commander wraps long descriptions, a dozen lines hold far
fewer than a dozen commands, and `proxy` and `shim` fall below the cut. The agent concludes
neither is registered and begins drafting that into a task spec as evidence that a config
migration rewrites user entries to a command that does not exist — a serious claim about a
feature's safety, resting entirely on lines a `head` removed. The untruncated run
(`sed -n '/Commands:/,$p' | grep -E '^\s+[a-z]' | awk '{print $1}' | sort -u`) falsifies it in one
call.

The failure belongs to the `family:assertion-without-verification` family.

### Why bare `-h` is excluded

`-h` is widely a _value_ flag rather than a help flag — `ls -h`, `du -h`, `sort -h` all mean
human-readable. Including it would fire on `ls -lh | head -20`, which is a textbook sample and
exactly the false positive the read-only carve-out exists to prevent. `--help` has no such
collision. Two regression tests pin this.

### Precedence

A command matching both arms reports `outcome`. Not a real invocation (`session commit --help`
does not commit), but asserted rather than left to branch order: the discarded confirmation
fields are the costlier warning of the two.

### Attention cost

The `outcome` branch renders longer than the `enumeration` branch — 508 vs 352 chars with the
same command interpolated, as measured — so `renderWorstCase()` stays posed on `outcome`
and the guard's declared ceiling is unmoved. The command string remains the one unbounded axis,
which is why `guard-feedback-shape.test.ts` classifies this probe a saturated SAMPLE rather than
a proved ceiling.
