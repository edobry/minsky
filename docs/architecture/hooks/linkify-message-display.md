# linkify-message-display

Rewrites bare Minsky entity references in assistant output into links **as the message is
displayed**, leaving the stored transcript untouched: `minsky://` deeplinks in a terminal, web
addresses in a Claude app chat (§Claude app chats).

- **Event:** `MessageDisplay`
- **Enforcement:** none — it never denies, never injects context, and never fails a turn.
- **Override:** `MINSKY_SKIP_TERMINAL_LINKIFY=1` displays every delta unchanged.
- **Source:** `.minsky/hooks/linkify-message-display.ts` (shell) + `.minsky/hooks/entity-linkify.ts`
  (pure transform)

## Why it exists

An authoring rule that asks the agent to hand-emit `[mt#NNNN](minsky://task/mt%23NNNN)` for
every reference it wants clickable, and to ration those links so long reports do not fill with
markup, produces uneven results. Counted over one working session: **31 markdown links against 232
bare `mt#NNNN` mentions.** Which references a reader could click depended on where in the message
they fell, even in a message that was fully rule-compliant.

Linkification therefore lives at the display surface rather than in an authoring ration, which is
the render-time model the cockpit already uses on its own side (bare refs are linkified against an
id-set at render, and stay bare in storage).

## The event contract

Read off the installed client's embedded schema rather than the changelog, because the
changelog sentence ("transform or hide assistant message text as it is displayed") omits the part
that shapes the implementation.

```
input : { hook_event_name, turn_id, message_id, index, final, delta }
output: { hookSpecificOutput: { hookEventName: "MessageDisplay", displayContent } }
```

The schema's own words: _"Fired with each batch of newly completed lines while an assistant message
streams. Display-only: the stored message and what the model sees are untouched."_ And for the
output field: _"Text displayed in place of the delta. Omit (or return the delta unchanged) to
display the original."_ A sibling note adds that the final flush's delta is empty when the message
ends on a newline, and that `final` is the end-of-message signal regardless.

Dispatch is `forceSyncExecution: true`, keyed `toolUseID: ${messageId}-${index}`. The client
carries two fallback paths — "MessageDisplay hook flush failed; displaying original delta" and
"MessageDisplay hook failed for completed message; emitting original text" — so a hook failure
degrades to the original text rather than breaking the stream.

## What it rewrites, and what it leaves alone

Rewritten: every occurrence of `mt#NNNN` and `PR #N`. Every occurrence, not the first — a ration
exists only because hand-authored markup costs the author attention, and at the display surface it
costs nothing.

Left alone, by construction:

- anything inside a fenced code block, **including a fence opened in an earlier delta**
- inline code spans, blockquote lines, existing markdown links, angle-bracket autolinks, URLs
- a trailing partial line, unless `final` is set, so a reference split across two deltas can never
  be rewritten from half a match

The degradation direction is always "leave it bare": a reference the hook declines to touch
renders exactly as the model wrote it.

## Two design constraints worth knowing before changing it

**It is in the display hot path.** The event fires per batch of completed lines, not once per
message, so the hook performs no DB or network IO, and in a terminal loads no domain code (the
one exception is in §Claude app chats). Measured cost is ~22ms
per invocation (20 runs of the compiled hook against a representative delta) — process startup plus
one small state-file read. Anything added here is paid many times per message.

**Short ids cannot be linkified from the label alone.** `mt#NNNN` → `minsky://task/mt%23NNNN` is a
pure string transform of the visible label. `ask#N` / `mem#N` / `ws#N` are not: ADR-029 makes the
full UUID the sole deeplink target, so resolving one needs an id-set. They are linkified from a
cached map (see §Short ids, via a cached map); an id absent from the map stays bare. The class
matters: in one measured message handing the principal decisions, 6 of 6 derivable refs were
linked and 0 of 3 short ids.

## Claude app chats

The app drops link types it does not know, so a `minsky://` link there is plain text. When
`CLAUDE_CODE_ENTRYPOINT` is `claude-desktop`, the hook writes the web address the Minsky tools
return as `link`, built by the same function (`buildEntityLink`), from `mcp.entityLinks`. The
cockpit origin wins over the bridge origin. With neither configured, every ref stays bare. A
short id still needs the cached map.

Reading the configuration is slow for this hook, so the result is cached under the state dir and
loaded again after 10 minutes. The address can come from the project's own configuration, so each
working folder has its own file, `entity-link-bases-<hash of the folder>.json`: a chat in a folder
without an address does not change the links of the others. A write removes files that nobody has written for a day. A
changed address can take 10 minutes to show. A failed load is cached the same way, as no address. During
the load stdout is redirected to stderr, because any extra byte on stdout discards the hook's
output.

