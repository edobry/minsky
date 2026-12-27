# cli-mcp-substitution detector

**Event:** `PreToolUse` · **Matcher:** every tool that runs a shell command (`SHELL_COMMAND_TOOL_NAMES`) · **Posture:** advisory —
**injects** an `additionalContext` warning, never denies · **Override:**
`MINSKY_ALLOW_CLI_SUBSTITUTION=1` · **Family:** `family:operator-deferral-detector`

The posture is advisory, not log-only: `run()` returns `additionalContext` on every matched,
unsuppressed scan, and the dispatcher pushes it with no gate on the registration's declared
`effects`. It never denies.

## What it catches

A shell command that invokes the Minsky CLI for a command which has a
registered `mcp__minsky__*` equivalent, when any of:

- **no `mcp__minsky__*` call has succeeded** in the session; or
- **an `mcp__minsky__*` call ERRORED since the last success** — direct evidence the surface broke,
  so the very next substitution fires; or
- **it is the SECOND or later such substitution since the last success.**

A permission DENIAL is none of these: the operator refused one call, and the request reached the
harness, so the surface is demonstrably up. It neither proves success nor counts as a failure.

`decision-defaults.mdc §Missing MCP tool` states the policy — "bash-before-MCP, MCP erroring for
it, no tool+bash denied" → escalate with capability+gap and four options. This detector is its
enforcement.

## Why the family's existing containment missed it

The operator-deferral family's ACT path is otherwise covered only by `block-bulk-process-kill`,
whose trigger is a destructive verb (`kill`/`pkill`/`killall`) in a turn with no capability search.
An agent that concludes a tool surface is unavailable and **rebuilds** it out of CLI calls destroys
nothing, defers nothing, and says nothing. It reads as diligence, which is exactly why no other
surface sees it.

The failure mode is the gap in one line — the act-path family is wider than the kill verb: a run of
`Bash` calls reconstructing `tasks get|spec get|status set|edit`, `memory get|patch`,
`tools asks list|get`. Durable writes that take that path bypass every PreToolUse guard bound to the
MCP tool names as a side effect, a cost a report like "I used CLI equivalents throughout"
understates.

## Why the trigger is tool-call state

Surfaces A–E of `operator-deferral-detector` key on prose. The act path emits none. ADR-024
§Context names adding another phrase family as the arms race to stop, so both legs here are facts
about what the session DID:

1. the command resolves to a registry command id that has an MCP form, and
2. `extractToolUseNames` finds no `mcp__minsky__*` call in the transcript.

There is no paraphrase axis, so **ADR-024's ladder does not govern this detector** — Rung 2
(embedding recall-widening) is not merely unlicensed but meaningless against a command string. Its
sibling `truncated-outcome-read-detector` has the same matcher class and the same conclusion.

## The one excepted command

The background review wait, `minsky session pr drive --task|--session-id <id>
--review-timeout-seconds <n> --checks-timeout-seconds <n>`, run with `run_in_background: true`, is
neither warned about, recorded nor counted as a substitution. An MCP call holds the turn, so no MCP
tool stands in for it. The same command in the foreground, or with anything added, is judged like
any other.

## The equivalence oracle

`src/generated/completion-manifest.json` carries a `commandId` on every CLI leaf generated from the
shared command registry. The MCP tool name is a pure transform of that id — the MCP adapter
registers each command under `name: command.id`
(`src/adapters/mcp/shared-command-integration.ts:533`) — so `tasks.status.set` is
`mcp__minsky__tasks_status_set`.

Reading generated JSON is what keeps this hook off the domain layer. A PreToolUse hook that imported
the registry would owe `ensureHookDomainBootstrap()` — config init plus a DB-capable provider
resolve — on **every** `Bash` call, per `custom/require-hook-domain-bootstrap`.

**Absence is an answer, not a lookup failure.** A leaf with no `commandId` is a command with no MCP
equivalent, and never fires.

### The mapping is not a plain id split

`CategoryCommandHandler`'s path builder
(`src/adapters/shared/bridges/cli/category-command-handler.ts:192-218`) mounts every command under
its lower-cased category, then branches: an id that already starts with `<category>.` is stripped
and split (`tasks.status.set` / `TASKS` → `minsky tasks status set`), while one that does not is
split whole underneath the category name (`asks.list` / `TOOLS` → `minsky tools asks list`). The
leaf name is appended when it does not match the last id segment.

`findNodeByCommandId` in `scripts/build-completion-manifest.ts` reproduces that candidate order and
confirms each candidate against the Commander tree the CLI actually built, rather than importing the
private method. Drift is bounded by construction: an unresolved candidate under-reports coverage; it
never stamps a wrong id. Measured when the manifest builder was written: **227 stamped, 0
unresolved.**

## Suppression, and why it is still recorded

After a successful `mcp__minsky__*` call, the NEXT CLI invocation is treated as a deliberate choice
and the detector stays silent — but writes a `suppressed-mcp-in-use` calibration record anyway, so
the suppression's own miss rate stays measurable. This follows the evaluation-stream convention the
operator-deferral surfaces already use.

