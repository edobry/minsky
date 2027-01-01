# Context bandwidth: what a long session actually costs

The original bandwidth measurement covers 662 local parent transcripts and 683 subagent
transcripts for this project. The [repeat count](#how-often-a-parent-conversation-repeats-a-tool-call)
uses a later snapshot and has its own command. To reproduce the original measurement, run

```bash
bun scripts/measure-context-bandwidth.ts --project ~/.claude/projects/-Users-edobry-Projects-minsky
```

Quota-burn measurements track context re-transmission in **tokens**; this document adds the
second denominator, **bytes on the wire**, and corrects two common assumptions: the cost of a
long-session read, and the shape of the session-length curve.

## The mechanism

The Messages API is stateless. Every request re-sends the system prompt, every tool schema, every
prior message, and every prior tool result. Prompt caching prices the unchanged prefix at 0.1x —
**it does not exempt it from transmission**. So the prompt tokens a request carries are the tokens
that crossed the wire, and a transcript is a bandwidth record as much as a spend record.

One trap governs every measurement here: Claude Code writes **one JSONL line per content block**,
so a single API response spans several lines sharing one `message.id`. Counting lines over-counts
requests — measured at 2.27x on this repo's largest transcript, against 2.36x in the token-based quota-burn decomposition. Group by
`message.id`.

## The re-upload tail

A result of size S emitted at request _i_ of an _N_-request session is re-sent **(N − i)** times.
Its true cost is not S; it is S × (N − i).

Measured distribution of N over 662 sessions:

| statistic | requests |
| --------- | -------- |
| median    | 234      |
| mean      | 225      |
| p90       | 394      |
| max       | 1,025    |

**Worked example.** A 100 KB whole-file read, taken early in a median session, is re-uploaded 233
times — **22.8 MB** for one `Read`. At p90 it is 38.4 MB; in the longest observed session, 100 MB.

A common figure is "a 100 KB read early in a 600-request session costs ~59 MB". The arithmetic is
right and the session is atypical: 600 requests sits between p90 and max. **22.8 MB at the median
is the number to reason with**; 59 MB is a tail case.

### What this implies for reading

The tail multiplier is decided by _when_ you read, and the size by _how_ you read. Both are
controllable:

- **`grep` before `Read`.** A pattern search returns matching lines; a whole-file read returns the
  file, then re-sends it for the rest of the session.
- **Bound the read.** `offset`/`limit` when you know the region. Reading 2,000 lines to look at 40
  is a 50x tail, not a 50x one-off.
- **Read late rather than early** where the choice exists — a result added at request 200 of 234
  pays a 34x tail instead of 233x.
- **Treat an image as the expensive read it is.** At ~364 KB apiece they are the densest payload
  measured here — one screenshot early in a median session costs ~84 MB after its tail, four times
  a 100 KB text read. Read one late, read it once, and never re-read it to "check".
- **Delegate the search** when it is exploratory. See the subagent lever below; it is the largest
  measured effect in this document.

## The session-length curve — the quadratic claim is wrong

A common assumption is that "upload cost scales with the square of session length."
**It does not.** Measured over the same 662 sessions:

| bin (requests) | sessions | mean requests | mean upload (Mtok) | mean tokens/request |
| -------------- | -------- | ------------- | ------------------ | ------------------- |
| 1–49           | 122      | 14            | 1.8                | 128,017             |
| 50–99          | 36       | 69            | 14.0               | 203,996             |
| 100–199        | 118      | 155           | 51.5               | 331,585             |
| 200–399        | 325      | 291           | 130.7              | 449,061             |
| 400–799        | 57       | 500           | 256.9              | 513,272             |
| 800+           | 4        | 906           | 495.3              | 546,835             |

A log-log fit gives an **upload exponent of 1.38** — between linear and quadratic, and much nearer
linear. The reason is in the last column: **per-request context saturates.** Its own exponent is
**0.38**, not 1.0. Context grows quickly while the session is short and then flattens toward a
working ceiling around 550K tokens, because compaction and the window bound it. Upload is the
product of a growing N and a saturating C, so it is quadratic only in the early regime and close to
linear once C stops moving.

**Why the correction changes the advice rather than just the number.** "Quadratic" implies a runaway
— that the marginal request keeps getting more expensive without limit, so the remedy is to stop
before the blow-up. What actually happens is worse in one way and better in another: there is no
blow-up, but past the knee **every remaining request pays a flat, near-maximal toll forever.** You
do not escape it by stopping soon after; you escape it by not arriving.

### Recommended clear/compact threshold

The knee sits around **150–200 requests**, where per-request context is ~330K and still climbing
steeply; by 291 it is ~449K, and the remaining 600 requests buy only another 22%.

**Compact or clear at ~150 requests.** Holding per-request context near 330K instead of 449K is a
~27% cut in the toll paid by _every subsequent request_ in the session.

Note what the distribution says about current practice: the **median session is 234 requests**,
which is already past the knee. This is not a rare-case optimization.

## The subagent lever — confirmed, and large

Subagent dispatch is a bandwidth lever, confirmed by measurement. Across 683 subagent transcripts and 39,600 subagent requests:

| quantity                | value                |
| ----------------------- | -------------------- |
| upload inside subagents | 10,728 Mtok          |
| returned to the parent  | 5.77 MB (~1.44 Mtok) |
| median return           | 3,557 bytes          |

**Read the ratio carefully.** 7,440x is _internal upload against returned bytes_ — it is not a
claim that the work was free. The subagent paid its own re-uploads at its own, smaller N. What the
ratio measures is **containment**: none of those 10,728 Mtok entered the parent's context, so none
of it was re-sent for the remainder of the parent's tail. The parent paid a median 3.5 KB.

That is the mechanism stated precisely: inline, a search's tool results land in the parent and are
re-uploaded (N − i) times each. Delegated, they are re-uploaded only inside a transcript that ends,
and the parent's tail carries one summary.

Two honest bounds on the figure:

- Subagents are dispatched for work that is _already_ search-heavy, so this is not a controlled A/B.
  It measures what the lever contained in practice, not what it would contain on arbitrary work.
- Token↔byte conversion uses ~4 B/token to put both sides in one unit. The ratio is large enough
  that the approximation does not affect the conclusion.

This has a quality argument beside the bandwidth one, and they point the same way: a
fresh dispatch is a fresh **attention** budget, so delegating detail-heavy work protects
detail-attention in the parent as well as its bandwidth.

## Where context actually comes from

Tool results entering context across the corpus — **384.6 MB total**:

| tool                               | MB   | calls  | share | per call |
| ---------------------------------- | ---- | ------ | ----- | -------- |
| `Read`                             | 92.1 | 2,881  | 23.9% | 32 KB    |
| `Bash`                             | 41.2 | 36,764 | 10.7% | 1.1 KB   |
| `chrome-devtools__take_screenshot` | 31.1 | 144    | 8.1%  | 216 KB   |
| `session_search_replace`           | 23.3 | 17,284 | 6.0%  | 1.3 KB   |
| `tasks_spec_get`                   | 22.9 | 3,275  | 5.9%  | 7.0 KB   |
| `memory_search`                    | 22.0 | 902    | 5.7%  | 24.4 KB  |
| `session_exec`                     | 20.5 | 23,179 | 5.3%  | 0.9 KB   |
| `session_read_file`                | 16.0 | 5,111  | 4.2%  | 3.1 KB   |

**Images are the densest thing you can put in a context, by a wide margin.** 299 image blocks carry
**109 MB — 28% of all tool-result bytes, from 0.2% of the blocks** — at ~364 KB each. They arrive
mostly through `Read` on an image file, which is why `Read` leads the table on modest call volume,
and through screenshot tools.

Put that through the tail formula: one screenshot read early in a median 234-request session is
0.36 MB × 233 = **84 MB**, nearly four times the 100 KB text-read example above, from a single call.
Read images late, and never re-read one.

**`memory_search` is the outlier among text-returning Minsky tools: 24.4 KB per call**, an order of
magnitude above its siblings, on only 902 calls. It is also a tool the MCP result-bounding sweep never
saw: that sweep measured only calls the harness BACKGROUNDED past 120s,
which over-represents slow tools and cannot see fast ones. `memory_search` is fast and enormous, a
concrete instance of the blind spot that sweep recorded as a bound on its own measurement, and
worth its own pass.

> **Count every block type.** Summing only `text` blocks counts every image as zero: the total
> would read 273.8 MB instead of 384.6 MB, and `Read` would rank seventh at 5.2% rather than first at
> 23.9%. A measurement that silently drops its densest payload class understates its own denominator
> and every share computed from it, including the share the RTK verdict below rests on.

## How often a parent conversation repeats a tool call

After a compaction, **39 of 465 reads (8.39%)** requested a path the conversation had read
before its most recent compaction. The denominator includes every `Read` after the first
`compact_boundary`. If an agent first opens a file after a boundary, reading it again counts
toward this figure only once a later boundary has passed. Reopening a file may be necessary to
check an edit. This measures recurrence, without attributing it to lost context.

The local count on 2026-12-25 covered 1,020 parent transcripts, 235,617 requests and 258,522
tool calls. Reproduce it from the project root with `bun scripts/measure-tool-output-redundancy.ts`.
For another checkout of the same project, point to the original transcript directory explicitly.

```bash
bun --smol scripts/measure-tool-output-redundancy.ts --project ~/.claude/projects/-Users-edobry-Projects-minsky
```

The script streams the top-level JSONL files. It excludes worker transcripts under
`subagents/` and prints aggregate counts only. This is a later snapshot than the tables above.

| Repeat class                                     | Calls | Share of all calls | Result bytes |
| ------------------------------------------------ | ----: | -----------------: | -----------: |
| Same `Read` path                                 |   666 |            0.2576% |   16,708,275 |
| Same search and arguments                        |     0 |                 0% |            0 |
| Same shell tool and command                      | 2,004 |            0.7752% |    1,027,084 |
| Same Minsky read tool and arguments              |   434 |            0.1679% |    4,979,768 |
| **Total**                                        | 3,104 |            1.2007% |   22,715,127 |
| Subset with a previously covered `Read` range    |   167 |            0.0646% |   14,381,724 |
| Subset after a matching result was saved as JSON |     1 |            0.0004% |        2,261 |

The two subsets overlap the primary classes. A range counts if one previous request for that
path covered its entire requested line interval, including an equal interval. An omitted limit
leaves the requested interval open. The harness can truncate what it actually returns.
The historical JSON row above (`byClass.persisted`) uses the first `tool-results/` path anywhere
in a marked result. It can include a path quoted in preview text. Keep that series for comparisons
with earlier runs. For new analysis, use `byClass.persistedJson` and `byClass.persistedText`.
These check the first filename in the notice, require a `tool-results/` path and ignore paths
in the preview or after the closing marker. The reader never opens the saved file.

A repeat qualifies when a matching save notice arrived before the new call started. A second
call can produce the first notice. Later repeats qualify, but a parallel call issued before
the notice arrived does not. The union (`byClass.persistedAny`) counts a repeat once even if
the harness had saved both formats for that target. It uses the two stricter counts.

On 2026-12-26 the original and extended readers processed identical inputs for 1,020 parent
conversations and agreed on every existing field. Of **258,530 calls**, one repeat followed a
JSON notice (2,261 bytes) and two followed text notices (6,792 bytes). Both JSON counts agreed.
None qualified under both formats. Those three calls returned 9,053 bytes, already included
in the 22,715,127 bytes from 3,104 repeats. Each share uses all calls in that run. Bytes measure
the later replies, not the saved files.

These counts exclude repeats of `memory_search`, which is a separate comparison below.
A size limit can prevent a subsequent `Read` of a saved file even with a requested range, so
a rerun can reflect a failed retrieval. This count cannot identify the reason for a rerun.

Search covers `Grep`, `Glob`, `repo_search` and `session_grep_search`. Minsky reads cover
`tasks_spec_get`, `memory_get`, `session_read_file` and `tasks_get`. Object key order is
irrelevant. For `Bash` and `session_exec`, only the tool and the exact command string must
match. A repeat can return different content. All other calls count as fresh under these
definitions (255,418 fresh calls in total).

Distance from the first matching call was 14 requests at the median, 151 at p90, 614 at p99
and 2,941 at most. Calls on the same `message.id` are zero requests apart. A compaction
separated 286 repeats from the original call.

The 3,104 repeats returned **22,715,127 of 700,599,777 result bytes (3.24%)**. Bytes come from
the later result joined by `tool_use_id`, including serialized images. The instrument separately
records the original size. There were 37 calls without results and 136,357 result bytes without a
matching call. The pre-registered comparison uses only the 700,463,420 matched bytes. Repeats
accounted for 3.243%, **below** the 5.116% from `memory_search` (35,834,304 bytes), the comparison
chosen because it is a single high-volume channel.

For the completed-task estimate, the 696 conversations with at least one confirmed merge
contained 2,926 repeats returning 20,607,618 bytes. That is **4.20 repeats and 29,609 repeat bytes
per completed task**. The proxy counts a conversation once even if it merged several pull
requests. A merge requires a successful result from the Minsky or GitHub merge tool. This
excludes shell-only merges and unconfirmed attempts. The byte count excludes later re-uploads.

## Verdicts on external mitigations

### The harness-native floor

In one Claude Code conversation on September 14, 2026, `memory_search` returned 53.4 KB.
Claude Code saved the result under `tool-results/<tool_use_id>.json` and sent the model a
roughly 2 KB preview (`verified-1a`, recorded tool result). Those sizes describe one call. To judge a
redirect, compare bytes per correctly completed task against the preview and any later reads
of the saved file. Counting all 53.4 KB as avoidable would credit the redirect for work
Claude Code already did.

### RTK — **reject for now**, on measured share

RTK is a PreToolUse interceptor that filters CLI output before it reaches the model (Apache-2.0,
actively maintained; note the install-path collision: the bare `rtk` crate
name belongs to an unrelated project).

The basis is the table above rather than the vendor's compression ratio. **Shell output is 16.0% of
tool-result bytes** (`Bash` 10.7% + `session_exec` 5.3%) — that is the ceiling on what a
shell-scoped filter can reach, before any question of how well it filters. Even RTK's headline
60–90% reduction on its own scope is therefore at most a ~10–14% cut in tool-result bytes, against
an ongoing per-task verification cost that RTK's own guidance discloses ("a tunable filter, not a
firewall"; "verify impact on every significant task").

The verdict does not turn on the image-counting correction above: it would be reject even at a 22.5% shell share (the figure an image-blind count would give), and is reject by a wider margin at 16.0%.

The two levers measured in this document — the ~150-request compaction threshold and subagent
containment — act on the whole context rather than on 16.0% of one component, cost nothing, and
carry no third-party dependency. Adopt those first. Revisit the whole class of hook-layer filters and redirects if the
share of output they can actually intercept grows materially. The 16.0% figure includes
`session_exec` through MCP. A hook that only intercepts Bash can reach at most the Bash
share (10.7%) in this sample.

### Headroom — **reject**, and the reason is not bandwidth

Headroom is a local proxy behind `ANTHROPIC_BASE_URL` that rewrites tool results in flight. Three
independent reasons, in order of weight:

1. **Local evidence sets the comparison.** The parent conversations above already revisit
   pre-compaction files in 8.39% of subsequent reads. A controlled comparison would have to
   show how Headroom affects that rate and the cost per completed task. Factory.ai's study of
   36,611 production SWE messages found artifact tracking the weakest dimension for each
   compression method (2.19–2.45 out of 5). That quality score and a local reread rate measure
   different things.
2. **The vendor's accuracy numbers are measured on the wrong distribution.** Its published set is
   GSM8K, TruthfulQA, SQuAD and BFCL — none a long-horizon coding-agent task. Its own repo
   separately claims ~20% token reduction for coding agents against a 60–95% headline for JSON, so
   the compression figure and the accuracy figure come from different workloads.
3. **It sits on the credential path.** Routing all API traffic through a third-party proxy is a
   security decision, not only a bandwidth one.

Reason 3 makes adoption a principal decision regardless of the other two; this document records the
evaluation, not an adoption.

### Context Mode — reject, same basis

We rejected the [September 14, 2026 revision](https://github.com/mksglu/context-mode/commit/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6).
It keeps indexed text in [SQLite FTS5](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/src/store.ts#L475-L490).
The model initially sees a selection and must retrieve any omitted evidence (`verified-1a`).

Its [routing hook](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/hooks/core/routing.mjs#L727-L885)
can redirect `WebFetch`, selected `curl` and `wget` commands, inline HTTP requests and some builds.
It never blocks `Read` for size. For [other MCP servers](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/hooks/core/routing.mjs#L999-L1013),
it suggests a different workflow and leaves the result untouched. That includes Minsky's
`memory_search` (`verified-1a`).

The September review found no end-to-end answer accuracy test. The
[benchmark](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/tests/ecosystem-benchmark.ts#L450-L480)
compares byte counts. In February, [the author](https://news.ycombinator.com/item?id=47200344)
said answer quality had yet to be benchmarked (`strong-evidence`).

Three operating details also weighed against adoption.

- If the [security module](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/hooks/core/routing.mjs#L674-L688) fails to load, its checks fail open by default (`verified-1a`).
- The hook [advertised a snapshot under 2 KB](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/hooks/precompact.mjs#L7), but the [builder](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/src/session/snapshot.ts#L464-L474) had no overall byte limit (`verified-1a`). [Issue 1022](https://github.com/mksglu/context-mode/issues/1022) estimated about 196 KB for a constructed example (`strong-evidence`).
- The [server](https://github.com/mksglu/context-mode/blob/f889a0537dc1fd264bb5e39299db8f9be1ef3fb6/src/server.ts#L4951-L4959) checks the npm registry for a newer version at every startup (`verified-1a`).

The [full analysis](https://www.notion.so/3db937f03cb4810890ced000a2dd1820) and
[mem#1390](https://linkslate.tail34407.ts.net:9443/memory/d52e939a-51ba-4161-bc00-06d306ca2951) record the evidence for that revision.

Judge any future redirect or compression layer against the [local baseline](#how-often-a-parent-conversation-repeats-a-tool-call).
Compare the 8.39% reread rate and 29,609 repeat bytes per completed task on equivalent work,
then measure total bytes per completed task with the re-upload tail included. A change that
saves bytes on one request may cost more across the task if it prompts another fetch.

## What is not measured here

- **A direct packet capture.** The token figures are what the client sent; the mapping to wire bytes
  assumes the request body is uncompressed, which the spec's live `nettop` two-point measurement
  supports (532 KB/request marginal, matching the uncompressed estimate within ~10%) but does not
  prove. A root-privileged capture would upgrade this from `strong-evidence`.
- **A controlled inline-vs-subagent A/B.** See the bound stated above.
- **Fast tools with large payloads, systematically.** `memory_search` surfaced here; nothing
  guarantees it is the only one.

## Cross-references

`scripts/measure-context-bandwidth.ts` (the instrument) · `subagent-routing.mdc §Bandwidth`.