Measured on a heavily loaded machine (load average about 50), the source hook as a fresh process:

| Delta                               | Median | Maximum |
| ----------------------------------- | ------ | ------- |
| Terminal                            | 38 ms  | 85 ms   |
| Claude app, address cached          | 49 ms  | 175 ms  |
| Claude app, cache missing (12 runs) | 323 ms | 839 ms  |

The first two rows are 20 runs each. The registered timeout is 5 seconds.

Not covered:

- A closing message that follows a `wrap_up` call may be shown as the original text
  (anthropics/claude-code#119540, reported on Windows; not checked on a Mac).
- Text between a thinking block and a tool call may not reach the hook
  (anthropics/claude-code#108642).
- What a phone shows for the same chat is not known.

So the rule still asks for hand-written links there, and `turn-end-bare-ref-scan` still flags
bare short ids in the app.

## Why it is not on the guard dispatcher

ADR-028 D1 asks for one process per lifecycle event, and this is exactly that: the sole
`MessageDisplay` hook. What it does not do is join `GUARD_REGISTRY`, for two reasons the ADR itself
supplies. The dispatcher resolves transcript candidates and writes fire-log records per invocation,
and D7(5) rules out routing per-invocation IO into a hot path — this is the hottest event in the
harness. And a guard's outcome is a decision (deny, or inject context); this hook's output is a
text transform, which `GuardOutcome` cannot express.

If a second `MessageDisplay` consumer ever appears, the right move is a `dispatch-messagedisplay.ts`
entrypoint with a transform-shaped outcome — not a second `settings.json` command.

## Cross-references

`.minsky/rules/cockpit-deeplinks.mdc` (the authoring rule this narrows) ·
`docs/rules-rationale/cockpit-deeplinks.md §The one-link-per-entity ration is provisional` ·
`docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md` (D1, D7(5)) ·
`docs/architecture/adr-029-numeric-short-ids-foundation.md` ·
`.minsky/hooks/bare-entity-ref-scan.ts` (the detector whose `mt#` / `PR #` classes this largely
retires on Claude Code) · the linked-reference-actionability memory family.

## Short ids, via a cached map

Short ids are linkified by a cache, not by giving this hook DB access. `ask#N` / `mem#N` / `ws#N`
linkify against a **short-id→UUID map** written out-of-band by `startShortIdMapSweeper` (a
cockpit-side sweep), following ADR-028 D7(5)'s cache-and-sweep pattern.

The hook cannot read the DB itself, and this is measured rather than assumed: a hook process's
connect cap sits BELOW the measured cold-connect time, so a direct read would resolve nothing
while adding its full timeout to the hottest event in the harness.

Coverage is therefore best-effort by construction, and the failure direction is fixed: **an
unmapped id stays bare; a wrong target is never emitted.** An id minted since the last sweep, or
any id at all when no cockpit is running, is simply not linked.

Cost of carrying the map: measured **21ms per invocation with a 407KB map, against 20ms without**.

The complement — the ids this path cannot resolve — is exactly what `turn-end-bare-ref-scan.md`
flags, and that scan reads this same map so the two stay in step.

## The fired-evidence channel

### The gap this closes

The hook is deliberately invisible for the DISPLAY: off the guard dispatcher, no fire-log record,
no domain code, and every failure path is a no-op. That is correct for the display. Observability
is a separable concern, and without it the hook has a hole: three layers stand down on the strength
of this hook working:

1. `cockpit-deeplinks.mdc` retires the authoring ration for `mt#` / `PR #`.
2. `turn-end-bare-ref-scan` drops those same classes from its warn set, on the grounds that "the
   display linkifier repairs them at render time."
3. The advisory discloses its carve-outs, which presumes the carved-out class is covered
   downstream.

Nothing in the display path verifies the hook ever fired. A silent stop — a client contract
change, a PATH problem, a `bun` resolution failure — would leave no trace anywhere while all three
layers had stopped watching, and **an operator noticing bare refs would be the only detector**.
The evidence channel below is the second detector.

### What it writes, and what it costs

One line of `~/.local/state/minsky/linkify-fire-log.jsonl` per **completed message** — not per
delta:

```json
{
  "at": "2026-08-16T22:53:40.563Z",
  "messageId": "m-at1",
  "deltas": 1,
  "totals": {
    "task": 1,
    "changeset": 1,
    "ask": 0,
    "memory": 0,
    "session": 0,
    "shortIdUnresolved": 0
  }
}
```

The running tally rides the fence-state record this hook **already writes per delta**, so the
per-delta hot path gains no IO at all; the only added write is one append when a message ends.
That is ADR-028 D7(5)'s own prescription ("cache + periodic sweep, splitting the expensive read
out of the per-turn hot path"), so this MATCHES the constraint rather than deviating from it.

**Bounded by ROTATION, not by an in-place rewrite** — past 256KB the active log is `rename`d to
`linkify-fire-log.jsonl.1` and a fresh one starts; the reader consumes both. The obvious
alternative (read the file, write back the last N lines) is a **durability hole**: one hook process
runs per delta and the state dir is shared across concurrent clients, so any record appended
between the read and the write is silently discarded by the write — in the one file whose entire
purpose is durable evidence. `rename` is atomic, destroys nothing, and a racing writer's open
handle follows the renamed inode, so its records land in the rotated file rather than vanishing.
Re-checking the size before rewriting, the cheaper fix, would only narrow that window.

**Atomic rename is necessary and not sufficient.** With N processes flushing at once, several can
stat the oversize file before any of them renames: the first moves the full log to `.1`, and the
second renames the _fresh, nearly-empty_ log over the top of it, destroying precisely what rotation
exists to preserve. Renaming atomically is not the same as **deciding** to rename atomically. The
decision is serialized by an `fs.openSync(lock, "wx")` — create-if-absent, atomic — so exactly one
process rotates and the losers skip the pass entirely (the log sits slightly over its cap until the
next flush, which costs nothing). The size is re-checked under the lock so a queued process does
not rotate an already-fresh file. A lock older than 60s is treated as stale and cleared, for the
process that dies mid-rotation.

Measured, with a deliberate control — the numbers matter because the failure is intermittent:

| Rotation decision                 | Runs    | Result                                                                                             |
| --------------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| Serialized by the lock (shipped)  | 10 / 10 | all 1,746 records visible                                                                          |
| Lock made non-exclusive (control) | 6       | **3 runs lost nearly everything** — 1,738 seeded → 2, 3, and 4 records visible; the other 3 passed |

Note the control's passing runs. A single green run of this probe is compatible with the bug being
present.

**`shortIdUnresolved` is not a link count.** It records short-id refs seen in prose that stayed
BARE because the map could not resolve them. A small non-zero value is normal (a just-minted id
the out-of-band sweep has not picked up); a sustained spike is the signature of an absent or stale
map, which otherwise degrades in total silence.

### The stdout hazard this design exists around

The obvious implementation — print the tally — would be catastrophic and silent. Claude Code
**discards a hook's entire output** if stdout carries anything besides the one JSON object: no
error, exit 0, decision ignored. An evidence channel on stdout would therefore disable the very
linkification it was added to prove, and look fine doing it. Everything here writes to a file;
diagnostics go to stderr. `scripts/verify-linkify-fire-log.ts` asserts the round-trip explicitly
(`JSON.stringify(parse(stdout)) === stdout.trim()`).

### Reading it

```
bun scripts/check-linkify-liveness.ts              # report, always exits 0
bun scripts/check-linkify-liveness.ts --window 6   # narrow the window
bun scripts/check-linkify-liveness.ts --json       # machine-readable
bun scripts/check-linkify-liveness.ts --assert-live # exit 1 unless verdict is `live`
```

Four verdicts, and the distinction between the middle two is the whole point:

| Verdict       | Meaning                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `live`        | Ran, and rewrote ≥1 ref in the window.                                                                                                |
| `ran-idle`    | Ran, rewrote nothing. **Legitimate for a quiet window** — a separate fact from not running, which nothing could otherwise tell apart. |
| `no-evidence` | No records in the window.                                                                                                             |
| `never-ran`   | No log at all, and no in-flight state.                                                                                                |

**The verdicts are EVIDENCE claims, not firing claims.** The writer swallows its own errors by
design (the display outranks the channel), so `no-evidence` cannot mean "the hook did not fire" —
only that no evidence survived. The headline says "bounded to the fire log" for that reason, per
`claim-confidence.mdc`'s rule on bounding a negative to the channel actually checked. This matters
downstream: an enforcement-posture change gates on this output, and a verdict that overclaimed
would propagate straight into a warn storm.

One known hole, named rather than hidden: the flush rides the harness's `final` signal, so a
stream that ends without one (client crash, interrupt) never writes its record. The leftover
fence-state file is what keeps that case from reading as `never-ran`.

### What it does NOT do

It does not change any enforcement posture. Making `turn-end-bare-ref-scan`'s `mt#` / `PR #`
carve-out conditional on this evidence is a separate enforcement-posture change, which routes to
the operator, and it is deferred so the decision can be made with real measurements in hand.