### The suppression was monotonic, and that inverted the guard

A rule of "once ANY call has succeeded, stay silent" for the rest of the session inverts the guard.
Over 11,063 calibration records under that rule: 10,544 `clean`, 514 `suppressed-mcp-in-use`, and
**5** `matched`. All 5 fires were `memory.get`, and in **5 of 5** sessions the fire was that
session's OPENING record while every later record in the same session was suppressed.

So under a monotonic rule the guard's entire reachable window is the interval before a session's
first successful MCP call. The class it exists to catch — _MCP worked, then stopped, and the agent
rebuilt the surface out of CLI calls_ — happens strictly after a success, which is to say strictly
inside the muted region.

**Why the rule is a run counter and not a staleness signal.** There is no observable "MCP went away"
event available here:

- The harness's disconnect notice is injected into model context and **never written to the
  transcript** — zero non-assistant entries carrying it across the 120 most recent transcripts. A
  matcher on it could never fire (a can't-fail probe).
- In the originating failure the agent stopped calling MCP rather than getting errors, so there is
  no failed call either. "Suppress unless a later call FAILED" would not catch it.

That leaves the substitution RUN as the only signal in tool-call state. Operator decision: fire from
the **second** substitution since the last success. A successful call resets the run, EXCEPT when
that call is itself the substitution (`session_exec` running the Minsky CLI is both), which would
otherwise let a rebuild burst clear its own counter at every step.

**Measured against the monotonic rule.** `scripts/replay-cli-mcp-substitution.ts` replays real
transcripts through both rules. Over the 60 most recent transcripts in this project: 320
substitutions, 44 firing under both rules, 135 suppressed under both, **141 newly firing** — 44 →
185 total, concentrated in 15 of 60 sessions, with the top 3 accounting for 100 of the 141. Those
three were inspected by hand and are the target class outright: sustained `minsky tasks spec get` /
`tools asks list` / `refs status` / `memory get|patch|create` bursts, i.e. the whole surface rebuilt
through the CLI.

The calibration log CANNOT size this change — it records substitution events but not the MCP
successes that reset the counter, so it yields only an upper bound (467 of 529, 88%) that assumes
every reset away. Replay the transcripts instead; the script exists for that reason.

Fires carry `reason` (`no-mcp-success` | `substitution-run`) and `substitutionsSinceLastSuccess`, so
a calibration pass can rate the two branches apart rather than reading one blended rate.

## What it does NOT cover

- **A non-Minsky tool surface going missing** (github MCP, chrome-devtools). Same root, different
  registry; no current owner, and the github-MCP instance is tracked specifically without
  generalizing.
- **The deferral-PROSE path** — `operator-deferral-detector` owns that.
- **Whether the substitution was RIGHT.** The claim is only that it happened with the MCP surface
  unused; a correct substitution, announced to the operator, should read as a clean fire.
- **Commands with no MCP equivalent** — structurally excluded by the missing `commandId`.

## Implementation notes worth keeping

- **Path-qualified invocation.** `leadingTokenOf` returns the whole token, and `.mcp.json` itself
  launches `/Users/<user>/.bun/bin/minsky`. The leading token is basenamed.
- **`minsky compile` DOES have an MCP form.** `mcp__minsky__compile` exists, so firing on it is
  correct. The genuine no-equivalent negatives are category containers (`minsky tasks`), which
  carry no `commandId`.

## A canary is run through the WHOLE dispatcher — keep it read-only

This guard's canary is a read (`tasks get`), not the originating failure's literal command
`bun run src/cli.ts tasks status set "mt#NNNN" BLOCKED --json`. The state-mutating form hung
`guard-feedback-shape.test.ts` outright: 12/12 passing in 3.7s became a `beforeAll` timeout at 60s
with **zero** tests run.

The cause is not this guard. `run-guard-canaries` feeds each canary input through the real
dispatcher, so EVERY guard registered on the same matcher also runs against it — and a canary
naming a state-mutating Minsky command reaches a sibling's DB-backed probe, which hangs when no
database is reachable. Changing the canary to a read restored 12/12 in 3.2s with no other change;
the guard's own 26 tests were green throughout, which is why the failure looked unrelated to it.

Two things follow for anyone adding a guard here. **Prefer a read-only canary** — it must exercise
your matcher, not perform meaningful work. And when the shape test starts timing out after you add
a registration, suspect the canary INPUT before the guard code: disabling this guard via its
override changed nothing, because the guard was never the thing running.

## Cross-references

`decision-defaults.mdc §Missing MCP tool` (the policy) · the operator-deferral memory family root
(this detector covers its act-path recurrences) · the `/mcp` reconnect-and-retry guidance the
failure had in memory and did not search for · `block-bulk-process-kill` (the destructive-verb
half) · `operator-deferral-detector` (the prose half) · `guard-feedback-authoring.mdc` (advisory
shape, `renderProbe`, the size ceiling) · ADR-028 D1 (why this is a dispatcher guard rather than a
standalone hook).
