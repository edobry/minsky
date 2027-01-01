# Capacity assessment (local, on demand)

`capacity.assess` answers one question for one provider: given what the signed-in local client
reports about its usage allowances, does an estimated workload fit, and what should you do next?
It is advisory. It never blocks work, changes a setting, switches a model or account, or schedules
anything.

## Running it

CLI:

```bash
minsky observability capacity assess openai --estimates '{"none/10080":5}'
minsky observability capacity assess anthropic --model opus \
  --estimates '{"all/10080":5,"all/300":20,"model:opus/10080":5}'
```

The provider is positional. The CLI prints the structured result; there is no `--json` flag.

MCP: the `capacity_assess` tool (`capacity.assess`), with `provider`, `model` and `estimates`
arguments.

- `provider` — `openai` (Codex) or `anthropic` (Claude Code).
- `model` — optional. Only the exact names `fable`, `opus`, `sonnet` and `haiku` are recognized.
  Any other name, including a variant such as `claude-fable-5`, is treated as unknown, so every
  model-scoped allowance stays a possible constraint instead of being ruled out.
- `estimates` — optional percentage points per allowance, keyed `<scope>/<durationMinutes>`
  (`300` is the session window, `10080` the weekly one). `null` says the demand is unknown; an
  allowance left out counts as missing demand.

The command takes no account, path, credential or time argument. It checks the signed-in
Claude account separately from the version of the installed program. When Ops and the active
usage checker agree about that exact executable, Conductor can reuse the supported version
recorded when the program changed. The record must still match the file on `PATH` and
postdate its last change. Cockpit checks those records again on each read that
uses them. If the records stop matching, the bounded `claude --version` check
supplies the version. Only a successful command result can be reused across
requests while the executable stays the same.

The CLI and MCP return `kind: "unknown"` when the Claude version check cannot establish
which client to use. Check the `reason` before suggesting that someone sign in.

- `version-timeout` means the two-second deadline expired while reading the version or
  waiting for the command to finish.
- `version-interrupted` means a signal stopped the command. The signal alone cannot tell
  whether a deadline expired.
- `identity-unavailable` still covers a missing executable or an unreadable version.

A timeout or interruption leaves the sign-in state unknown. Neither starts usage collection.
For these two failures, `capacity recommend` reports `provider-unavailable` for Claude and
Cockpit reports the reading as unavailable.

For Codex, both assessment and recommendation ask the local `codex app-server` for the
signed-in account's current limits. This can contact the provider. It starts no conversation
or model turn. A local caller outside Codex can read the same windows. When `CODEX_THREAD_ID`
or `CODEX_SESSION_ID` is set, the conversation must belong to that account. Conflicting IDs
stop the read. The live reply stays in memory. When the client cannot provide valid evidence,
the result is unknown. Assessment reports the available reset count in `availableResetCredits`
(`null` when unknown). No reset is used.

Codex records a resumed conversation in a new file named
`rollout-<timestamp>-<conversation>_<continuation>.jsonl`, next to the original
`rollout-<timestamp>-<conversation>.jsonl`. The first UUID is the conversation and is confirmed
against the file's `session_meta`; the second is never used as an identity. Both the conversation identity check and
the sampler use the newest segment of the conversation, and neither falls back to an older one when
the newest is a symlink or ambiguous (same timestamp). The identity check also refuses a malformed
newest segment or one whose metadata names another account (the collector's checks). The sampler
scans the dated directories once, newest day first, and uses a conversation's newest segment from
the newest day it appears in. A conversation whose newest segment is tied, a symlink or outside the
sampling window is skipped, and a day that cannot be read completely (or a linked dated directory)
ends the scan rather than exposing older days. Filename IDs keep their case and are compared
exactly with the metadata.

## Reading the result

A result is either `kind: "assessment"` or `kind: "unknown"` with a `reason` and an `explanation`.

An assessment carries:

- `observations` — one per applicable allowance: usage, headroom, reset time, freshness,
  availability and the gaps that keep it from a definite answer.
- `scenario` — whether the workload fits, the limiting allowance and a forecast range.
- `action` — a suggested next step (`proceed`, `proceed-with-caution`, `wait-for-reset`,
  `refresh-evidence`, `estimate-demand`, `specify-model`) with an explanation.
- `collection` — `collected`, or `cached` with the read failure (for example `unavailable` when
  the client was offline) when earlier readings for the same account were used. A cached reading
  keeps its own freshness, but its `availability` reports the current read (`offline` for an
  unreadable source or a timeout, `interrupted` otherwise) and confidence drops accordingly.

- `freshness` — for each allowance, why its reading can or cannot be relied on, and when
  waiting could help. See below.

Account identifiers never appear in the output.

## Reset offers read from the usage page

Claude shows the unused limit resets of an account in one place: the part "Limit resets" of its
signed-in usage page. No file on this Mac holds them. `capacity reset-offers` takes the text of that
page, reads the part out of it and stores the reading.

```bash
# Report what is stored, with its age
minsky observability capacity reset-offers

# Store a new reading from the page text; --dry-run reads it without storing
minsky observability capacity reset-offers --page-text "$(pbpaste)"

# The page did not load, or asked for a sign-in
minsky observability capacity reset-offers --failure signed-out
```

**Who feeds it.** A chat with a browser tool, not a person and not a local job. Three steps:

1. **Read the page.** Open `https://claude.ai/new#settings/usage` in a new background tab of the
   signed-in browser and take the text of the page (in the Claude app's browser pane: create a tab,
   navigate, get the page text). Click nothing: a reset is used only by the account's owner. Close
   the tab. Keep the lines from the heading `Limit resets` up to and including the next heading
   (`Usage credits`). The rest of the page holds usage figures and is not needed.
2. **Dry run.** Pass those lines with `--dry-run` and compare the answer with the page:

   ```bash
   minsky observability capacity reset-offers --page-text "<the lines>" --dry-run
   ```

   Over MCP: `capacity_reset-offers` with `pageText` and `dryRun: true`. `read.reading` has to say
   what the page shows: `known` with one offer per unused reset, or `known` with no offers when the
   page says "No resets right now". `read.stored` is `not-stored`. If the answer is `unknown`, or
   differs from the page, do not correct it by hand: report the wording of the row, without any
   amount, so that a rule for it can be added.

3. **Store.** Run the same call without `--dry-run`. For a known reading, `report.status` in the
   answer is then `current`.

When the page does not load, or asks for a sign-in, there is no text to pass. Store that instead,
with `--failure unreachable` or `--failure signed-out`.

A local job cannot do this: reading the page without an agent would need the account's cookies, and
Conductor handles no credential. Nothing runs these steps on a timer. Do them when a report says
`never-read`, `stale` or `unknown`.

**What a reading is.**

| Reading              | Meaning                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `known`, with offers | Each offer has a scope (`week`, or `model` with its name) and the day it expires.                                                                                                                                         |
| `known`, no offers   | The page said "No resets right now". A known zero.                                                                                                                                                                        |
| `unknown`            | The page could not be read. `reason` says why: `unreachable`, `signed-out`, `section-missing`, `interaction-required` (part of the list sits behind a control, which is not pressed), `unrecognized-layout`, `too-large`. |

A row counts only when every part of it is understood:

- a title in a known form, such as "Weekly limit reset" or "Fable weekly limit reset", with a count
  in front ("2 ×", "2") or after ("× 2", "2 available") when there is more than one;
- on the line above the expiry, or in front of it on the same line, not both;
- an expiry after a word that calls it one ("Expires", "Use by", "Valid until"), with nothing after
  the date but a time of day.

A model with no name here, a count in another form, a plural with no count, a second line between
title and expiry, a date no word calls the expiry, or any other extra word makes the whole reading
`unrecognized-layout`. The page's empty line counts as zero only when it stands alone. Whatever the
text does not state plainly is `unknown`, never a count. The text itself is not kept.

**Where it is reported.** The command, `capacity assess` for a scoped model (`--model fable`),
`capacity recommend` and the read for the Conductor page return `resetOffers`:

- `status`: `current`, `stale` (the reading is older than six hours, the age at which typed reset
  evidence stops counting), `unknown` (the last read failed), `never-read`, or `unavailable` (the
  store could not be opened).
- `reading`: the last known reading with `readAt`, `ageMs`, `stale` and `count`. After a failed read
  it is the earlier reading, still with its age, and `lastAttempt` gives the reason.
- `uses`: fewer offers of one scope than in the reading before. `after` and `before` are the times
  of the two readings. `cause` is `used`, or `expired-or-used` when the last day of a missing offer
  may have ended between them.
- `explanation`: the same in one sentence.

`capacity recommend` returns the short form: `status`, `count`, `ageMs`, the offers that have not
expired, and `explanation`. With `--detail` it returns the whole report. `count` and `ageMs` belong
to the last known reading, so read them with `status`: only `current` describes the account now.

**Limits.**

- The reading is stored under the account signed in to Claude Code on this Mac. Nothing proves that
  the browser was signed in to the same account.
- A row with an offer was not seen when this was built, because the account had none. The first time
  one appears, run the command with `--dry-run` and compare it with the page. An unfamiliar row
  gives `unrecognized-layout`.
- A date without a year is read as the next such day after the reading.
- The reading is reported beside the typed evidence below. It is not fed into the comparisons, the
  ranking or the reset strategy of `capacity recommend`.

Readings are kept in `reset-offer-readings.sqlite` in the private Conductor state directory, per
account, with no page text.

## Fable reset offers and conditional outcomes

A supervisor can ask whether an unused reset exists and how redeeming it before or after a job
would change both weekly balances.

**Sourcing.** The comparisons below use typed evidence only; the reading in the section above is
reported beside them. No source of unused reset inventory on this Mac is verified. The Claude
usage cache adapter reads only `utilization.limits` and weekly shares; no adapter or
`RawResetEvidence` names an unused offer, its expiry or its refund rule. So the inventory is
**unknown** unless the local operator supplies evidence, and it is always reported as
`operator-supplied` — a time-limited record of what someone saw, never a live reading. This is an
open sourcing gap: automatic ingestion needs a source verified read-only and independently of the
signed-in page. A scheduled weekly renewal (`scheduledRenewalAt`) is reported separately and is
never an offer.

```bash
minsky observability capacity assess anthropic --model fable \
  --reset-evidence '{"recordedAt":1797768000000,"scope":"model:fable","weeklyResetAt":1797940800000,
    "scopedResetAt":1797940800000,"accountBinding":"0123456789abcdef",
    "usedPercentAtRecording":{"shared":68.7,"scoped":92},
    "offers":[{"id":"a","expiresAt":1797782400000}],
    "terms":{"restores":"scoped-to-zero","refund":"scoped-share"}}' \
  --reset-demand '{"scopedPoints":2,"sharedPoints":1}'
```

Use `capacity_assess` with `resetEvidence` and `resetDemand` over MCP. The `resets` field
(present for a scoped model or when either argument is given) in a sanitized sample, with
50% share, 68.7% shared and 92% Fable used:

```json
{
  "status": "available",
  "unusedCount": 1,
  "scheduledRenewalAt": 1797940800000,
  "evidence": { "provenance": "operator-supplied", "ageMs": 3600000, "validUntil": 1797789600000 },
  "issues": [],
  "comparison": {
    "status": "computed",
    "hypothetical": true,
    "spendableHeadroom": { "shared": 31.3, "scoped": 8 },
    "scenarios": {
      "none": { "status": "feasible", "sharedHeadroomPercent": 30.3, "scopedHeadroomPercent": 6 },
      "resetFirst": {
        "status": "feasible",
        "sharedHeadroomPercent": 76.3,
        "scopedHeadroomPercent": 98
      },
      "workFirst": {
        "status": "feasible",
        "sharedHeadroomPercent": 77.3,
        "scopedHeadroomPercent": 100
      }
    }
  }
}
```

- `status` is one of `no-evidence`, `unknown-inventory`, `known-zero`, `expired`,
  `unknown-terms`, `available` or `unusable`; `unusedCount` is `null` when unknown and `0` only
  when known zero.
- Refund rule: redeeming restores the scope to 0% and, with `refund: "scoped-share"`, credits the
  shared allowance with the scope's used percent times its share. One offer is redeemed per
  scenario; the three scenarios are alternatives, never cumulative.
- Evidence needs `accountBinding`, `weeklyResetAt` and `scopedResetAt`. Copy `accountBinding`
  from a prior assessment's `resets.accountBinding`: a local token derived from the signed-in
  subscription, never its identifier. Evidence is `unusable` (offers withheld, but the
  no-redemption baseline is kept) when it is stale (default 6 h, at most 24 h via `validForMs`),
  future-dated, for another scope, unbound or bound to another subscription, when either
  current weekly renewal is missing or differs from the recorded one, when retained redemption
  state cannot be read, or when usage fell since recording without a valid confirmed use.
- `confirmedUsed` entries must name the redeemed offer by its stable `offerId`, be dated after
  `recordedAt` and not after the assessment, and not follow that offer's expiry. Duplicates count
  once. A retained confirmation is resolved by id before any other offer is considered, so
  replaying it, with the same or an updated inventory, can never spend a second offer. An offer's
  identity is its id alone: re-listing a spent id with a different expiry is `conflicting-offer`
  (evidence withheld), and replaying a confirmation at a different instant than the retained one is
  `invalid-confirmation`. A redemption explains a usage drop only when it falls strictly after
  `recordedAt` and no later than the reading; one before the baseline never does, and a reading
  taken before `recordedAt` cannot establish a later drop. Offers sort by expiry, then id.
- Redemptions are retained in a private local SQLite ledger (`reset-ledger.sqlite`, keyed by the
  binding token and offer id; expiry and confirmation instant stored). Each write is one immediate
  transaction, so overlapping CLI and stdio callers cannot drop each other's confirmation. A
  confirmation is acknowledged only after it is durably written; if the write fails the evidence
  is `unusable` with `retention-failed`, and nothing is projected. A tombstone is dropped only
  once its offer expired more than 24 h ago (the longest evidence lifetime); it is never evicted
  by count, and a write that would exceed 200 live tombstones fails rather than forget one.
  Replaying the original import cannot revive a spent offer. Raw usage history is untouched.
  Without readable ledger state, evidence is withheld.
- After a confirmed redemption, the comparison is withheld (`readings-predate-redemption`) until
  every weekly reading was observed at or after the latest redemption, because earlier readings
  still count usage the redemption cleared.
- `spendableHeadroom` is the current observed headroom and never changes with a scenario.
  Scenario outcomes are hypothetical, not advice, and not confirmed reset history.
- When the work (`durationMinutes`) would finish at or after either weekly renewal, every scenario
  is `unsupported` (`completion-crosses-renewal`). `workFirst` is also `unsupported` when every
  offer expires before completion, or when completion passes the evidence deadline (fresh
  confirmation is required), and `infeasible` (with the binding limit) when the work does not fit
  first. Missing, expired or unusable inventory leaves only `none` computed; the two
  redemption scenarios are `unsupported` with the reason.
- Stale or missing readings withhold the comparison. Collection cadence and stored history are
  unchanged; this adds no polling.

## Freshness and the next check

`freshness.allowances` has one entry per observation. It keeps two questions apart:

- **Last known** (`lastKnown`) — the newest reading for the verified account: used and
  headroom percent, when it was observed and its age in milliseconds. It stays visible however
  old it is, with its `source`. It is `null` only when the reading has no usage value or no
  observation time.
- **Safe to use** (`safeToUse`) — whether that reading may support a fit right now. It is
  `false` when the reading is stale (`stale-evidence`), undated (`unknown-freshness`), from after
  the assessment (`future-evidence`), without usage (`unknown-usage`), contradicted by another
  fresh source (`conflicting-evidence`), or of uncertain model scope. `blockedBy` lists the
  evidence reasons. The rule is the one fit uses, so a reading marked unsafe never supports
  `fits`. A stale reading is therefore visible with its age and cannot authorize a fit.

`caveats` lower confidence without blocking: `collection-offline`, `collection-interrupted`,
`not-reported` and `model-scope-unknown`. `collectionHealth` repeats the collection status
(`collected` or `cached` with the failure) and the allowance's availability.

`wait` says whether waiting could help, never when a reading will arrive:

- `forReset` — the provider-reported reset time, only for an exhausted allowance whose reset is
  still ahead.
- `forRefresh` — `scheduled-check` when the opt-in Claude refresh could run a check,
  `passive-only` for log-based readings and `none` when no check is scheduled. The on-demand
  Codex read returns `none`. Ask again to fetch another live reading.

`freshness.nextCheck` explains Claude's next eligible check from the refresh ledger
(`claude-refresh.json`), read-only, once per assessment:

| `kind`        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `on-demand`   | Codex asks the signed-in client for limits each time you run the command.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `passive`     | Log-based evidence refreshes only when the client records usage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `eligible`    | The idle heartbeat is eligible now. Reporting it runs nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `waiting`     | `earliestIfActiveAt`: no check before this, even with client activity. `heartbeatAt`: eligible without activity. `gate` is `wait`, or `cap` when the daily limit of 150 binds.                                                                                                                                                                                                                                                                                                                                                             |
| `unavailable` | `not-enrolled`, `disabled`, `halted` (with the ledger's own `halt` code), `account-mismatch` (the ledger belongs to another account, for example after an account switch), `state-unreadable` (the ledger is present but unsafe to read or fails the refresh job's own strict validation), `unverified-cache` (only saved readings answered, the live fetch time was missing, or the assessment did not read the refresh worker's config file, so the worker's own input was not verified) or `clock`. A missing ledger is `not-enrolled`. |

A `halted` result also carries `diagnosis` when the refresh helper recorded one for the ledger's
latest attempt: `source` (`check` or `diagnosis`), `termination` (`exit-0`, `exit-nonzero`,
`signal`, `timeout`, `exit-delay`, `output-limit`, `not-run`), `output` (`local`, `activity`, `error-result`,
`schema`, `not-json`, `empty`, `none`), `fields` (names of attestation fields that failed, never
their values) and `cache` (`advanced`, `unchanged` or `unverified`). A halt is reported from the
ledger alone, so an earlier `refreshed` outcome never hides it. `cache: "advanced"` is not evidence
of zero model turns.

For Claude, when the ledger is read, the assessment also carries `automaticChecks`: `stopped` when
the signed-in account's ledger is disabled or halted, `enabled` when it is enabled and not halted,
and `unknown` when there is no ledger, it is unreadable, it belongs to another account, or
`ops.json` does not pin the same client. `enabled` says nothing about health or freshness.

Both times come from the refresh job's own constants and gate (`decideRefresh`), and the tests
replay them through it. They are eligibility bounds, not run times: the Ops job ticks on its own
schedule, and whether the client was active is known only to it. No ETA is produced, activity is
not scanned, and an unreadable or missing ledger is reported, never treated as fresh budget.

### Evidence limits

- The 90-second horizon is provisional and applies to every source, so a reading at exactly 90s
  is already stale.
- `ageMs` is measured against the assessment time, not the clock when you read the output.
- `nextCheck` reflects the ledger's last write. A check by another client since then can only
  make a check eligible later than reported, never earlier.
- The ledger is trusted only for the signed-in account; it is compared and never echoed.
- This changes no polling, calibration or refresh behavior. It reads the ledger, `ops.json` and
  the private diagnostic log `claude-refresh-diagnostic.json`, all local.

### Reproducible verification

The fixed-clock cases (89s, 91s, 5 minutes and 1 hour, an account switch, an unreadable ledger
and one failed provider) are tests with injected clocks and synthetic readings:

```bash
bun test packages/domain/src/capacity/freshness-report.test.ts \
  packages/domain/src/capacity/refresh-eligibility.test.ts \
  src/adapters/shared/commands/capacity.test.ts
```

Expected: every test passes. For the same reading observed at `T0`, `safeToUse` is `true` at 89s
and `false` from 90s on, `lastKnown` keeps the same 20% with a growing `ageMs`, and a Claude
check moves from `waiting` (`earliestIfActiveAt` = T0+5min, `heartbeatAt` = T0+1h) to `eligible`
at 1h.

## Limitations

- Use the named MCP tools `capacity_assess`, `capacity_plans`, `capacity_pace` and
  `capacity_recommend` to read this Mac's capacity. The personal daemon checks its own
  bearer credential on each HTTP request. This also covers the installed worker model
  catalog. The account comes from the provider signed in on the Mac and can differ
  from the account on a connecting device.
- A client can reach the personal daemon over the trusted tailnet. A network address,
  forwarding header, tool argument or earlier request cannot supply the credential.
  Hosted OAuth and unauthenticated HTTP requests receive no host access. An unsupported
  caller gets `untrusted-caller` from the capacity tools. Check the connection to the
  personal daemon if this happens. Local CLI and standalone stdio reads still work.
- Reading capacity grants no permission to record a pace plan, promote an account,
  collect a reset or change a worker's task permissions.
- Freshness uses a provisional 90-second horizon for every source.
- Claude Code's version comes from the `claude` on `PATH`, which may differ from the running
  client. Only accepted versions are read (2.1.353 or later, below 3.0.0); others
  answer `unsupported-version`.
- `eligible` and `waiting` describe cadence only. They do not say Ops is running, that a check is
  scheduled, or that one will run: the Ops job ticks on its own schedule, ticks missed while the
  machine sleeps or Ops is stopped are not replayed, and activity is known only to that job.
- For Claude, an assessment makes one bounded collection plus one separate read of the local
  refresh ledger (never written). Eligibility needs both a ledger the refresh job would accept and
  a live, verified collection; saved fallback readings report `unverified-cache`. Cadence uses the
  live frame's own fetch time (the worker's input), never retained or model-filtered rows, and only
  when the config path read is the worker's (`CLAUDE_CONFIG_DIR` can differ); no extra read is made.
- On-demand Codex readings stay in memory. Claude caches readings privately under
  `~/.local/state/minsky/conductor`. It starts no background jobs. On macOS, the optional
  [background sampler](conductor-history.md#automatic-local-sampling-on-macos) and
  [hourly calibration replay](conductor-calibration.md#run-privately-on-macos) run separately
  when installed.

The [optional adaptive Claude refresh](conductor-history.md#optional-adaptive-claude-refresh)
uses Claude Code’s built-in usage command in a separate local Ops job. The
assessment path stays read-only with respect to provider requests.

## Routing eligibility policy (domain contract)

`resolveEligibility` in `packages/domain/src/capacity/eligibility.ts` decides which
(account, model) assignments an advisory recommendation may consider. It is a pure domain
function with no CLI or MCP surface yet: it reads no clock, credential, provider or store, and
it does not rank by quota, dispatch, spend, redeem or switch models. A later ranking layer
consumes its output.

**Inputs** (all parameters, including `assessedAt`):

- `candidates` — verified accounts, each with an opaque handle (`id`), its `AccountRef`, an
  `verified` account (the exact object `verifyClaudeAccount` / `verifyCodexAccount` returned,
  recognised by the verifier's own registry; `fromVerifiedAccount` builds one), its `billing` and
  its allowed models.
- `state`, `horizons` — the existing `CapacityState` and freshness horizons.
- `catalog` — model capability tiers, supplied by the caller. This module defines none.
- `workload` — `priority` (`background` | `normal` | `high`) and an optional
  `minCapabilityTier`.
- Optional policy: `exclusions` and temporary `preferences` (selectors on handle, provider and
  model; preferences carry `expiresAt`), a `pin`, and `allowPaidFallback`.

**Behavior an agent can rely on:**

- Only verified subscription accounts are eligible. An account whose `verified` object is
  missing, copied, hand-built or for a different account than the one named,
  with no capacity records, or whose provider answered `offline` / `interrupted` is excluded
  with a reason; its sibling accounts and providers stay usable.
- Each assignment is judged from its own account's readings. Two subscriptions from one
  provider are never combined, and no account reference or other account's reading appears in
  the output; assignments are named by handle.
- Evidence gaps (stale, unknown or missing readings, an unknown model scope) do not exclude. The
  assignment stays eligible with the gaps listed. Absent evidence is itself listed:
  `no-windows` when no allowance applies and `unreported-window` when the latest answer omitted
  one, so an empty `gaps` means fully evidenced. Only fresh, applicable, exhausted evidence that
  was observed and received by `assessedAt` excludes; later evidence is a `future-evidence` gap.
- A `pin` evaluates exactly one (account, model). If it is ineligible, the result is empty with
  the reason (`pin.reason`); it never falls back to another model or account. Preferences do not
  apply to a pin, and an exclusion naming it makes it ineligible.
- A preference only reorders eligible assignments, and only while `assessedAt < expiresAt`.
  Expired preferences are reported in `expiredPreferences`.
- Paid fallback is excluded unless `allowPaidFallback` is true, then ranks after every
  subscription assignment and carries no windows.
- `priority` is carried through and does not change eligibility. Any unknown field, including
  an identity-like one such as `requester`, rejects the whole request as `invalid-request`.
- A selector naming an unknown handle rejects the request (`unknown-account`); two candidates
  with the same account identity reject it (`duplicate-account`).

**Evidence limits.** Eligibility is only as good as the readings behind it, with the same
provisional freshness horizons as above. It does not estimate demand, so it cannot say a workload
fits. Capability tiers are the caller's claims. Identity is verifier-produced, but the module
checks that a verified object was issued for the account, not that it is still current. Priority is not yet used to order or defer work.

**Reproducible verification.** The synthetic fixtures need no provider, credential or clock:

```bash
bun test --preload ./tests/setup.ts packages/domain/src/capacity/eligibility.test.ts
```

Each acceptance case has its own test: a pin stays fixed when its model is exhausted, two
subscriptions from one provider keep separate readings, an offline provider leaves its sibling
usable, a temporary Claude preference expires at an injected `assessedAt`, and unknown accounts
are rejected without leaking another account's data.

## Passive Claude evidence (offline experiment)

**Keep passive readings out of history and advice.** Neither input below establishes
the signed-in account or when the provider measured usage. A future collector would
need independent evidence of both for that session, including across account changes.
A receipt time or scheduled reset cannot establish freshness.

| Source                                                                | Evidence                                                                                                                                                   | Limits                                                                                                                                                            |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.353, stream-json                                      | One reported session emitted a `rate_limit_event` with two weekly entries in `rate_limit_info.unifiedWindows`. No five-hour entry was seen in that sample. | The selected entry was `seven_day_overage_included`. Its model scope is unknown, even in a Fable session. One sample says nothing about cadence or other clients. |
| [Claude Code status line](https://code.claude.com/docs/en/statusline) | The documented `rate_limits` fields include independent `five_hour` and `seven_day` percentages and Unix reset seconds.                                    | Documentation and synthetic replay only. No live status line was sampled. Both windows may be absent and a redraw can repeat old values.                          |

The installed Agent SDK 0.3.257 declaration for `SDKRateLimitInfo` lists the
top-level selector but omits `unifiedWindows`. The diagnostic therefore accepts
only the sampled CLI version. It requires a valid `seven_day` entry, a recognized
selector and agreement with the selected entry. It interprets utilization as a
fraction and reset time as Unix seconds. It returns only an unbound weekly
summary and a flag for the second entry. It never assigns a model.

For sessions Cockpit already drives, [the Claude transport](../src/cockpit/claude-transport.ts)
passes parsed events to [the host](../src/cockpit/driven-session-host.ts).
That boundary could supply events without changing user hooks. Its in-memory
log holds at most 2,000 events and subscriber callbacks run synchronously.
Any future capture would have to discard private fields immediately and keep
I/O off that path. This stream does not cover standalone terminals or other
clients. The experiment attaches no listener and makes no provider calls.

Run the synthetic replay with
`bun test ./packages/domain/src/capacity/claude-source.test.ts -t "passive Claude diagnostics"`.
The same numeric input, `0.25`, yields 25% from the event and 0.25% from the
status line. Repeated receipts leave observation time unknown. The fixtures
also exercise account changes, contradictory windows and malformed units.

## Reading allowances in Cockpit

The first screen draws each provider in one row. The bar and its number say how much of the
week is left, and a thin bar below it shows the five-hour limit. A broken bar is an old
reading, with its age under the number. An empty dashed outline means that there is no
reading. A dark notch in Claude’s bar marks the points your plan keeps in reserve.

The line covers the next seven days. The round arrow marks the next weekly renewal. A filled
part is time measured at the current pace, up to a limit or to a renewal that needs a new
reading. A dashed box is the day of an announced reset without an hour, and a dashed line is
one with a time.

Short marks under the name say what needs a look, such as “Checks stopped”, “Check billing”,
“5h used up”, “Paused”, “Plan expired”, “Boost offered” or “Reset today”. A week that is used up
or nearly so has an icon beside its number instead. A dashed outline without a mark is only
waiting for a reading. The provider’s name and the marks open History and planning, which states
everything in full. The mark of an announced reset opens the post instead. Screen readers get each full statement from its mark, and the exact values
and times from the bars.

The opening comparison estimates how long Minsky can keep its current
pace. **Observed** is the rate of completed, accepted work in the last
measured interval. **Pace set** is the rate applied across Minsky. A plan
alone cannot establish that setting. The two rates can lead to different
answers.

When the same mix of work can be compared across providers, the chart
uses reference jobs per hour. **Available** shows the rates each provider
could sustain independently. **Feasible** shows how much can run together
after shared limits and commitments. Exempt work still uses capacity.

For example, suppose 10 jobs per hour are available, 8 can run together,
the setting is 6 and recent use was 5.5. A drop to 7 still covers both.
At 5.75 the setting is too high, but current use can continue. A drop to
4 is the first shortfall at current pace. Four jobs per hour can continue.

The headline uses a complete, current measurement and follows successive
forecasts for the same work. **At least** means the forecast ends while
capacity still covers use. Overlapping ranges make the answer uncertain.
If a shortfall starts first, the chart shades it only while the evidence
supports it. A recovery has its own time. If the shortfall lasts through
the forecast, the chart gives the end time. Work beyond that time or a
missing interval is uncertain.

If only some providers can be compared, the chart names them and shows
their subtotal. Without a measured comparison, **Together** gives the time
until the first limit or renewal at each timed provider’s own rate. One
timed provider gets its own name. **Codex +6h** means six more hours of
Codex’s existing work after that first event. **Until renewal** calls for
another reading then. No job transfer or refill is assumed. An untimed
allowance keeps its balance.

Compare Claude, Codex, Gemini on Antigravity, Other models on Antigravity
and Grok Build in that order. An allowance is the quota for one period.
The weekly and five-hour percentages each show how much of that limit
remains. Either limit can stop work. A provider at its five-hour limit may
still have most of its week left. The two Antigravity groups have separate
limits. The percentages cannot be added across providers or periods.

Claude’s weekly reading remains useful without an hourly target. For
example, with 99.7% left and 5 points reserved, 94.7 points remain before
the worker limit. That alone gives no duration.

When the reading ages, the number beside the bar stays at the last
measurement. Below it, **5 min** gives the age and **≈89.5–89.6% now**
shows how much would remain if recent rates held. The estimate uses
rates from the same week and plan. One supported rate gives one number.
Without a supported rate, you see just the measurement and its age.
The range carries no probability and cannot authorize more work.

### History and planning

Open **History and planning** to inspect the underlying readings, plan
and alternative scenarios. **Back to capacity** returns to the comparison.

**Forecast across providers** normally opens with the next 24 hours.
When a Codex reset has been announced, the chart opens on **7 days** if
the announcement or a Codex renewal falls later in that week. Once you
choose a range, the chart keeps it as readings arrive.

A flag on the Codex row marks the announced reset time. A diamond marks
a regular weekly renewal and a circle marks a five-hour renewal. The
announcement and the account's own renewal can fall at the same time.
The flag stays separate from the balance until the account shows a refill.
The clock starts at Now. Dashed lines lead to renewal dates even when
there is no measured usage rate. The solid bar shows the
time supported by recent usage, up to the first constraint. An × marks
projected exhaustion. A bar ending at renewal means the pace needs to be
assessed again then. A renewal changes one limit and may leave another
restriction in place. Times are local. The list uses calendar dates for events a day or more away
and includes the year when it changes. Times outside the selected range stay
in the list.

Each provider's balances, timeline and renewal dates share one row on the
phone and desktop. Week comes first and 5h follows whenever the provider
reports it. If a balance is available without a renewal time, the balance
stays visible. Collapse the forecast to keep the balances and shortfalls.

The step chart counts allowances with a time estimate. **Together** lasts
until the first of them runs out or needs a new reading at renewal. Select the
chart to see which allowances have time left after that change and which
lack estimates. The chart assumes each keeps its own recent workload. For
example, if two allowances last two and eight hours, they support two hours
together, followed by six hours on the second one. It assumes no job moves.

**If Codex resets** shows what would change if a full week replaced the
current week at the announced time. The dashed line uses the same recent
pace. **Scheduled for** gives a specific time. **Due by** gives a deadline.
The reset could happen earlier, so a gap before the deadline is possible.
Gaps shorter than a minute show as **<1 min**.

If the five-hour limit renews first, check it again at the time shown.
A new reading is needed to tell whether Codex can keep going through the
deadline. There is no dashed extension in this case. When a comparison
expires, the extension disappears. The first screen always covers seven days,
so the solid bar does not grow. The
ordinary forecast still uses the regular weekly renewal. New readings
supersede the comparison.

**Pace and decisions** shows recorded history on the left of Now. Choose an
allowance and switch between **Pace**, in percentage points of that allowance
per hour, and **Balance**, the percentage left. A dashed target can appear
even when there is no measured pace history in the selected range. A recent
measurement in the reset estimate can still be available. Dated markers include changes to targets, budget choices,
recommendations, issued instructions, planned resets and observed refills.
Select a marker to inspect the evidence. If it contains several changes,
select it again to cycle through them, or open **All changes** for the list.
The first observation, confirmation and announced deadline can all differ.
An instruction alone cannot establish the actual pace.

If Codex refills early, the chart can show both weeks when the service
confirms which week replaced the previous one. The line stops at the last
reading of the old week and starts again at the first reading of the new
week. The gap marks time without observations. Only measurements within
the new week can describe the current weekly pace.

Claude and Codex can supply an optional `outlook` beside the existing
reading. The page matches the provider, observations and renewals to the
reported limits. Antigravity can supply a separate rate for each window
of each model group. Both windows need matching estimates to contribute
time together. Older servers can report renewals without an observed rate.

The count includes only options with confirmed room. They need a current
weekly reading and more than 5% left in each reported window. A missing Codex
five-hour reading gives no assurance about that window. A budget pause or a
confirmed stop can exclude a provider even when its counters are positive.
Low balances appear in amber and empty ones in red. Older readings are dated.
Open **Limits, renewals and last readings** for the observation times.

Claude’s shared limits apply across models. Fable is part of Claude. Its
ceiling accounts for both weekly limits and a Claude pause includes Fable. The shared week and five-hour balance each show their own renewal. A zero
balance in either window pauses use. The raw Fable cap appears in the
expanded readings.

Grok Build shows one weekly allowance. On the X subscription, Grok Bot,
the editor, the terminal client and the Grok apps [share this pool](https://docs.grok.com/build/agents-window/models-and-pricing).
Expand **Limits, renewals and last readings** to see the plan, the signed-in
Grok CLI source and the observation time. A renewal marks when to check
again. The row needs a new reading to show a refill.

The private page runs `grok usage --json` on the host when you open
Conductor. This can contact Grok without starting a model turn. After a
successful read, the visible tab checks again every 90 seconds. A failed
read stops the timer. Returning to the tab or reconnecting checks again.
For a missing reading, check that the unified 2.x CLI is installed and
signed in with `grok login` on the host.

**Not counted** beside a positive Grok balance can mean the CLI did not
confirm that pay-as-you-go is disabled. When billing is unverified,
Conductor shows the CLI’s pay-as-you-go reading if available. Even when
the CLI reports zero, [Usage & Billing](https://grok.com/dashboard/usage)
can show additional usage. Check [additional usage credits](https://docs.grok.com/build/agents-window/help/account-and-billing/overages)
before assigning work. Zero spending so far does not establish a spending
cap. The balance alone cannot authorize a worker or predict how long it
can run.

Antigravity loads automatically while Conductor is visible. The host can
contact Google through its signed-in `agy` command. Gemini and Other models have separate limits.
Other models includes Claude on Antigravity. If a request fails, the page says
**Limits unavailable** and stops scheduled checks until you return.
Antigravity needs both renewal times for an allowance to count. A full balance
can still appear when its renewal time is unknown. A passed renewal needs a
newer reading.

A balance can be current before there is enough history to estimate a time.
For each Antigravity window, Cockpit compares at least 30 minutes of visible
readings from the past hour. It keeps those readings in memory on the private
listener. A restart, a failed read, a gap longer than 90 seconds or a change of
sign-in starts the comparison over. If Cockpit cannot verify sign-in continuity,
it shows the balance without an estimate.

On an Apple silicon Mac with the Homebrew Antigravity CLI and its default
unified sign-in, each private reading can compare the creation and modification
dates of the sign-in record in Keychain. A local helper checks the dates before
and after the reading with prompts disabled. It requests no password or token.
Only a comparison value stays in memory. The dates and comparison value stay
out of the browser. A credential refresh can restart the 30-minute comparison
even when the account stays the same.

A higher balance or a new five-hour period starts a new comparison for that
window. A change to either weekly period restarts both groups. A flat balance
doesn't establish a rate. When a renewal comes first, Conductor shows when it
can reassess the window. Both the week and five-hour limit need a measured rate
before a group contributes to the combined time.

When a global **Codex reset** is announced, the notice distinguishes the public
deadline from a refill observed on this account.
Only the latter confirms a new balance. With a supported estimate and an
active, attributed deadline, the Codex row compares the two and links to the
announcement. A disputed deadline cannot support that comparison.
Room for extra work is a share of the
Codex week after reserving ordinary use. It expires at the displayed cutoff.
**In use** shows the last confirmed pace and **Recommended** shows the target.
Open the notice for the announcement time, recent use and total target rate. One weekly point is 1% of the weekly allowance.

**Claude budget and usage history** holds the detailed weekly plan. Claude
reports a budget and a series of readings that support this additional view.
When projected usage falls below the budget, the summary shows how much
could remain at renewal. The history graph uses the share already spent to
compare it with the budget. Any decision needed from you stays visible when
the history is closed.

**Estimate a workload** opens the calculator for one provider at a time.
Choose Claude or Codex when both have readings. Changing the run count or
estimated costs leaves live balances unchanged. The comparisons below it
show how fast the allowances would need to be spent to run out, usage
relative to elapsed time and, when supported, a Fable reset scenario.
The calculator is hidden when neither provider reports limits.

## Keeping Claude and Codex limits current

Open Conductor and leave the tab visible. Cockpit checks for saved Claude
and Codex readings every five seconds. It checks the plan and Antigravity
every 30 seconds while available. Hidden tabs pause periodic checks. If an
Antigravity read fails, return to the tab to try that source again.

**Checking for updates** stays visible while any request is in progress.
**Last check** shows when Cockpit last checked for saved Claude or Codex
readings, even if the values stayed the same. Each provider's observation
time stays with its own limits. If your device loses its connection, the
page waits for it to return and checks again automatically.

The initial visible Claude request and a return to the page
send `X-Minsky-Conductor-Refresh: visit`. The host decides whether a new
observation is due and allowed. Interval reads stay passive. The earliest
possible check is not a scheduled update.

A dot beside Claude identifies a check in progress. During a check, the
collector protects against a crash by recording the attempt as incomplete.
Cockpit recognises a recent live attempt on the same verified enrollment.
That display preserves the collector's crash protection. A stopped check
still shows a warning and the time of the last saved reading.

A check that a visit starts keeps running to its end even if Cockpit restarts
or stops, and ends itself after about a minute at most. If a check is cut off
all the same (killed, overrunning that limit, the Mac losing power, Ops forced to
stop), the warning can show until the next scheduled run, within a minute or two.
The checker then goes on by itself and tries again after a wait of 10 to 60
minutes. See [the history guide](conductor-history.md) for the details.
A warning that stays has another cause.
`bun --no-env-file scripts/refresh-claude-usage.ts --status` names it and says
whether `--rearm` may lift it.

- **Age is a stated condition, not a lock.** The research-runs planner, the
  renewal comparison, and the Fable reset comparison use
  the last known balances, however old. Once a reading is older than 90 seconds,
  each of them says "Based on your balance at <time>, <age>" and words the
  balance as last seen. When the balances were observed at different times, the
  line gives the range and the oldest age, and the planner adds each aged row's
  age. Beside a current balance the line covers only the last-seen ones. Age is judged from the source's own observation time, so
  receiving the same old response again never makes it look newer. Past the
  hourly idle interval the page also says that no newer Claude reading has
  arrived.
- **What still withholds a comparison.** A row whose scheduled renewal has
  passed reads "Check renewal"; no balance is assumed to have refilled. A row
  that is Unavailable, needs a model specified, has an unverified time or is
  Incomplete is withheld too. Other rows keep working.
- **Run count.** The research-runs planner takes any whole number from 0 to
  10,000. It says how many runs fit, which limit binds and whether the entered
  count fits. Up to 12 runs the chart draws every count. Above that it draws
  zero, the last count that fits, the first that does not and the entered count.
  A count past 10,000 has no column; the page says more than 10,000 fit.
- **Usable Fable.** Fable also draws on the shared weekly allowance, so the
  headline and the Fable weekly row say how much of the Fable balance can be
  used and which limit is lower: the shared week, Fable's own limit, or both
  alike. The amount is rounded down. It is worked out only from the readings the
  reset comparison accepts. Otherwise the page says the usable amount is unknown
  and why: no Fable share was reported, the two weekly readings were taken at
  different times, the two weekly limits renew at different times, a renewal has
  passed, a weekly reading is missing or can't be used, or the readings
  contradict each other. A possible reset is never counted. A Fable balance of
  zero gets no such line.
- **Fable reset points.** The comparison takes tenths of a point, typed or set
  with the slider. "Try the current limit" (or "last seen limit") fills the
  exact usable amount, which may have more decimals.
- **Agent advice is stricter.** `capacity.assess`, `capacity.recommend` and the
  delegation offer keep their own freshness rules. This page only lets a person
  explore plans and starts no work.
- **Automatic Claude checks have stopped.** This notice can appear even when
  the last reading is fresh. A reload marks a visible visit. The host prevents
  collection when checks are stopped, enrollment is absent or the daily limit
  has been reached. If the notice is absent, the checker
  may be configured or its status may be unknown. Neither confirms that
  checks are succeeding.
- **Stable inputs.** A re-read that reports the same observations leaves the
  planner and any estimates typed into it untouched, even when the assessment
  time advances.
- **Failures.** A network or collection failure keeps the last Claude reading and says
  the renewal failed. Denied access, a signed-out account or a missing usage
  record removes the automatic reading; nothing private is retained.
- **Codex on the Cockpit page** updates when activity on the host produces a new local sample.
  The separate assessment and recommendation commands read live limits on demand.
  Idle time alone never makes an automatic Codex reading overdue. The private
  route checks the host's owner-only, file-backed ChatGPT sign-in before and
  after looking up that account in local Postgres. Only windows recorded
  together for the regular Codex allowance appear. No active provider request
  is made. A transport failure removes Codex from calculations. The overview
  can retain its dated last reading. Loss of access clears it.
  Run `bun --no-env-file scripts/check-conductor-codex.ts` locally to check
  the binding and display parser without printing balances or identifiers.
- **Version evidence.** Simultaneous owner reads share the same version lookup.
  A matching local record can avoid starting `claude --version` on a cold read.
  Each read checks the signed-in account independently.
  Cockpit reuses a successful result while the resolved path and file stamp match.
  If the two-second deadline expires, the executable changes during a check, or
  its identity cannot be read, Cockpit cannot confirm current Claude limits.
  Keep any earlier reading dated and out of current recommendations. A later
  read can retry. A private diagnostic distinguishes a version failure from a
  failure to collect usage. Neither means the account ran out of quota.

### The plan view

The plan view shows what was decided, the pace, and when the allowance runs out. It comes from a third read, `POST /api/conductor/pace`,
requested every 30 seconds while visible. Open **Forecast assumptions and history** for the underlying
decision, budget, usage rate, reset assumptions and earlier plans.

The separate [Area priorities](conductor-pace.md#area-priorities) panel before the calculator
stores a project's order and compares hypothetical schedules. It does not change the account plan.

- **Failures.** Unlike the Claude reading, a plan read that fails is not kept.
  The view then says "Can't tell" with the reason (the cockpit did not answer,
  this device may not read it, the account is signed out, or the answer has a
  shape the page does not know) and asks again by itself. It never goes on
  showing numbers from a read that has since failed. The calculators keep
  working.
- **A cockpit without the route** answers 404, and the view says that this
  cockpit does not offer the plan read yet.
- **A part the page does not know.** The page checks each part of the answer
  on its own (the plan, the verdict, each level, today, the plan's course, the
  forecast, the reset, who works, what needs you, the plans so far, the
  readings and the events). A part with a value this version of the page has
  never seen reads "unknown: this page does not know this part of the read" in
  its own row or line. When the plan is unread, Working also says that the
  plan is unknown. When the verdict is unread, it says "Can't tell". Only an answer that is not a
  pace read at all, or one in which no part is known, is "Can't tell" as a
  whole.
- **Unknown values** are shown as "unknown" with the read's reason, never as
  0 or as a calm line. Just after a reset, for example, the pace and every
  forecast time are unknown until enough new readings exist. When the read
  gives a reason why it cannot say the plan’s pace, the Pace row explains it.
  An unknown level gives its reason.
- **An old reading.** The view says when usage was last read and gives every
  value with that time. The read decides when a reading is too old; the page
  compares no ages itself.
- **Forecast times** are ranges. A range whose slow end does not come before
  the level renews is written "not before" its earliest time. The page says
  which week level runs out first only when its range ends before the other's
  begins. When the plan aims to have the level the verdict names used up by a
  time, and that level's whole range lies before or after it, the verdict says
  how much earlier or later, also when the two weeks' ranges overlap. When
  the target lies inside a closed range, the verdict says when the plan sets
  it. With a reset left, a week level's forecast and a verdict that quotes
  that forecast say "if no reset is used" where that is what the read assumes.
  When overlapping run-out ranges come from different reset scenarios, the
  verdict gives the times separately.
- **Reset loss.** While a reset is left, the Reset row says what using it now
  would give up. A whole-week reset names the unused part of each week. A
  Fable reset gives one loss and its equivalent in shared-week points. The
  row leaves out zero amounts and explains gaps in what it can report.
- **Open questions.** The You row links the named question when it has an
  address or UUID. With a short ID it shows the ID and links to Open questions.
  With no question named it says so and links to the same list.

## Promotions and reset grants

Temporary usage boosts and one-off reset grants are not read from any provider field; they are
operator-entered and evaluated separately from these readings. See
[conductor-promotions.md](conductor-promotions.md).

## The pace plan and the run-out forecast

The plan the account owner chose for the week, the measured pace and the forecast of when each
line is reached are one read, built from these stored readings. See
[conductor-pace.md](conductor-pace.md).

## Messages on the phone

The account owner is told without asking when the Claude week renews, when readings stop, and when
an allowance is nearly full. See [conductor-notices.md](conductor-notices.md).

## Which plan each program uses

`capacity.plans` says which AI plan or metered key each program on this Mac uses, how that is known
and how old it is. Ask it instead of guessing from file names.

```bash
minsky observability capacity plans
minsky observability capacity plans reviewer
minsky observability capacity plans antigravity
minsky observability capacity plans grok
MINSKY_ANTIGRAVITY_PLAN=pro minsky observability capacity plans
```

The optional program is `claude`, `codex`, `reviewer`, `benchmarks`, `embeddings`, `summaries`,
`antigravity` or `grok`. The command line prints text. MCP returns the same answer as rows.
The `capacity_plans` tool checks the same host read permission as `capacity_assess` before
opening files or starting a child process.

Selecting `grok` reads the same weekly allowance as private Conductor.
The unfiltered command does not start Grok. A successful check returns the
plan, fraction remaining and renewal, with `basis` set to `own-sign-in`.
A zero balance is `exhausted`. An expired, missing or invalid reading is
`unknown`. Only an explicit disabled payment mode sets `includedOnly` to true.

Selecting `antigravity` runs `agy usage --json` with agy's own sign-in. This can contact Google.
The response reports limits but leaves the plan name unknown. To record Google AI Pro for the
calling process, set `MINSKY_ANTIGRAVITY_PLAN=pro`. This also includes Antigravity in the
unfiltered list. With no record, the unfiltered list stays offline.

Gemini has its own weekly and five-hour limits. Claude and GPT share a separate pair inside
Antigravity. For each group the row gives the fraction left and the renewal time for each window.
Both windows need a positive reading and a future renewal for `headroom`. If agy omits the
renewal, the fraction still appears with `resetsAt` set to null. A zero in either window means
`exhausted`. Otherwise a missing, invalid or expired reading or renewal leaves availability
`unknown`. Overall headroom means at least
one group has room. If agy is missing or fails, availability is `unavailable` and the command
still returns the recorded plan.

- **The plan name** is read when you ask, from Claude Code's state file and from Codex's sign-in.
  Both keep the name from when they last fetched it, so the answer gives that time.
- **The reviewer's ChatGPT sign-in names no plan.** Its verified login is compared with the one in
  Codex's sign-in, in memory. The same login means the same plan.
- **Which sign-in or key a program uses** comes from a table in
  `packages/domain/src/capacity/plan-use.ts`. An answer that rests on the table says "expected from
  the code, not confirmed by the running program". Update the table when a program changes.
- **The reviewer can confirm its own rows.** When `reviewer-ai-routes.json` in Minsky's state folder
  names a process that is still running, the rows say what the reviewer reported when it started.

When the plan is unknown, the answer gives one of these reasons:

| Reason                  | Meaning                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `not-signed-in`         | The sign-in was not found.                                                           |
| `login-not-recognized`  | The reviewer uses a login, token or configuration that no sign-in read here matches. |
| `no-login-in-sign-in`   | The reviewer's sign-in holds no verified login.                                      |
| `company-plan`          | Codex is on a company plan. One login can hold a personal plan beside it.            |
| `not-visible-from-here` | The sign-in names no plan that this command knows.                                   |
| `not-recorded`          | No recognized local plan name was supplied for Antigravity.                          |
| `unreadable`            | The file could not be read.                                                          |

Minsky omits logins, account IDs and tokens. The Grok row can include
the CLI’s `payAsYouGo` mode, `usedCents` and `limitCents`. Unknown amounts
are `null`. The command shows dollar amounts when it explains a billing
warning. These figures describe the CLI meter. Check the dashboard for
account usage and [invoices](https://grok.com/dashboard/billing#invoices)
for charges.

Minsky reads the other sign-ins locally without writing, renewing a token
or making a request.

Limits:

- Only the usual places are read: `~/.claude.json`, `~/.codex/auth.json` and
  `~/.config/minsky/reviewer-siwc.json`. A program started with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`
  has another sign-in, which is not seen.
- The desktop app and isolated benchmark runs have sign-ins of their own, which are not compared.
- If Codex keeps its sign-in in the system keychain, an old file can remain. It is read as if it
  were current.
- If the reviewer signed in to a company plan under the same login, this is not visible while Codex
  is on a personal one.
- Minsky's settings are not read, so the rows for embeddings and summaries give the default provider.
