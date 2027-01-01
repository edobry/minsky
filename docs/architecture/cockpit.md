# Cockpit

Operator-facing mission-control web app for Minsky. Local-only v0 (`minsky cockpit`); web-primary, no TUI investment. Architecture is shell + widget framework — each widget is a self-contained module declaring its data dependencies, shipping independently, degrading gracefully when dependencies aren't ready.

## Stack

| Layer           | Value                                                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------- |
| Runtime         | Bun                                                                                                        |
| Server          | Express (`src/cockpit/server.ts`)                                                                          |
| Frontend        | React + Vite + Tailwind + shadcn/ui + TanStack Query (`src/cockpit/web/`)                                  |
| Widget contract | Custom registry (`src/cockpit/widget-registry.ts` + `types.ts`)                                            |
| Config          | None per-widget (registry-gated); future cockpit config → `cockpit` tree in `~/.config/minsky/config.yaml` |

Deeper engineering conventions: `src/cockpit/CLAUDE.md` (auto-loaded for any file under `src/cockpit/**`).

## Shell

The app shell is a persistent left **rail** (attention digest pinned at
top → workstream spine → browse entity entry points; replaces the former hamburger/NavSheet
overlay) beside a **tabbed workspace**: list pages navigate the main pane, while entity
details (a task at `/tasks/:id`, a conversation at `/conversation/:id`, a workspace at
`/agents/:id`) open as URL-driven tabs in a
working-set strip (`TabBar`, hidden when empty; state in localStorage). The ⌘K command
palette is mounted globally.

### Side peek

Over that shell sits a **side peek**: clicking an `EntityRef` opens the entity in a pane
above the current page rather than navigating to it (`PeekHost`, mounted in `Layout` as a
sibling of `<main>` so the page behind stays mounted). Operator-facing behavior and gestures:
`docs/cockpit-ui.md` §The side peek.

Three properties are load-bearing and easy to break:

- **The pathname never changes.** Pane state lives entirely in a `?peek=` query parameter,
  derived on every render with no second copy (`lib/peek.ts`). That is simultaneously why the
  peek is URL-addressable, why Back closes it, why the pane LIST is ephemeral with nothing
  persisted — and why it opens no tab, since `TabsProvider`'s open-on-visit effect keys on
  `matchEntityRoute(pathname)` and a search-only change cannot reach it. **A peek therefore
  cannot be implemented as a route change**; that is the constraint the whole design turns on.

  Read "nothing persisted" as scoped to the pane list, which is what the URL contract is about.
  The pane WIDTH is a separate dimension and deliberately does persist, in `localStorage` via
  `lib/peek-width.ts` — a durable preference about this screen rather than part of the
  peek's address, so a copied peek link carries which entities are open and never the copier's
  window size.

- **The panes are non-modal, and an outside CLICK dismisses the whole assembly.** Coexisting
  with a live page is the feature, so there is no scrim and clicks reach the page behind. What
  "outside" means is the load-bearing part: Radix computes it PER PANE, and taking that reading
  literally would break the hold gesture — a shift-click lands outside the open pane, so the
  pane would close at the same moment the hold opened the next one. `lib/peek-dismiss.ts` owns
  the verdict instead, exempting every pane, every entity ref, and the assembly's own chrome
  (the chrome exemption is the resize divider,
  which is a flex sibling of the panes and so "outside" all of them). Esc remains the
  one-pane-at-a-time unwind, and the FOCUS path never dismisses — tabbing behind a pane is not
  a dismissal gesture. Non-modal also means panes do NOT trap focus (verified in
  `@radix-ui/react-dialog@1.1.15`: `DialogContentNonModal` sets `trapFocus: false`), which is
  unavoidable — a focus trap needs exactly one region to trap into, and the hold gesture
  allows two live panes.
- **One renderer per entity.** A peeked entity renders the SAME component its full page
  renders (`PeekBody`), never a compact second implementation that would drift. Types without
  a shareable body render an open-as-page affordance carrying no entity fields rather than a
  miniature stand-in; `PEEKABLE_WITH_BODY` pins the split and a test asserts the exact list
  (every routable type currently has a body).

The pane-list algebra and wire format are pure and separately tested (`lib/peek-codec.ts`) —
an ordinary open replaces the last pane, a held pane survives so the next lands beside it, and
growth costs a gesture per pane, so there is no cap or eviction policy.

### Keyboard shortcuts

| Chord            | Action                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `⌘K`             | Open the command palette (`CommandPalette.tsx`)                                           |
| `⌘⇧]` / `⌘⇧[`    | Next / previous tab in **strip** order, wrapping at both ends                             |
| `⌃Tab` / `⌃⇧Tab` | Next / previous tab in **recency** order; holding `⌃` walks a frozen order, as in VS Code |
| `⌘W`             | Close the **active** tab; inert when no entity tab is in view                             |
| `⌘⇧W`            | Close (hide) the cockpit window                                                           |

The palette and the tab-cycling chords are suppressed while focus is in a text
input, textarea, select, or contenteditable host. `⌘W` and `⌘⇧W` are not: they
are macOS **menu accelerators** (Window ▸ Close Tab / Close Window), which fire
regardless of focus and never reach the document. That is the point of the
choice — an accelerator also renders its chord in the menu, and does not depend
on a chorded key being delivered to the webview, which remains an open question
for the cycling chords above. `⌘W` reaches SPA state through the
ADR-023 native→SPA seam: `menu.rs eval_close_active_tab` evals
`window.__minskyCloseActiveTab`, installed by `components/TabCloseBridge.tsx`.

**The tab shortcuts only work in the Tauri cockpit window, not in a browser tab.** Browsers
reserve those chords for their own tab strip and never deliver them to the page, so there they
are inert by construction — no detection or feature flag is involved. Owner:
`components/TabKeyboardNav.tsx`; the ordering primitives it drives (`stepInOrder`,
`mruOrderedPaths`) live in `lib/tabs.tsx`. `⌘1`–`⌘9` ordinal jumps are deliberately absent:
they need a spatially stable strip, which the working-set model does not guarantee.

Two id-spaces (do not conflate; vocabulary per ADR-022 stage 1): `/agents` and `/agents/:id` are keyed by the **Minsky workspace sessionId**
(`SessionRecord`); `/conversations` and `/conversation/:id` are keyed by the **harness
agentSessionId** (ingested transcript). The workspace detail page bridges the two, linking to the
conversation at `/conversation/:agentSessionId` (served by `GET /api/agents/:id`). (`/agents` and
`/agents/:id` keep their existing names — the Agents list/detail pair is a separate naming
decision, out of scope for the ADR-022 rename.)

### How the workspace ↔ conversation link resolves

`GET /api/agents/:id` returns a `conversations[]` array of candidates, each
`{ agentSessionId, startedAt, source }`. **`source` is the provenance discriminator** and takes
one of two values — the union is declared once, in `src/cockpit/conversation-link-source.ts`, and
imported by both the server route and the SPA type:

| `source`           | Meaning                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `link-row`         | A row a writer stamped in `minsky_session_links` (`session_creator`, `pr_author`, `subagent_spawn`, `driven_spawn`, `cwd_match`). The authoritative case. |
| `derived-agent-id` | Derived from the workspace record's own `agentId` when NO writer stamped a row. Existence-checked against `agent_transcripts` before being emitted.       |

Resolution order: link rows first; the derived fallback runs **only when the link-row query
returns empty**, so a stamped row always wins and the two can never both appear for one workspace.
The derived candidate carries `confidence: null` — there is no writer confidence to report, and
inventing one would let it sort against real values.

Two properties keep a derived link honest, and both are deliberate rather than incidental. It is
**existence-checked**, so it can never point the Conversation tab at a conversation this
deployment has not ingested. And it is **marked rather than folded in**, because ADR-006
§Consequences states the identity scheme has _"No forgery defense"_ — a self-declared `agentId`
is a weaker basis than a row a writer stamped, and a consumer that cares about the difference must
be able to see it. Only ADR-006's `conv` scope yields a candidate: `unknown:hash:*`, `proc`,
`inst`, and `run` name something that is not a conversation, so those workspaces keep reporting
an empty `conversations[]`.

Note for consumers: `source` is an additive property of the `conversations[]` elements. Clients that ignore unknown properties are unaffected. The SPA reads it via
`ConversationCandidate` in `web/widgets/RunDetail.tsx`. Resolution uses no `cwd LIKE`
fallback — that was a heuristic, and nothing here reinstates one; `SessionRecord.agentId` is a
recorded fact about the workspace, which is why it is an admissible source where cwd-matching was
not.

## Routes

| Path                       | Page                | Purpose                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                        | Home                | Triage radiator: needs-you band (all pending asks, tier-ranked, flood-collapsing, tier-distribution health chip) + fleet liveness strip + substrate band (one calm line when healthy; anomalous subsystems expand to their full status cards); the rail is the navigation surface (nav tiles removed)                       |
| `/agents`                  | Agents              | Workspaces in flight — rows open the workspace detail at `/agents/:id`                                                                                                                                                                                                                                                      |
| `/agents/:id`              | Workspace detail    | Workspace entity tab — liveness, linked task, recent commits, PR state, conversation link (`WorkspaceDetailPage`/`WorkspaceDetail`)                                                                                                                                                                                         |
| `/conversation/:id`        | Conversation        | Conversation entity tab — readable conversation view of the transcript                                                                                                                                                                                                                                                      |
| `/context`                 | Context             | Agent context inspector                                                                                                                                                                                                                                                                                                     |
| `/workstreams`             | Workstreams         | Active work streams; `?altitude=` selects the slice (see Widget parameterization)                                                                                                                                                                                                                                           |
| `/tasks`                   | Tasks               | List + graph subpages (`/tasks/graph`, `/tasks/:id`)                                                                                                                                                                                                                                                                        |
| `/asks`                    | Asks                | Interactive ask management                                                                                                                                                                                                                                                                                                  |
| `/proposals`               | Proposals           | EngProd toil-miner curation gate: filed `engprod-proposal` tasks grouped by mining run, with evidence + Accept (tag swap to `engprod-accepted`) / Reject (CLOSED) — task row + ledger verdict, atomically — see `src/cockpit/routes/engprod-proposals.ts`)                                                                  |
| `/activity`                | Activity            | Event stream                                                                                                                                                                                                                                                                                                                |
| `/services`                | Services            | Shows all five service cards even when healthy, regardless of the project filter. The Home status line links to these cards except for Reviewer. The reviewer card links to `/reviewer`.                                                                                                                                    |
| `/reviewer`                | Reviewer            | Open Reviewer from Browse in the sidebar or phone drawer, Home or Services. The service summary covers all projects. The queue and history follow the selected project. Use the status counts to filter open and draft PRs, then expand a row to compare commits, findings and checks.                                      |
| `/conductor`               | Conductor           | The page reads Claude and Codex usage from the host every 30 seconds while visible and on return. Balances show their observation age. Planning uses only current readings. Explicit imports override one provider in the current tab. See [Conductor](../conductor-capacity.md) for source and freshness details.          |
| `/embeddings`              | Embeddings          | Provider health + index coverage                                                                                                                                                                                                                                                                                            |
| `/memories`                | Memories            | Memory subsystem — browse, search, detail, health, plus curation worklists and a growth panel. Two page VIEWS swap the table out entirely: `?mem_view=families` and `?mem_view=duplicates`. Filter state lives in `mem_f_*` URL params so a view is shareable                                                               |
| `/settings`                | Settings            | Cockpit configuration + credentials                                                                                                                                                                                                                                                                                         |
| `/plant`                   | Plant Board         | Whole-system VSM plant board; S2 valve interlock count is derived                                                                                                                                                                                                                                                           |
| `/plant/interlock-history` | (redirect)          | **Absorbed into `/interceptors`** — redirects. Its install date / commit link / `retrospective.fired` correlation now render on the interceptor detail view, joined on the catalog's `sourceFile`. Two pages listed the same corpus with different memberships; the redirect is kept for bookmarks, per ADR-020's precedent |
| `/interceptors`            | Interceptors        | The enforcement corpus: what intercepts, where on the turn, what it costs, and when each one landed                                                                                                                                                                                                                         |
| `/shares`                  | Shared links        | Inventory of conversations published as public read-only links — live and revoked, with last-access time and a revoke control                                                                                                                                                                                               |
| `/s/:token`                | Shared conversation | **The only PUBLIC page.** One conversation, read-only, no account required, no cockpit chrome. Mounted as a sibling of `AuthGate`/`App` in `main.tsx`, not as a route in this table's tree — see §Published conversation share links                                                                                        |

### HTTP errors and unavailable services

| Status  | Meaning                                            | Caller action                                                                               |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **503** | A required dependency or read slot is unavailable. | Use the route's explanation, show the unavailable state and keep the usual refresh cadence. |
| **500** | The handler encountered an unexpected error.       | Investigate the defect.                                                                     |

Database-backed handlers call `respondIfDatabaseUnavailable` in
`src/cockpit/db-unavailable-response.ts`. It uses `isDatabaseUnavailableError` to follow
the cause chain through Drizzle to the driver. A dropped connection or an exhausted pool
such as Supavisor `EMAXCONNSESSION` on `GET /api/changesets` returns 503. A missing provider
also returns 503 and can require configuration. The response normally describes the cause.
A guard in `src/cockpit/db-unavailable-response.test.ts` checks the classification and lists
the exceptions where the handler has no error object to inspect.

The Reviewer queue also returns 503 for an unresolved project, repository mismatch,
unavailable GitHub data, a busy reader or a read deadline. Check the response before
diagnosing a database outage. It reports safe categories and omits raw provider diagnostics.
Where some data remains available, the list returns 200 with the missing sources identified.

## Reviewer queue API

`GET /api/reviewer/queue` reads open and draft PRs from GitHub. It accepts a registered
`project` slug, omitted or `all` for all projects. Invalid parameters return 400.
A repository must match the selected project before any checks or threads are requested.

The dated response carries `rows` and an `unavailable` list. Each refresh reads the open PRs
of up to eight repositories, newest first in pages of 50, including the last 20 reviews per
PR. All repositories share eight further pages per refresh, read within its first five seconds.
If they run out, or a page fails or takes too long, the PRs already read are kept and
`unavailable` lists "pull requests".
A partial list cannot establish that the queue is empty. Select a project
to see its repository directly. Incomplete review history leaves the verdict unknown.
A standing decision needs the bot's identity, its original head marker and the commit
associated with the review. A new push can make an approval stale. A failure on a later
attempt can coexist with an earlier decision on the same commit.

Activity joins leases, deliveries, submission failures and recorded finding locations by
repository, PR and full commit. The delivery lookup uses the received-time index and the
same 24-hour window as the service summary. Older PRs carry `deliverySince`. A posted review
keeps its verdict at any age, because leases and submission failures have no time limit. An
older attempt on the same commit that was skipped or failed before submission stays unseen.
Only a PR with no review and no delivery in the window reports earlier deliveries as
unavailable. Delivery totals include concurrent duplicates, which
also have their own count. Only a real attempt can supersede the prior attempt.
An active lease gives elapsed time. Findings and optional pass evidence require a unique
matching round. A complete incremental pass covers only the incremental diff. The service
summary shows the configured provider and model independently.

The queue checks the exact repository spelling returned by GitHub, the registered spelling
and the lowercase name against the Reviewer indexes. If multiple records match the same
lease or failure, activity is unavailable. Multiple posts leave the round unknown.
A manual retrigger using another spelling can leave evidence outside those lookups.

The page follows the tracked Changesets refresh. It withdraws current claims on a failed
refresh or when a snapshot reaches 15 seconds, including time spent fetching it. Expiry
uses the query's stale notification and does not request another read.
The queue spends at most the first half of that window waiting for optional pass details.
If the base read finishes later, it skips the lookup. If the lookup stalls, the response
keeps the base rows and marks pass evidence unavailable. The list slot stays occupied
until the outstanding read settles.
The first five matching PRs appear in queue order. The status counts cover the full
snapshot, including PRs behind **Show all**. **Longest without activity** clears the
filter and focuses the PR link. Opening a title brings up the changeset alongside the
queue. Back returns focus to that link. Escape closes expanded evidence and returns
focus to its control.

Finding labels describe observed events. A file comparison checks the exact path
between the finding and approving commits. A rename or a revert can hide a change.
**Downgraded by Reviewer** means the bot reduced the severity in the same review.
These observations cannot establish a fix or a false positive.

To load details, supply `repository=owner/repo`, `pr` and the full `sha` together. The route
checks the open head and returns 409 if the PR closed or the commit changed. If that
project's snapshot still includes the same repository, PR and commit, the page withdraws
current claims and refreshes the active list. A late conflict cannot invalidate a new head.

CI counts and open, non-outdated bot threads are separate observations. An unread legacy
commit status makes CI partial.
An incomplete thread page leaves the count unknown. Expanding a row or refreshing its
details triggers these reads. List refreshes do not fetch details. While a snapshot is
stale, the last filtered list stays in place. Current status and dated details are
withheld until a fresh snapshot confirms the same PR and commit in the visible list.
A head-change warning remains visible while the replacement list loads.

If a fresh snapshot changes the commit, removes a PR, moves it past the five-row
preview or changes its status so it leaves the active filter, its inspector closes.
A status with no matches stays selected until the reader changes the filter.
**All** clears it. Reopening a PR loads its details on demand.

A refresh button keeps focus while the request runs and ignores repeat presses.
If the focused control disappears, focus returns to the same PR link when that
commit is still visible. If the row or a focused list filter disappears, focus
returns to the queue heading. These updates leave focus elsewhere alone.

## Reviewer history API

On `/reviewer`, choose 24h, 7d or 30d in **Trends** to change the period for both sections.
The current queue stays open. **Latest record** opens the first record on the unfiltered
first page. **Model filters** exposes timing labels and, when available, observed provider,
model and lens. **Search** applies the fields to the selected project and period.
Trends keeps the full period totals. Open a record for its source, full commit
and link to the PR in that repository. Only a timing record uniquely matched to a post outside
the period shows that post’s verdict in the inspector. It does not count toward posted totals.
Unmatched or ambiguous timings show an unknown outcome. Skips are labeled separately.
**Refresh history** reloads the period and returns to page one with the applied search fields.
If the evidence changes between pages, use **Restart history** to start again from page one.

Select a posting bar to see just those verdicts in History. Arrow keys move between bars.
Enter selects the focused interval. **Clear interval** keeps the other applied filters.
Changing period or refreshing clears the interval because the bucket boundaries can move.
Search can match part of a recorded branch name, ignoring case. Historical titles are
unavailable. Current titles in the queue cover only open PRs.

Timing labels can reflect configuration. History shows recorded calls separately. Expand a
record to see each pass, including its role, provider, model, lens, scope, calls and retries.
Delivery counts the diff or chunks supplied to a pass. One truncated diff out of one is still
partial. Omitted counts require a known total. No field measures what the model inspected.
The same rules apply in the queue.

`GET /api/reviewer/history` accepts `project=owner/repo` (omitted or `all` for all projects).
An unresolved explicit project returns 503. Optional `repository`, `pr`, `sha` (full lowercase SHA),
`provider`, `model` and `outcome` filters narrow the selection. Outcomes are `approve`,
`request_changes`, `comment`, `unknown`, `skipped` and `failure`. Select `period=24h`, `7d`
(default) or `30d`. The interval includes `from` and excludes `until` (ISO UTC, at most now).
Buckets start at `from` and span one hour for 24h or one day otherwise.

Send `passes=1` to request pass evidence. `branch` searches the recorded head ref.
`observedProvider`, `observedModel` and `lens` (`initial` or `verification`) must all
match the same pass with a recorded call. `provider` and `model` still match timing labels.
Passes match by owner, repository, PR, full head SHA and positive iteration. History requires
the same stored repository spelling. The queue uses GitHub’s case-insensitive identity.
A missing or ambiguous match leaves the field unknown. Extra passes and retries never add verdicts.

`postedFrom` must equal a bucket start. Send the same `until` to hold the window fixed.
This narrows `rows` and `total` to posted verdicts in that half-open interval. It leaves
the aggregates for the whole filtered period. On a direct selection from the unfiltered
chart, send its snapshot as `overview` to reject changes since the chart loaded. A search
with additional filters has its own population and token.

Request `limit` (1–100, default 50) rows, newest first with ID breaking ties. For subsequent
pages send the same filters, the returned `until` and `snapshot`, and an `offset` equal to the
number of rows already read. The server compares the selected evidence on each read. On 409
(`history_changed`), discard prior pages and restart. For a selected bar, reload the overview
at its original `until`, keep the filters and fetch the same interval with fresh tokens.
Invalid inputs return 400. A busy reader or an unfinished base query at the status widget’s
15-second deadline returns 503. If only the optional pass lookup is still running, the reader
returns the base history with passes unavailable and holds the slot until the query settles.

`total` counts evidence rows before paging. `totals` and `buckets` describe the full selection.
A unique match on repository, PR, SHA and iteration combines timing and post evidence.
Ambiguous records stay separate, so row counts can exceed distinct runs. Verdicts and findings
use post time. Execution milliseconds, recorded model, token samples and `estimatedUsd` use
timing time. The estimate is the cost stored at execution. A review without one, such as a
review on a subscription plan, is priced on read from its stored token counts at API list
prices (`src/cockpit/reviewer-history/list-price.ts`). It is not a charge and runs low, because
cache writes and long-request rates are not recorded. An unlisted model, a missing token count or
a Claude total above that model's long-prompt threshold stays unknown, zero is measured, and `billedUsd` and request-to-post latency are unavailable. Iteration zero
marks skipped work. Only the latest retained failure per head has a usable timestamp.
Successful submission clears it, so historical failure totals remain unknown.

Check `status` and `unavailable` before charting. A failed query or more than 10,000 records
in a source marks that source unavailable. Missing attempts suppress totals. Missing findings
or failures produce partial data. A missing finding count can also mean no evidence was
recorded. Use sample counts to distinguish missing evidence from measured zero.

When requested, `enrichment.passes` reports `available`, `missing`, `error`, `invalid` or
`overflow`. A missing table, unreadable batch, invalid data or overflow leaves ordinary
history usable. A search requiring unavailable pass evidence returns unknown totals.
When the lookup succeeds but some records lack the selected labels, the response is partial
even if all the selected postings have labels. After the other filters, `enrichment.periodUnclassified`
counts these records across the full period used for `totals` and `buckets`.
`enrichment.unclassified` counts those in the current list selection before pagination.
The server omits each count when it is zero. `total` and period aggregates count confirmed
matches only. A pass that contradicts a selected label cannot qualify, even if it lacks another label.
The reader checks table availability before a bounded batch lookup. Both queries follow
the three ordinary history reads. Older servers omit `enrichment`, so the page keeps the
original search controls and rejects results for unsupported filters.

## Widgets

Each widget declares an `id` matching `WidgetModule.id` in its backend module under
`src/cockpit/widgets/`, registered in `src/cockpit/widget-registry.ts`. **Registering a
widget is sufficient** — its data endpoint (`/api/widget/<id>/data`) is served whenever the
widget is in the registry. There is no per-widget enable flag and no `cockpit.json` config
file; widgets auto-work on first run with no manual config edit.

The model separates two concerns the old `enabled` flag conflated:

- **Capability** — "does this widget's data endpoint work" — is owned by the registry. A
  registered widget always serves; an `id` not in the registry returns `HTTP 404
"Widget not found"`; a registered widget whose backend is unavailable returns its
  graceful-degraded payload (`{ state: "degraded", reason }`) rather than a 404.
- **Layout** — "which cards the home System-status grid renders" — is decided on the
  frontend (`src/cockpit/web/App.tsx`), from the registry plus the renderer maps; it is
  not operator-configurable today.

Any future cockpit configuration (e.g. polling intervals) lives under a `cockpit` tree in
the main Minsky config (`~/.config/minsky/config.yaml`), not a separate file.

### Query-layer-failure vs no-data convention

`WidgetData`'s `{ state: "ok" | "degraded" }` split is all-or-nothing per widget — it signals
that the WHOLE widget failed, not that one of several independent data sources inside an `ok`
payload silently failed. Widgets that fan out to multiple independent sources (several DB
queries, several HTTP probes) commonly degrade each source independently — a failing query
`catch`es to an empty default (`[]`/`null`/`0`) so one bad source doesn't take the rest of the
widget down. That per-source fail-open creates a structural blind spot: a source that failed
and a source that legitimately has no data both resolve to the same empty value, so "the query
layer is broken" and "there's genuinely nothing here yet" render identically. This is the failure
the convention guards against: every DB query throwing `NOT_TAGGED_CALL` while the UI shows
healthy-looking zeros, with nobody able to tell from the cockpit.

**Convention:** a widget with this shape adds ADDITIVE OPTIONAL fields to its own payload
(payload is `unknown` at the `WidgetData` level, so no framework change is needed) signaling
per-fetch-cycle failure counts alongside the real data. The reference implementation
(`src/cockpit/widgets/reviewer-bot-status.ts`) adds `queryFailureCount` / `queryTotalCount` to
its `db` sub-object: `queryFailureCount` counts how many of the widget's independent queries
failed to run for real (threw, rejected, or had no live connection) during the CURRENT fetch
cycle, and `queryTotalCount` is the denominator. The counter is computed as state local to the
fetch invocation (not module-level) — a widget that single-flights concurrent `fetch()` calls
(reviewer-bot-status does) would otherwise leak or double-count the failure signal
across polling cycles. A `degradedFields: string[]` naming the specific affected output fields
is an equally valid shape when per-field granularity is more useful than a count.

**Frontend rendering:** render a visible degraded indicator when the failure count is nonzero
— never let it fall through to the same rendering as "no data." `ReviewerBotStatus.tsx` renders
an `AnomalyBanner` when `db.queryFailureCount > 0`: the amber warning variant for a partial
failure, and the banner's `error` variant — which maps to the `destructive` semantic token per
`src/cockpit/CLAUDE.md`'s error-state convention — when every query in the cycle failed.

This is a reference-implementation convention adopted incrementally, not a framework
requirement — see the full type-level writeup in `src/cockpit/types.ts` above `WidgetData`.
Existing widgets are not required to adopt it in one pass; new widgets with a multi-source
fan-out shape should.

### Widget parameterization (slice/altitude)

Widgets are slice-parameterizable: the data endpoint forwards URL query params into the widget's
`fetch({ id, query })` call (`WidgetContext.query`), so the SAME widget can return
different subsets/aggregations of its state space per request. On the frontend, params are
passed via `fetchWidgetData(id, params)` and carried in the TanStack Query key, so two
instances at different params cache independently — an instance is `(widgetId, params)`
materialized at the render site. A registry-level `WidgetInstance` abstraction is
deliberately deferred until the lens engine needs declarative instance lists.

**Workstreams is the reference case.** `GET /api/widget/workstreams/data?altitude=<slice>`
selects one of three semantic slices (unknown/absent values fall back to `full`; the
applied slice is echoed in the payload as `altitude`):

| Altitude     | Slice                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `full`       | Default — the complete card view (parents + all children)                                                           |
| `rollup`     | Outcome rollup: card headers + counts only, no child rows                                                           |
| `actionable` | Actionable-now: children narrowed to IN-PROGRESS / IN-REVIEW / READY / BLOCKED; workstreams without one are dropped |

The `/workstreams` page reads `?altitude=` from the URL and renders a
Full / Rollup / Actionable toggle. Slice names are **semantic, not persona-named** —
lenses (user-definable modes that compose and parameterize widgets) belong to the lens engine
and must not be hardcoded into widget vocabularies.

### Widget catalog by route

| Widget ID                                                                                                                                   | Page                            | Surface                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attention`, `agents` (data), `mcp-server-status`, `reviewer-bot-status`, `ops-daemon-status`, `cockpit-daemon-status`, `embeddings-health` | `/`                             | Home triage radiator — a FIXED curated composition, not a registry-driven grid: the needs-you band reads `/api/asks`, the fleet strip reads the `agents` widget, and the substrate band reads the five health widgets (anomalous ones expand to full cards). New registry widgets do not auto-append to home.                                                         |
| `mcp-server-status`, `reviewer-bot-status`, `ops-daemon-status`, `cockpit-daemon-status`, `embeddings-health`                               | `/services`                     | All five cards stay visible here. Home expands only anomalous cards. Same `["widget", "<id>"]` query keys as home, one cache. Each card sits in a section whose id is the widget id, so `/services#<widget-id>` lands on it. Instance-wide: states so via `InstanceScopeCue` while a project filter is active.                                                        |
| `reviewer-bot-status`                                                                                                                       | `/reviewer`                     | Reuses service-wide status and anomaly banners. The project-scoped queue refreshes with the existing Changesets query, which also supplies a dated workspace fallback in the all-projects view. Links use the server’s repository-aware `/changeset/:id` identifier.                                                                                                  |
| `basic-health`, `credentials`                                                                                                               | `/settings`                     | Receipts (uptime/version/widgets-loaded via `BasicHealthBody`) + credentials manager — kept off home (anomaly-over-inventory)                                                                                                                                                                                                                                         |
| `task-graph`, `task-list`, `workstreams`                                                                                                    | Dedicated pages                 | Page route only; `workstreams` self-fetches with an `altitude` param                                                                                                                                                                                                                                                                                                  |
| `memories-health`                                                                                                                           | `/memories`                     | Page-level health indicator (sourced from `EmbeddingsHealthTracker.getInstance().getSummary()` — same data as the home-page `embeddings-health` card)                                                                                                                                                                                                                 |
| `memories-curation`                                                                                                                         | `/memories`                     | Curation worklists + growth panel. Five counts that are queue heads rather than statistics — untagged, never-read, cold, duplicates, superseded — each navigating the table to that population, plus 8 weeks of creations split handoff/retrospective/other. Aggregates only; takes a raw SQL handle rather than `MemoryService`, per the `memories-facets` precedent |
| `memories-stats`                                                                                                                            | registry only                   | The legacy stats panel: totals by type, recent count, top accessed, superseded count. **No longer rendered on `/memories`** — replaced by `memories-curation` because none of its five numbers was actionable. Still registered and still fetchable for any other render context                                                                                      |
| `memories-list`                                                                                                                             | `/memories`                     | Browseable record table. Server-driven sort/pagination/filters; filters are `MemoryListFilter` fields reached via `mem_f_*` URL params, including the curation filters `untagged`/`neverAccessed`/`cold`+`coldDays`/`onlySuperseded`. Switches to SEARCH MODE when `q` is non-empty, in which case it queries `memories-search` and applies NO `mem_f_*` filter       |
| `memories-facets`                                                                                                                           | `/memories`                     | Tag facet rail: one `unnest(tags) + GROUP BY`, counts narrowing with the active filters, provenance namespaces collapsed by default                                                                                                                                                                                                                                   |
| `memories-families`                                                                                                                         | `/memories?mem_view=families`   | `family:*` rollup. A page VIEW that replaces the table — a family rollup is not a filtered slice of it                                                                                                                                                                                                                                                                |
| `memories-duplicates`                                                                                                                       | `/memories?mem_view=duplicates` | Content-hash duplicate groups, same view-swap shape as families. **Read-only by construction** — imports no part of the write path; the dedup key decision and the cleanup are not handled here; this links out to them                                                                                                                                               |
| `memories-search`                                                                                                                           | `/memories`                     | Search consuming `memory_search`; surfaces `degraded` flag when embeddings provider is down. It is folded into the list's own toolbar rather than rendered as a standalone card                                                                                                                                                                                       |
| `memories-detail`                                                                                                                           | `/memories` (modal)             | Detail view: full content, associations, metadata, superseded-by chain, similar records                                                                                                                                                                                                                                                                               |
| `slow-topology`                                                                                                                             | `/plant`, `/interceptors/:name` | Derived guard-hook registry + interlock history (install date, commit link, retrospective correlation); reads only the sweeper's in-process cache, never derives per-request. Its second consumer is the interceptor detail view (formerly the interlock-history page); the plant board's valve-inventory badge is unchanged                                          |

### MCP Server Status widget

Widget ID: `mcp-server-status`. Backend: `src/cockpit/widgets/mcp-server-status.ts`. Frontend: `src/cockpit/web/widgets/McpServerStatus.tsx`.

The probe target comes from `services/minsky-mcp/deploy.config.ts` (`healthUrl`; the local daemon on `127.0.0.1:48765` since 2026-12-15), resolved through `src/cockpit/widgets/declared-target.ts`; if the config cannot be read it falls back to that loopback URL. The deploy and restart-count readers use the same config root. Switching the config's `PLATFORM` to `railway` switches the probe URL and remedy text with no cockpit code change (restart the cockpit process to pick it up).

Rows: health check, then the shared runtime rows (see "Service runtime rows" below), uptime (24h), last downtime, recent errors, and the shared restart rows (see "Service restart rows" below). Version and last deploy render only when they say something the runtime rows do not: version when the deploy record names a different commit from the one the process reports (or the process reports none), last deploy when the deploy record is not simply the running process's own start. There are no CPU or memory rows and no resource-limit anomaly. Anomalies: M1 health failing >60 s, M2 latest deploy not SUCCESS, M3 restart loop, M5 restart overdue, M6 schema not current, M7 process up but public URL unreachable. M1's recovery text is the declared platform's remedy (local: the config's `local.startCommand`; Railway: "Check Railway logs.").

**Probe history** (`mcp-probe-history.json` in the cockpit state directory) records the URL its samples came from. A different probe URL, or a file written before the URL was recorded, starts an empty history, so a previous target's failures never count against the current target's uptime.

### Service runtime rows

The MCP, reviewer, ops daemon and cockpit daemon cards render one row set for every platform, built by `src/cockpit/widgets/service-runtime.ts` and drawn by `src/cockpit/web/components/ServiceRuntimeRows.tsx`. The payload carries it as `runtime`.

| Row            | Source                            | Notes                                                                                                                                             |
| -------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health check   | Probe of the process endpoint     | For a local target, the loopback port the config declares; otherwise the declared `healthUrl`                                                     |
| Public URL     | Probe of the declared `healthUrl` | Only when it differs from the process endpoint (the reviewer behind its Funnel host). Says "process up, public URL unreachable" apart from "down" |
| Running commit | `commit` in the `/health` body    | What the process is running, not what the checkout holds                                                                                          |
| Started        | `startedAt` in the `/health` body |                                                                                                                                                   |
| Checkout       | Git, in the service's checkout    | "behind" when the checkout holds commits the process is not running AND they change a file that restarts that daemon (below); with how long       |
| Schema         | `schema` in the `/health` body    | Only when the service reports it: current, behind (with the pending migrations and the apply command), or unknown                                 |

Which changed files count is per daemon, and follows what restarts it (`src/cockpit/widgets/restart-rules.ts`):

| Card                             | Counts                                                                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server, Reviewer, Ops daemon | The files the daemon loads ([Which files restart a local service](../deployment-platforms.md#which-files-restart-a-local-service))                                                  |
| Cockpit daemon                   | What the tray restarts it for: `.ts`, `.mts`, `.cts` and `.json` files under `src/` or a `packages/*/src/`, without tests, fixtures or `web/`, whether or not the daemon loads them |

A service whose declared platform is not `local` takes on new code by being deployed, so its card counts its deploy surface.

Anomalies from these rows, under each card's own code:

- **Restart overdue** (M5 / A7 / O3 / C3): the checkout has been behind, with nothing left for the service to wait for, for longer than the config's `local.selfRestart.expectWithinSeconds` plus one poll interval. Never raised for a target that declares no restart bound. The clocks are held in the cockpit process, so a cockpit restart starts them again.

What a service waits for is what it reports as `restartWait` on its health body, with its own limits; the card holds no copy of them. While it is waiting, the Checkout row says so.

| Service       | Reports                                                                       | Not overdue while                                                            | The bound then starts                              |
| ------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------- |
| MCP server    | that it looks for new code only on a tool call, and when one last had it look | no call one check interval (60s) or more after this instance was seen behind | at that call                                       |
| Reviewer, Ops | how long running work has held the restart, and the longest it can            | work is running and the held time is under that limit (wait cap plus drain)  | at the last poll that found the restart being held |

A service that reports nothing is held to the bound from when it was first seen behind. Not covered: an MCP server whose every tool call hangs never reaches the point where it looks for new code, so the card goes on saying it is waiting.

- **Schema not current** (M6 / A8 / O4 / C4): the service reports its schema behind, or reports it unknown for at least one poll interval.
- **Public URL unreachable** (M7, and A1's second wording): the process answers and the public URL does not. The banner says a restart will not help.

The reviewer card adds A9, webhooks possibly not arriving. It is a heuristic: the most recently started review of the last 24 hours began more than ten minutes after the newest webhook on record, or a review is on record and no webhook is. A webhook starts its review at once, so such a review was probably started by the sweeper while deliveries were not landing; a review held in the queue for that long after its own webhook reads the same. The card says "may not be arriving" and sends the operator to the GitHub App's recent deliveries to confirm. The start time is the `review_timing` row's write time less its wall-clock duration, so a long review is not counted against the webhook that started it. A9 is raised only while the service is reachable and the queries behind it succeeded.

### Service restart rows

The same four cards also carry one restart row set, built by `src/cockpit/widgets/service-restarts.ts` and drawn by `src/cockpit/web/components/ServiceRestartRows.tsx`. The payload carries it as `restarts`. The count comes from the deployment adapter's optional `getRestartCount`, so the card does not know what supervises the service: Railway reports deployment records, and a local target reads the tray app's log (`~/.local/state/minsky/logs/tray.log`, described in `cockpit-tray/README.md` under "Tray log") for the daemon named by the config's `local.trayDaemon`.

| Row            | Shows                                                                           | Notes                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Restarts (24h) | The count, zero included; or "unknown" with the reason on hover                 | "unknown" when the source exists and could not answer. No row at all when the platform's adapter has no restart source                              |
| Last exit      | The class and time of the most recent recorded exit, when that exit was a crash | Shown for any exit of class `crash`, whatever caused it (the cause is on hover). Absent after any other class of exit, or when no exit is on record |

For a local target, a restart is an exit the tray recorded and then followed with a recorded spawn of the same daemon (a crash, a tray-menu Restart, a restart onto new code, a watchdog restart), or a daemon the tray did not spawn coming back as a new process. An exit with no spawn after it is not a restart: the tray quitting, a tray-menu Stop, a spawn that found the service already running, and a daemon the tray failed to bring back. A crash is counted as a crash whether or not a spawn followed.

**Restart loop** (M3 / A10 / O2 / C2): more than 3 in the last hour. Where the source tells a crash from an intended restart (the tray log does), only crashes with no tray-menu action behind them count, so restarting a daemon from the tray menu, or a daemon exiting cleanly onto new code, never raises it. Where the source cannot tell them apart (Railway), every restart counts. An unknown count never raises it. The reviewer card's badge reads "Restart loop" while A10 is active.

What the count cannot show:

- The row reads "unknown", never 0, until the installed tray app is a build that writes the log. The tray binary is not rebuilt automatically; see `cockpit-tray/README.md`.
- Nothing is recorded while the tray is not running, and the log keeps a bounded amount of history (two files of 5 MiB), so on a long-running, chatty tray the 24-hour count can cover less than 24 hours.
- The tray cannot tell who ended a daemon from outside it (`kill`, `minsky cockpit restart`). For a daemon the tray spawned, the exit is recorded with `cause: "unprompted"`, the same as a daemon restarting itself onto new code, and its class follows its exit code: the daemons exit 0 on SIGTERM, which is `clean-stop`, so it counts as a restart and not as a crash and does not raise the restart-loop anomaly. An exit with a non-zero code or none is recorded as `crash` and does count; SIGKILL is one such case (no exit code, or 137 when a wrapper reports it). A daemon the tray adopted has no exit record at all: its return as a new process is recorded as `daemon.external-restart`, a restart of unknown cause that is never a crash.
- A daemon the tray fails to respawn shows as unreachable through the health probe, not through this count.

### Ops daemon and cockpit daemon status widgets

Widget IDs: `ops-daemon-status` and `cockpit-daemon-status`. Backend: `src/cockpit/widgets/daemon-status.ts` holds the shared widget, registered once per daemon from `ops-daemon-status.ts` and `cockpit-daemon-status.ts`. Frontend: `src/cockpit/web/widgets/DaemonStatus.tsx`.

Each card reads its probe target from the daemon's deploy config (`services/minsky-ops/deploy.config.ts`, `services/cockpit/deploy.config.ts`) and renders a health check row, the shared runtime rows and the shared restart rows. With these two, every daemon the tray supervises has a card.

The cockpit daemon's card is served by the daemon it describes. While that daemon is stopped there is no page to show the card on, so the card never reads "down"; it shows which commit the daemon runs, when it started, whether it is behind its checkout, and how often the tray has restarted it.

The ops card adds one row per background loop, read from the `loops` array of the ops daemon's `/health` body:

| Shown              | Source                   | Notes                                                                                                                                                                                                                                          |
| ------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| enabled / disabled | `enabled`                | A disabled loop keeps every detail below: what it would do if enabled, and what it last did                                                                                                                                                    |
| dry-run / execute  | `mode`                   | What a tick does when it runs: `execute` when the loop's `<PREFIX>_EXECUTE` variable is `true` or `1` in the daemon's environment, or when the loop has no dry-run mode (the toil miner). No badge from a daemon build that does not report it |
| every N            | `intervalMs`             | The loop's own cadence                                                                                                                                                                                                                         |
| ran / running now  | `lastRunAt`, `isRunning` | The last tick that finished without throwing; the exact start, success and error times are on hover                                                                                                                                            |
| N errors           | `errorCount`             | Ticks that threw since the daemon process started; a daemon restart sets it back to 0                                                                                                                                                          |

Anomalies, with the ops card's codes (the cockpit card uses `C` for the ones that apply to it):

- **O1, daemon down**: the health probe has gone unanswered for more than 60 seconds. One missed probe reads "Unreachable" with no banner, because these daemons restart themselves onto new code several times a day. The banner carries the config's restart instruction. The "down since" clock is held in the cockpit process, so a cockpit restart starts it again.
- **O2** restart loop, **O3** restart overdue, **O4** schema not current: the shared rules above.
- **O5, a loop's last run failed**: an enabled loop has thrown and has not finished cleanly since (`lastErrorAt` later than `lastRunAt`, or no clean run on record). It clears on the loop's next clean run. A disabled loop's old failure stays on its row and raises nothing, since no run would ever clear it.
- **O6, a loop is overdue**: an enabled loop that is not running, whose due time passed more than an allowance ago. The due time is `dueAt` in the loop's health entry, which the daemon works out with its scheduler's own rule: one `intervalMs` after the attempt the scheduler counts, and the daemon's start for a loop never attempted. A start left behind by a daemon that was killed mid-run is not counted, so a loop that stops being scheduled after a restart shows as overdue within minutes instead of after a whole interval. A daemon build that reports no `dueAt` gets the same rule applied to its timestamps, which cannot see an interrupted start. The allowance is two of the daemon's due-check periods and one card poll (150 seconds today). Each loop is judged by its own interval, so 40 minutes of silence is overdue for a 15-minute loop and nothing for a daily one. A disabled loop is never overdue.

While the daemon does not answer, its loops read "unknown" and neither loop anomaly is raised: the card cannot see them, and O1 already says why.

On the home page both cards follow the calm-line rule: named in the line while no anomaly flag is set, expanded to the full card when one is.

### Reviewer Bot Status widget

Widget ID: `reviewer-bot-status`. Backend: `src/cockpit/widgets/reviewer-bot-status.ts`. Frontend: `src/cockpit/web/widgets/ReviewerBotStatus.tsx`.

**What it surfaces (14 fields):**

| Field                 | Source                                  | Description                                                                                               |
| --------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Health check          | `/health` HTTP probe                    | HTTP status code (200 OK or error); shows how long ago the probe ran so a stale result is visible         |
| In-flight reviews     | `/health` JSON body                     | Real-time count of reviews the service currently has in progress                                          |
| Provider              | `/health` JSON body                     | LLM provider (e.g. `anthropic`)                                                                           |
| Model                 | `/health` JSON body                     | LLM model name (e.g. `claude-sonnet-4-6`)                                                                 |
| Tier 2 enabled        | `/health` JSON body                     | Whether the tier-2 review path is active                                                                  |
| Reviews (24h)         | `reviewer_webhook_events`               | Count of `review_submitted` outcome events in the last 24 h (throughput)                                  |
| Failures (24h)        | `reviewer_webhook_events`               | Count of `failed_at_*` outcome events in the last 24 h; hover to see last error                           |
| Recent tasks          | `reviewer_convergence_metrics.head_ref` | mt# task IDs from the last `N` reviewed PRs (derived from branch name; empty/null head_refs are excluded) |
| Avg latency (24h)     | `review_timing.total_wall_clock_ms`     | Mean wall-clock time per review over the last 24 h                                                        |
| P95 latency (24h)     | `review_timing.total_wall_clock_ms`     | 95th-percentile wall-clock time over the last 24 h                                                        |
| Stale in-flight       | `reviewer_inflight_reviews.acquired_at` | Reviews acquired more than 10 min ago (indicates a stuck worker)                                          |
| Failure rate (24h)    | Computed                                | `failureCount / (reviewCount + failureCount)` over the last 24 h                                          |
| Rate-limit hits (24h) | `review_timing.retry_outcomes`          | Count of `rate_limited` entries across all retry outcome arrays in the last 24 h                          |
| Last webhook          | `reviewer_webhook_events.received_at`   | Relative time of the most recently received webhook event                                                 |

**Anomaly semantics (A1–A4):**

| Code                     | Trigger                                                                                                       | Severity |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- | -------- |
| A1 — Service unreachable | The process probe or the public-URL probe returned non-200 or timed out (5 s timeout); the banner names which | Error    |
| A2 — Stale in-flight     | >= 1 review acquired more than 10 min ago                                                                     | Warning  |
| A3 — Failure-rate spike  | > 50% failure rate AND sample >= 5 events in the last 24 h                                                    | Error    |
| A4 — Latency regression  | P95 latency > 120 s in the last 24 h                                                                          | Warning  |

**DB access:** reads four reviewer tables directly via the shared Postgres connection (`getSharedPersistenceService`). The widget degrades gracefully — DB fields become `null` when the DB is unreachable (A1–A4 continue to be computable from the `/health` probe alone). Individual SQL query failures degrade only the affected field(s); the `db` object is still non-null when only some queries fail (e.g. `PERCENTILE_CONT` unsupported on a PG variant causes `avgLatencyMs`/`p95LatencyMs` to be null while all other fields remain populated).

**Query-layer-failure signal:** `db.queryFailureCount` / `db.queryTotalCount` (15 queries per fetch cycle) distinguish "a query failed" from "a query legitimately returned zero rows" — which would otherwise render as indistinguishable zeros. The frontend renders an `AnomalyBanner` whenever `queryFailureCount > 0` (amber for partial, `destructive` for every query in the cycle failing). See "Query-layer-failure vs no-data convention" above for the general pattern this widget is the reference implementation of.

**Health endpoint precedence:** (1) `MINSKY_REVIEWER_HEALTH_URL` when set; (2) the `healthUrl` declared in `services/reviewer/deploy.config.ts` (the local Funnel host since 2026-12-15); (3) a built-in fallback, the former Railway domain, used only when the config cannot be read.

**A1 recovery text** applies when the process itself does not answer. When the process answers and only the public URL fails, the card shows no restart remedy: it says the process is up, that restarting will not help, and to check the tunnel or route that publishes it. Otherwise the text follows the endpoint that was actually probed. With the declared endpoint it names the declared platform's remedy (local target: the config's `local.startCommand`; Railway target: "Check Railway logs."). With an `MINSKY_REVIEWER_HEALTH_URL` override, or when the config cannot be read or declares no `healthUrl` (the probe then uses the fallback URL), it is the generic "Check the service's logs.", since the declared platform is not necessarily the one being probed. The remedy is carried in the payload as `remedy` (null while healthy); the card decides from `runtime.reachability` whether to show it.

**Polling interval:** 30 s (backend) / 30 s (frontend TanStack Query `refetchInterval`) for the card and the home page's substrate band. The Plant Board reads the same endpoint through its own independent 15 s query (`useSystemHealth`, key `["plant-board","system-health"]`), which does not share the card's TanStack cache; only `health.ok` is used there.

**Where the status surfaces:** the home page's substrate band expands the reviewer card when the health probe fails, any anomaly flag is set (including the trend flags), or `db.queryFailureCount > 0`. The Plant Board's reviewer dot shows healthy/unhealthy from `health.ok`, and an unhealthy reviewer turns the header degraded. The dot stays unknown only when the widget response cannot be read (request failed, degraded widget state, or a malformed body); that is distinct from an unreachable reviewer, which is unhealthy.

## Ask advancement sweep

The cockpit daemon runs the **ask advancement sweep**: one pass at boot, then
every 60s (`startAskAdvancementSweeper` in `src/cockpit/sweepers.ts`, domain
logic in `packages/domain/src/ask/advancement.ts`). The sweep advances
`detected` asks that nothing else routed — emission-callsite rows, rows from
crashed processes — and expires stale ones (`detected` older than 7 days;
ephemeral authorization/review requests whose moment has passed).
**`direction.decide` asks are exempt from staleness expiry everywhere** —
they are durable principal decisions, so a stale one is routed to the
operator surface (where it can be declined) rather than silently expired;
the triage script likewise never bulk-expires them. Per-kind
coverage: operator-bound asks (inbox / elicitation-fallback) land `suspended`
and appear on `/asks`; policy-covered asks close with the citation;
subagent/mesh/retriever asks persist as `routed` awaiting a delivery loop.
`createAsk` itself persists its route outcome at create
(the sweep is the recovery backstop, not the primary path). Observability:
asks count-by-state on `debug_systemInfo` (`asks` field) — a growing
`detected` count means the advancement path is not running.

**The counts also carry an age dimension.** Alongside `byState`, the
`asks` field reports `stallThresholdMs` (5 days, per `decision-defaults.mdc
§Thresholds`) and `ageByState`: for each NON-TERMINAL state, the dwell time of
the oldest ask in it (`oldestAgeMs`, measured from state ENTRY, `null` when the
state is empty — not `0`, which means an ask that just arrived) and how many are
past the threshold (`stalledCount`). The count alone cannot answer the question
that matters for `routed`, which ADR-008 defines as transient: `routed: 5` reads
identically five minutes and five weeks after those asks routed. Deliberately a signal and NOT a sweep — an ask in
`routed` is one no transport ever delivered, so nobody has seen it, and retiring
it on age would discard an unread question rather than tidy a stale one.

One-time backlog
triage: `bun scripts/asks-backlog-triage.ts` (dry-run by default,
`--execute` to expire the stale set; `direction.decide` asks are never
bulk-expired).

## Transcript watcher

The cockpit daemon runs the **transcript watcher** — the primary transcript-capture
mechanism of ADR-017. It attaches a recursive `fs.watch` over
`~/.claude/projects/**/*.jsonl` (`startTranscriptWatcher` in
`src/cockpit/transcript-watcher.ts`) and, on append, ingests the changed
session's new turns through the existing idempotent
`AgentTranscriptIngestService` (via a `SingleFileTranscriptSource` so a single
file ingest is O(1), not a full project scan). An in-flight session therefore
becomes FTS-searchable shortly after its turns hit disk — no session exit, no
manual `transcripts ingest`, no MCP reboot. Existing transcripts are seeded at
start with their tailer offset at EOF (history is owned by the boot sweep); only post-attach appends are tailed. The shared incremental-read
primitive is `JsonlTailer` (`packages/domain/src/transcripts/jsonl-tailer.ts`),
reused by the Rung-1 live renderer. The service knows by a line's place in the
file whether it is new, so a missed/dropped FS event is recovered
by the periodic sweep backstop; the watcher fails open (an
unsupported recursive watch logs and no-ops).

**What a new line writes.** Postgres stores a whole transcript again whenever one line
is added to `agent_transcripts.transcript`. The watcher therefore keeps the end of each
chat in memory (`turn-tail.ts`) and writes only the line itself (`transcript_lines`),
the last turns, their tool calls and spawns, and the time of the last activity. The
transcript gets the new lines in one go after a minute without another one, or after
five minutes (`src/cockpit/transcript-append-schedule.ts`). Until then
`agent_transcripts.ingested_at` is earlier than `last_ingested_jsonl_timestamp`. The
sweep first appends whatever a stopped process left.

**Reading the stored transcript.** Code that needs the newest lines calls
`appendWaitingLines` first, as the conversation page and
`AgentTranscriptService.getTranscript` do. Code that writes turns has to hold the chat
(`lockChat`) and append before it reads, or it deletes the newest turns:
`writeStoredTurns` does both.

The first new line of a chat after a start, and any line after which the stored turns
are not the expected ones, takes the way through the whole chat.

**Reading a chat's file.** With the end of a chat, the watcher keeps the place up to
which it has read the file, and reads on from there. The bytes in front of the place
have to be the same as before; a file that was cut, rewritten or replaced is read whole.
The sweep shares what the watcher keeps (`chat-tails.ts`). It compares the last 64 KB of
each file with the last captured lines, and reads a file only when they differ.

**When something fails.** Lines are stored before the spawns and tool calls that belong
to them, and those of a whole chat before its turns. Until all of it is stored,
`agent_transcripts.ingest_last_error` says so, and the next ingest or sweep writes the
rest even when no line is new.

**Memory.** The watcher goes through two whole chats at a time, whatever the number of
busy ones. New lines of a chat whose end it keeps never wait for them; four chats at a
time store such lines. An ingest of new lines that turns out to need the whole chat
writes nothing and queues again. Other files wait in order, as a path only. A file that changes
during its ingest goes back to the end of the queue, and one whose ingest lost the
database is tried again after a minute. An ingest that is given up after five minutes
keeps its place until it has ended, for 15 minutes at most. The sources read a file in pieces
(`packages/domain/src/transcripts/jsonl-lines.ts`), so an ingest that waits for
the database holds no copy of it. `scripts/verify-cockpit-memory.ts` measures the
server's memory with made-up transcripts and a throwaway database.

**Observability — `GET /api/health` `transcriptWatcher`.** Because the watcher
runs in the cockpit process (unlike `debug_systemInfo`, which is the MCP-server
process), its health is exposed on the cockpit's own `/api/health` endpoint
under a `transcriptWatcher` object:

```jsonc
"transcriptWatcher": {
  "running": true,
  "filesWatched": 12,
  "ingestsTriggered": 34,
  "ingestsSucceeded": 33,
  "ingestErrors": 1,
  "turnsIngested": 410,
  "lastIngestAt": "2026-06-18T20:00:00.000Z",
  "lastErrorAt": "2026-06-18T19:58:00.000Z",
  "ingestsInFlight": 1,
  "oldestIngestInFlightAgeMs": 240,
  "ingestsAbandoned": 0,
  "ingestPausedUntil": null,
  "activeSessions": [
    {
      "agentSessionId": "abc-123",
      "isSubagent": false,
      "lastEventAt": "2026-06-18T20:00:00.000Z",
      "lastIngestAt": "2026-06-18T20:00:00.000Z",
      "lastTurnsIngested": 3
    }
  ]
}
```

**Security posture.** `/api/health` is unauthenticated, so the payload is
deliberately redacted: it carries **no absolute filesystem paths** (the
`agentSessionId` — the JSONL filename stem — is the only session identifier;
the absolute `jsonlPath` is never exposed) and **no raw error-message strings**
(only an `ingestErrors` count and `lastErrorAt` timestamp; the underlying error
text is emitted to the daemon log surface, not the API). Adding a field here
that could leak a path or internal detail re-opens that disclosure — keep the
redaction when extending it.

**Bounded-ingest fields.** The four `ingest*` fields above the session
list exist because `ingestsTriggered` counts ingest STARTS — it is incremented
before the ingest's first await — so a started-and-never-finished ingest reads
identically to a quiet watcher on every other field. A pooler wedge can leave this object reading `ingestsTriggered: 1` with an EMPTY
live-session list, which is exactly what an idle watcher looks like.

- **`oldestIngestInFlightAgeMs` is the field to read**, not `ingestsInFlight`. A
  non-zero COUNT is ordinary; a large AGE is not. It is derived at read time, so
  it cannot go stale between polls, and is `null` when nothing is in flight.
- **`ingestsAbandoned`** counts ingests dropped at the 90s wall-clock bound.
  Abandoning costs FRESHNESS only — completeness is the sweep backstop's
  guarantee, per ADR-017's division of the two.
- **`ingestPausedUntil`** is non-null while the ingest path is backing off after
  consecutive abandons. It is exposed rather than kept internal precisely
  because a deliberately-paused watcher is the same inert-but-running shape this
  object exists to make legible.

The empty live-session list is not a separate symptom: the per-path in-flight guard stamps
`lastEventAt` before returning, so a path whose ingest hangs keeps refreshing its stamp and stays
in `activeSessions` rather than dropping out and making the conversation look idle because it is
stuck.

**Watchdog fields.** The tray-app supervisor's self-health watchdog
(ADR-014 lifecycle extension) reads two additional top-level fields from
`/api/health` to detect daemon restarts and sustained DB degradation:

| Field                 | Type                   | Semantics                                                                                                                                                                                                                       |
| --------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `processStartedAtMs`  | `number` (epoch-ms)    | Timestamp when this daemon process started. The tray supervisor compares it across polls; a value change means the daemon restarted (used to detect adopted-daemon restarts not caused by a supervised child exit).             |
| `consecutiveDegraded` | `number` (integer ≥ 0) | Number of consecutive health polls where the DB status was not `"ok"`. The tray uses this as a cross-check; it also maintains its own DB-degraded counter for alert gating. Reset to `0` on the first poll where `db === "ok"`. |

**Redaction note:** both fields are non-sensitive — `processStartedAtMs` is an
epoch-ms integer with no path or identity information; `consecutiveDegraded` is
a small counter. Neither violates the endpoint's unauthenticated-access posture.

### Two identities on one payload — `commit` and `webBundle`

`/api/health` reports **two** provenance fields, and conflating them produces a
false negative in the expensive direction.

| Field       | Names                     | Caching                           |
| ----------- | ------------------------- | --------------------------------- |
| `commit`    | the **daemon process**    | memoized at first call, by design |
| `webBundle` | the **served web bundle** | read fresh per request, by design |

They diverge because the tray's web watcher rebuilds `src/cockpit/web/dist/`
**without restarting the daemon**. The running process keeps serving the new
assets while `commit` still names whatever commit the process booted from — so
after a web-only change lands, the bundle is new and `commit` is old, which is why the payload carries both.

**That is a false negative, not a cosmetic staleness.** After a web-only merge the endpoint keeps
reporting the previous merge's `commit` while the new bundle is demonstrably being served, so a
post-merge check that reads `commit` correctly-by-its-lights concludes the deploy has not happened.
The expensive direction is the one that sends someone hunting a deploy failure that did not occur,
or re-triggering one.

**To verify a cockpit-web deploy, read `webBundle.commit`** — not `commit`, and
not a grep of `dist/assets/*.js` for a string from the diff (the ad-hoc
workaround this field supersedes).

```
$ curl -s 127.0.0.1:3737/api/health | jq -c '{commit, webBundle}'
{"commit":"30d715f24","webBundle":{"commit":"60b644e14","builtAt":"2026-09-09T19:37:37.122Z"}}
```

Both differing is the NORMAL state on a developer machine mid-session; it means
the watcher has rebuilt since the daemon started. They agree after a daemon
restart.

**Where the value comes from.** The `minsky-cockpit-build-info` vite plugin
(`vite.config.ts`) emits `dist/build-info.json` through Rollup's `generateBundle`

- `this.emitFile`, from the same `resolveBuildCommit()` constant that feeds the
  `__BUILD_COMMIT__` define `RailFooter` renders — so the footer and the payload
  cannot disagree. `readWebBundleIdentity` in `routes/health.ts` reads it per
  request and degrades to `{ commit: "unknown", builtAt: null }` on any error,
  because the tray polls this route to decide whether the daemon is alive at all.

### DB recovery-mechanism counters — `dbRecycle` and `dbRetry`

`/api/health` carries the outcome counters of the two DB **recovery** mechanisms.
They exist because a recovery mechanism that records its failures only as a `log.warn` can fail
silently indefinitely: a pool recycle that abandons its connections on every attempt is invisible
unless someone happens to `grep` the daemon log. A recovery mechanism whose failure mode is silence
needs a number, not a log line.

`dbRecycle` — the pool RECYCLE, which replaces a wedged pool:

| Field                   | Semantics                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `recycleCount`          | Recycles performed. **The denominator** — see the trap below.                                                                 |
| `closesDrained`         | The old pool emptied inside the drain budget.                                                                                 |
| `closesForceTerminated` | postgres-js's destroy timer fired and released the connections. **Working as designed, not a fault.**                         |
| `closesAbandoned`       | **The alarm.** The close never returned and the outer deadline gave up, so sockets are stranded.                              |
| `closesFailed`          | `close()` rejected before the deadline — a real fault, but a different one, split out so the alarm counter stays trustworthy. |

`dbRetry` — the per-query RETRY (`withPgPoolRetry`), which absorbs
transient connection failures:

| Field                    | Semantics                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `saturationRetries`      | Retries against a pool-exhaustion rejection. **Near-zero BY DESIGN** — see the trap below.                                         |
| `staleConnectionRetries` | Retries against a stale/closed connection. The class production actually hits.                                                     |
| `retriesExhausted`       | **The alarm.** The retry budget ran out and the error reached the caller, i.e. retry tried and could not. A fault in either class. |
| `lastRetryAt`            | ISO timestamp of the most recent retry of either class, or `null`.                                                                 |

**TRAP, and it is the whole reason these are split the way they are: a ZERO here
is not a health claim.** Every one of these counters reads zero both when the
mechanism is working perfectly and when nothing has exercised it — and for
`saturationRetries`, zero is the _expected steady state forever_, because
pool exhaustion on the transaction pooler production
uses needs far more concurrent clients than Minsky's process count can produce.
So:

- Read `closesAbandoned` **against `recycleCount`**. Zero-with-zero means
  untested; zero-with-nonzero means every recycle released.
- Read `retriesExhausted` **against the two attempt counters**, and never infer
  a fault from a low retry rate. A "rate dropped to zero" rule over a
  normally-zero signal cannot fail — it emits the same answer whether the
  mechanism is healthy or dead.

The post-deploy health monitor's check (d) applies exactly these rules
(`packages/domain/src/deployment/monitor-recovery-alarm.ts`) and reports an
unexercised mechanism as `not-applicable` rather than `ok` — deliberately, so
that restarting the daemon (which zeroes every counter) cannot present as
evidence of recovery and auto-close the P0 its own failures opened.

**minsky-mcp's `/health` carries `dbRetry` too**, with the same semantics —
`withPgPoolRetry` runs in every process, not just the cockpit. It does NOT carry
`dbRecycle`, which is cockpit-only module state.

## Transcript sweep backstop

The cockpit daemon also runs the **transcript sweep backstop** — the recovery
layer behind the watcher, per ADR-017's watcher-primary +
sweep-backstop design. On a configurable cadence (`startTranscriptSweepBackstop`
in `src/cockpit/transcript-sweep-backstop.ts`) it runs a
full-discovery `ingestAll()` (idempotent /
HWM-gated) followed by the vector-only semantic-embedding backfill
(`index-embeddings`), run off the critical path and fail-open — a missing or
failing embedding provider does not crash the sweep. It recovers what the watcher
can miss: dropped/coalesced FS events, sessions that completed while the daemon
was down, sessions predating the watcher's attach, and stale/missing embeddings.

**Cadence.** Default 30 minutes (heavier than the prod-state sweeper because a
full `ingestAll` re-discovers every session). Externally configurable via the
`MINSKY_TRANSCRIPT_SWEEP_INTERVAL_MS` env var (positive-integer milliseconds;
invalid values fall back to the default with a warning).

**Observability — `GET /api/health` `transcriptSweep`.** Like the watcher, the
sweep runs in the cockpit process, so its health is on the cockpit's own
`/api/health` — NOT `debug_systemInfo`, which runs in the MCP-server process and
would read zero for cockpit-process state:

```jsonc
"transcriptSweep": {
  "sweepsRun": 3,
  "sessionsIngested": 41,
  "sessionsErrored": 0,
  "sessionsQuarantined": 0,
  "embedRuns": 3,
  "lastSweepAt": "2026-06-19T22:00:00.000Z",
  // see "Abandoned passes" below.
  "sweepsAborted": 0,
  "lastAbortAt": null,
  "lastProductiveSweepAt": "2026-06-19T22:00:00.000Z",
  "lastErrorAt": null,
  // the embedding phase; see "Reading the embedding phase" below.
  "embedFailures": 0,
  "embedPhase": "succeeded",
  "embedInFlightAgeMs": null,
  "embedOverdueBoundMs": 1800000,
  "lastEmbedAttemptAt": "2026-06-19T22:00:00.000Z",
  "embedNeverSucceeded": false,
  // the cross-restart journal; see "Reading acrossRestarts" below.
  "acrossRestarts": {
    "totals": {
      "started": 47,
      "completed": 6,
      "aborted": 12,
      "failed": 4,
      "skipped": 2,
      "interrupted": 22
    },
    "completionRate": 0.128,
    "inFlight": null,
    "lastOutcome": "interrupted",
    "lastEndedAt": "2026-06-19T22:00:00.000Z"
  },
  // the embedding backfill's OWN sweep, with its own journal file.
  "backfill": {
    "acrossRestarts": {
      "totals": {
        "started": 31,
        "completed": 28,
        "aborted": 0,
        "failed": 1,
        "skipped": 0,
        "interrupted": 2
      },
      "completionRate": 0.903,
      "inFlight": null,
      "lastOutcome": "completed",
      "lastEndedAt": "2026-06-19T22:05:00.000Z"
    }
  }
}
```

**The two sweeps, and why they are separate.** The embedding backfill has its own
`createIntervalSweeper` registration — visible as its own row on `GET /api/sweeps` — rather than
running as a phase of the transcript sweep's tick, because three measured numbers make sharing
indefensible:

| quantity                                       | value                                                      |
| ---------------------------------------------- | ---------------------------------------------------------- |
| one batch of 20 candidates                     | **~8 s** (measured against the live DB, one provider call) |
| a FULL backfill run at the 2,000-candidate cap | ~100 batches ≈ **~13 min**                                 |
| a steady-state run (554 candidates, measured)  | ~28 batches ≈ **~4 min**                                   |
| the ingest pass it queued behind               | **~12 min** over ~1,500 sessions                           |
| the daemon's median lifetime on a working day  | **13.4 min**                                               |

A run that usually takes ~4 minutes would sit behind a 12-minute ingest pass inside a 13.4-minute
process, and every one of the ingest tick's early returns (abort, ingest throw, schema-behind)
would bail before reaching it. Measured on the journal when the backfill was a phase of that tick:
**0 of 4 ticks reached Phase 2**, two of them interrupted by a restart.

**What sharing cost, stated accurately.** Not completeness. The real backlog when
this was measured was **919 turns**, with nine consecutive prior days fully
drained — one successful run (2,000 candidates) covers a median day's intake
(~2,200 embeddable turns), so the backfill was starved of opportunities and still
finishing its work. The cost is **freshness**: semantic search over the last few
hours going stale on days the sweep is interrupted. Do not read a low
`completionRate` on the ingest sweep as evidence that embeddings are missing —
read it beside the actual backlog:

```sql
SELECT count(*) FROM agent_transcript_turns
WHERE embedding IS NULL AND (user_text IS NOT NULL OR assistant_text IS NOT NULL);
```

**That predicate is the backlog; a bare `embedding IS NULL` is not.** The pipeline
only ever considers turns with text, so rows with neither `user_text` nor
`assistant_text` stay null permanently by design — 206,433 of them at the time of
measurement, against 919 real candidates. A bare null-count over-reports the
backlog by 226x.

**Reading `acrossRestarts`.** Every OTHER field above resets to zero
when the process is replaced, and the tray restarts the daemon on every merge
touching `src/cockpit/**` or `packages/**`. Measured over a working day: **23 daemon
boots, a median 13.4 minutes apart**, against a 30-minute
cadence whose Phase 1 alone takes ~12 minutes — so on a working day most
processes never conclude a tick at all, and the process-scoped counters beside
this block are describing minutes of history, not the sweep's actual behaviour.

Each sweep keeps its own journal — the ingest sweep at
`~/.local/state/minsky/transcript-sweep-journal.json`, the backfill at
`transcript-backfill-journal.json` — and both outlive the process. Read them
FIRST, and read the rest against them. Same shape either side:

| Field                | What it answers                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completionRate`     | **The number.** The share of THIS sweep's ticks that ran to conclusion. `null` before any tick started; `0` means ticks ran and none finished — those are different readings and must not be conflated. |
| `totals.interrupted` | Ticks whose process was replaced mid-flight. Reconstructed at boot, since a killed process cannot write its own terminal record.                                                                        |
| `totals.aborted`     | A pass abandoned because the DB connection died. Ingest-specific in practice; the backfill has no such marker.                                                                                          |
| `totals.failed`      | The tick threw — an ingest throw, a failing backfill, or a `PersistenceService.initialize()` timeout.                                                                                                   |
| `totals.skipped`     | The tick declined to run — schema behind, or no SQL-capable provider. Correct behaviour, and still not work done.                                                                                       |
| `inFlight`           | The tick running right now (`startedAt`, `pid`), or `null`. A non-null `inFlight` from a DEAD pid is what boot reconciles.                                                                              |

**There is no `phase`, `reachedPhase2` or `embed-failed` outcome.** Each sweep has exactly one
job, so the sweep's own journal says where something happened and a phase field would be a
constant. A failing backfill is plainly `failed` in the backfill's block.

**Why a local file rather than Postgres.** `decision-defaults.mdc §Datastores`
makes Postgres the default for state, and this deviates on purpose: two of the
outcomes the journal exists to record (`aborted`, `skipped`) happen precisely
BECAUSE the database is unreachable, so a Postgres-backed journal would fail to
record exactly the events it was built for. Same `getStateDir()` +
`atomicWriteJSON` pair `dispatch-watchdog.ts` and `ask-state-cache.ts` already
use for cross-restart cockpit state.

**A live foreign pid is left alone.** Boot reconcile folds an orphaned `inFlight`
record as `interrupted` only when its pid is NOT alive. Under two concurrent
daemons the other process still owns its tick, and stealing it would
manufacture an interruption that never happened.

**Reading the embedding phase.** The sweep tick has two phases, and the
counters above describe the FIRST one. `embedRuns` counts only backfills that
CONCLUDED successfully, so on its own it cannot say whether a backfill is
running, has never started, or has been failing — which is what `embedPhase`
is for:

| `embedPhase`           | Meaning                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `never-attempted`      | No backfill has started in this process's lifetime. Healthy on a daemon that has not swept yet.                                            |
| `in-flight`            | A backfill is running and within its bound. **Normal**, and over ~1500 sessions it lasts minutes.                                          |
| `in-flight-overdue`    | A backfill is running and has exceeded `embedOverdueBoundMs`. Its own condition, because a hang concludes nothing and so moves no counter. |
| `succeeded` / `failed` | The last attempt concluded, with that outcome.                                                                                             |

`embedNeverSucceeded` means _at least one attempt has CONCLUDED without success
and none has succeeded_ — a standing failure. It is not derived as
`sweepsRun > 0 && embedRuns === 0`, which would also fire for the entire duration of
every healthy first backfill, because `recordSweepCompleted` ends Phase 1 before
Phase 2 begins. Prefer `embedInFlightAgeMs` over `embedPhase` alone when judging
severity: in-flight is normal, a large age is not — the same posture as
`transcriptWatcher.oldestIngestInFlightAgeMs`.

`embedOverdueBoundMs` is derived from this sweeper's own budgets rather than
hardcoded: the resolved sweep interval (past which ticks start being skipped),
capped by the per-tick timeout (past which `createIntervalSweeper` abandons the
tick and `/api/sweeps` is the surface that says so). With the shipped defaults
that is `min(30m, 60m)` = 30 minutes, and an
`MINSKY_TRANSCRIPT_SWEEP_INTERVAL_MS` override moves it too.

Same redaction posture as the watcher: counts + ISO timestamps only — no
absolute paths, no raw error-message strings (the unauthenticated-endpoint
disclosure constraint).

**Abandoned passes, and why `lastSweepAt` alone is not enough.** A pass
holds ONE database handle across every discovered session. When the shared pool
is recycled mid-pass, postgres-js rejects every subsequent query on
that handle with `CONNECTION_ENDED`, so each remaining session fails its first
query in microseconds and the pass reaches its end having ingested nothing.
Without an abandonment check, consecutive passes report
`sessionsProcessed: 1502, sessionsErrored: 1502, totalIngested: 0` — and each
one increments `sweepsRun` and adds 1,502 to `sessionsIngested`, so this
payload reads like a busy, healthy sweep throughout.

`ingestAll` abandons a pass after 10 consecutive failures that classify as
INFRASTRUCTURE (`classifyConnectionFailure`; an `"unknown"` classification
deliberately never counts, so ordinary per-session errors cannot trip it), and
the three fields above make the outcome legible:

- **`sweepsAborted` / `lastAbortAt`** — abandoned passes. **Disjoint from
  `sweepsRun`**: an abandoned pass is not a sweep that happened, and its sessions
  are NOT added to `sessionsIngested`/`sessionsErrored`, because they were failed
  at rather than swept. The embedding backfill is skipped for such a pass too —
  it needs the same dead connection. `lastErrorAt` is set, since an abandoned
  pass is a sweep-level error.
- **`lastProductiveSweepAt`** — the last pass that actually ingested something
  (`totalIngested > 0`). This is the field to read for freshness, and the only
  one here that a merely-RUNNING mechanism cannot satisfy: `lastSweepAt` advances
  on every completed tick including ones that write nothing. **A widening gap
  between `lastSweepAt` and `lastProductiveSweepAt` is the standing condition an
  operator wants**, and it is visible here without reading a log.

Note the sweep is a BACKSTOP — its cadence is 30 minutes, so
`lastProductiveSweepAt` is not a latency signal. Capture freshness is the
watcher's job (`transcriptWatcher`, previous section); the watcher
re-resolves its handle after a pool recycle rather than caching it for the life
of the process.

## Antigravity chat capture

With `transcriptCapture.antigravity` on, `startAntigravityCapture` (`src/cockpit/antigravity-capture.ts`)
saves the chats of Google's Antigravity every 30 seconds. Off by default, and then it is not
registered as a sweep. What it stores, and how it tells who wrote a prompt:
[Stored chats](antigravity.md#stored-chats).

## Scheduled follow-up sweeper

The cockpit daemon hosts a **general recurring-job scheduler facility** whose
first consumer is the **scheduled-follow-up** primitive. There is no
separate scheduler abstraction: `createIntervalSweeper` (above) IS
the general recurring-job primitive — it is already proven general by every
sweeper in this file (ask advancement, prod-state, topology, transcript
backstop, dispatch watchdog, deploy.smoke), and the follow-up sweep
(`startFollowUpSweeper` in `src/cockpit/sweepers.ts`) is simply its newest
registrant.

**The one-shot primitive.** A follow-up is a `scheduled_follow_ups` DB row
(`message`, `dueAt`, `status`, optional `relatedTaskId`/`relatedSessionId`) —
storage-backed rather than an in-memory `setTimeout`, so it survives a daemon
restart between creation and its due time (sweeper-not-durable-queue per
`decision-defaults.mdc §Reliability`: the DB row is the durable state, the
sweep is the reconciliation loop). `FollowUpService`
(`packages/domain/src/scheduler/follow-up-service.ts`) owns create/list/
cancel/fireDue; `fireDue()` is idempotent — it status-guards its UPDATE to
`pending` rows only, so overlapping ticks or a sweep re-run can never
double-fire a follow-up.

**Cadence.** Every 60 seconds — a follow-up's "fires locally at its scheduled
time" contract only needs local precision, matching the meta-watchdog's own
cadence.

**HTTP surface — `/api/follow-ups`** (`src/cockpit/routes/follow-ups.ts`):

```
GET  /api/follow-ups            — list, optional ?status=pending|fired|cancelled|failed
POST /api/follow-ups            — create: { message, dueAt (ISO-8601), payload?, relatedTaskId?, relatedSessionId? }
POST /api/follow-ups/:id/cancel — cancel a still-pending follow-up
```

**Observability.** No dedicated tracker — the sweep is a `createIntervalSweeper`
registrant like every other sweep in this file, so its liveness
(lastAttemptAt/lastSuccessAt/lastErrorAt/consecutiveFailures) is already
covered generically by the shared sweep-liveness registry on `GET /api/sweeps`
(next section) under the name `"scheduled follow-ups"`. Those fields cover the
SCHEDULING layer only. **This sweep also reports a DOMAIN
outcome** — `ok` is false when a due follow-up failed to fire — so whether its
work is succeeding is visible on `/api/sweeps` beside its scheduling fields.
Every registrant declares a domain outcome.

## Unattended task-supervision sweeper

The sweep that makes assigning an umbrella actually start a workstream. The
principal's ask, verbatim: _"I want to assign the umbrella so that I can be
confident that I kicked off the entire work stream … I can then leave my
computer for a few hours and know that the 'supervisor agent' will proceed to
walk that task tree without me having to watch."_

**Almost nothing here is new.** A runner that outlives the operator already exists
(this file's `createIntervalSweeper`), the actuator that spawns a genuine
`claude` child already exists (the driven-session host, with its persistence and
restart reconciliation), and the graph reasoning already exists
(`TaskGraphService`). What was missing was a **supervision record and a tick
that walks it** — plus a usable completion signal, below.

**The record.** `task_supervisions` (one row per supervised umbrella: explicit
status filter, WIP limit, model, event watermark, `last_tick_at`,
`last_advance_at`, `last_hold_reason`, and
`last_excluded_by_class` — the children the last tick withheld on their
autonomy class, each with the classifier's reasons) and `task_supervision_dispatches` (one
row per child started, unique on `(supervision_id, task_id)`). A partial unique
index on `umbrella_task_id WHERE status = 'active'` makes at-most-one-active a
database guarantee rather than a check-then-insert two concurrent callers would
both pass. `DrizzleSupervisionStore`
(`packages/domain/src/supervision/supervision-store.ts`) owns the reads and
writes; `runSupervisionTick` (`../supervision-tick.ts`) owns the decisions and
takes its dependencies as an interface, so the DAG walk is testable without a
database or a real child process.

**The tick**, every 60 seconds, per active supervision, under a
`pg_try_advisory_xact_lock` keyed on the supervision id (a second daemon's tick
takes no lock and does nothing):

1. **Settle from `pr.merged`** — rows since the supervision's watermark that
   name a dispatched child.
2. **Reconcile against the graph** — re-read each in-flight child's task status
   and its driven-session record. This is the backstop that makes a missed
   event non-fatal (`decision-defaults.mdc §Reliability`).
3. **Recompute the frontier** via `computeUmbrellaFrontier`
   (`packages/domain/src/tasks/umbrella-frontier.ts`), the same function
   `tasks.orchestrate` uses — extracted so the command an operator inspects an
   umbrella with and the supervisor that dispatches from it cannot disagree
   about whether a child is blocked.
4. **Admit on autonomy class** — classify the not-yet-dispatched
   frontier with `classifyTasks` (`packages/domain/src/tasks/autonomy-class-store.ts`,
   the same classifier `tasks_available` consults) and keep only servable
   classes (`pull-only`, `contained`). A `principal-gated` or `unknown` child
   is recorded on `SupervisionAdvance.excludedByClass` and persisted to
   `last_excluded_by_class`, never silently dropped; `tasks.supervision-status`
   lists it under `Withheld on autonomy class (N)`. When every dispatchable
   child is withheld the hold reason is `all-candidates-gated-by-autonomy-class`,
   kept distinct from `all-children-blocked` so an umbrella whose remaining
   work is the principal's does not read as a dependency stall. The check
   sits here rather than inside `computeUmbrellaFrontier` on purpose:
   `tasks.orchestrate` shares the frontier and answers an agent's own pull,
   where the default-deny lands on the agent (`docs/autonomy-class.md`).
5. **Dispatch up to the free WIP slots** — `resolveTaskWorkspace` →
   `startDrivenSession` → `sendDrivenSessionInput` with a prompt from
   `generateSubagentPrompt`. Note this does NOT call `tasks_dispatch`, which
   spawns nothing: it ends at prompt generation, gated on
   `hasNativeSubagentSupport()`, returning a prompt for a HARNESS to hand to its
   Agent tool. A sweeper has no harness.

**`task.status_changed` is deliberately not used.** Its only emitter is
`emitTaskStatusChangedEvent`, called from the `tasks_status_set` path; a
merge-driven DONE goes through `applyPostMergeStateSync` →
`taskService.setTaskStatus`, which emits nothing. So a child completing the
ordinary way produces no row at all. Not handled yet: emitting it on merge-driven DONE. Supervision
deliberately does NOT depend on that — `pr.merged` covers the trigger, so a uniform stream would
buy uniformity rather than unblock anything.

**Thresholds, measured rather than picked** (`decision-defaults.mdc
§Thresholds`), from one pass over `system_events` treating a
child's window as `[min(session.started), min(pr.merged)]`:

| Threshold                  | Value | Measurement                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WIP limit, per supervision | 4     | Per-umbrella peak concurrency over 60 days across 86 umbrellas: median 1, p90 1, p95 2, **max 4**. The limit is the observed maximum — the median would refuse parallelism that has demonstrably happened, and a round 8 or 10 has no observed support. Whole-system concurrency over the same window was median 8 / p95 14 / peak 22, so one umbrella at its cap cannot monopolize capacity. |
| Semantic-stall threshold   | 8h    | Child duration, 1,156 spans: median 0.68h, p90 7.26h, p95 18.37h. p90 rounded up to the next whole hour.                                                                                                                                                                                                                                                                                      |
| Tick cadence               | 60s   | The 60s sweeper cohort. Median child duration is 41 minutes, so the tick bounds dispatch LATENCY, not any threshold.                                                                                                                                                                                                                                                                          |

**Bounded autonomy.** The supervisor calls exactly three actuators (resolve a
workspace, spawn a child, hand it its prompt). It never merges, answers an ask,
changes scope, or **retries a failed child** — an automatic retry would burn a
WIP slot indefinitely on work that needs a person, so a failure becomes a
`failed`/`stranded` dispatch row instead. A child that needs a decision escalates
through the ordinary asks surface, which reaches the operator's inbox
independently of the supervisor.

**Observability.** Liveness of the TICK is covered generically by the
sweep-liveness registry below under the name `"task supervision"`. What is
net-new is the SEMANTIC stall — the tick is healthy and nothing has advanced —
which `startSweepMetaWatchdog` structurally cannot see, because it watches for a
dead tick. That is what `last_advance_at` is separate from `last_tick_at` for,
and `tasks.supervision-status` reports it as a distinct `stalled` flag.

**Command surface** (`src/adapters/shared/commands/tasks/supervision-commands.ts`):

```
tasks.supervise            — start supervising an umbrella
tasks.supervision-status   — what is dispatched, what it is waiting on, has it stalled
tasks.supervise-stop       — dispatch nothing further (already-started children keep running)
```

**Verification artifact:** `scripts/verify-task-supervision.ts` — exercises the
store, the partial unique index, the advisory lock's exclusion across two
connections, and the full AT1 walk against a real Postgres with a seeded
fixture DAG.

## Sweep-liveness registry + meta-watchdog

Every periodic sweep in this file is built on the shared `createIntervalSweeper`
factory (`src/cockpit/sweepers.ts`). The factory is hardened against a
single tick hanging or throwing (per-tick timeout, watchdog force-release,
last-resort catch — see the factory's own docblock). The liveness registry and
meta-watchdog cover a DIFFERENT failure class the per-tick hardening
structurally cannot: the underlying `setInterval` handle itself getting
silently dropped or wedged while the daemon process stays alive — two
independent sweeps (prod-state, dispatch-watchdog) can stop attempting ticks
within minutes of each other with no per-tick error to explain it.

**Liveness registry.** `createIntervalSweeper` registers every sweep in
an in-process registry tracking `lastAttemptAt` (every time the interval
callback fires, whether or not the tick that follows succeeds),
`lastSuccessAt`, `lastErrorAt`, and `consecutiveFailures`. Exposed via:

```
GET /api/sweeps
```

```jsonc
{
  "sweeps": [
    {
      "name": "prod-state refresh",
      "intervalMs": 600000,
      // Scheduling layer: did the timer fire, and did the callback return?
      "lastAttemptAt": "2026-07-17T13:00:00.000Z",
      "lastSuccessAt": "2026-07-17T13:00:00.050Z",
      "lastErrorAt": null,
      "consecutiveFailures": 0,
      "reinits": 0,
      "metaRestarts": 0,
      // Domain layer: did the sweep's WORK succeed?
      // DECLARATION — static, set at registration. True for every
      // registrant: both registration paths oblige their sweeps to state an
      // outcome, so this is assertable the moment the registry is populated.
      "declaresDomainOutcome": true,
      // OBSERVATION — has this sweep actually reported one YET? Flips on the
      // first tick that completes and returns. Distinct from the field above
      // on purpose; see below.
      "reportsDomainOutcome": true,
      "lastDomainSuccessAt": "2026-07-17T13:00:00.050Z",
      "lastDomainFailureAt": null,
      "consecutiveDomainFailures": 0,
    },
  ],
}
```

**The two groups of fields answer different questions, and reading one for the
other can hide an outage.** The scheduling
fields report that the timer fired and the tick function returned. Because the
factory's `tick` contract asks each sweep to apply its own fail-open try/catch,
a tick that failed still RETURNS — so this endpoint can show
`lastSuccessAt` one minute old and `consecutiveFailures: 0` while a
sweep fails every tick for hours. That reading is
correct about scheduling and silent about the outage.

A tick therefore ALSO reports its own outcome (returns `{ ok: boolean }`),
recorded in the `*Domain*` fields. **The outcome is mandatory** —
`IntervalSweeperOptions.tick` returns
`Promise<SweepTickResult>` and `void` is not assignable; an optional outcome was
taken as the default by 15 of 17 registrants, so for 88% of them this endpoint
could not tell a working sweep from one whose tick caught its own error and
returned. The self-scheduling path (`registerSelfSchedulingSweep`, below) is the
other way into this registry and has no tick at all; its handle's
`noteSuccess`/`noteFailure` record a domain outcome, while `noteProgress`
remains scheduling-only and deliberately does not.

**`declaresDomainOutcome` and `reportsDomainOutcome` are not the same field, and
the difference is load-bearing.** The first is a static DECLARATION fixed at
registration — every registrant is obliged to state an outcome, so the invariant
is assertable the moment the registry is populated. The second is a runtime
OBSERVATION: it starts `false` and flips the first time a tick actually
completes and returns. So a registrant reads `reportsDomainOutcome: false`
while it is merely waiting for its first tick (up to 60 minutes for `topology`),
and also when its tick never settles at all — an abandoned tick never returns,
so it can never flip the flag. **Neither is a defect**, which is why "has it
reported yet" cannot be used as the health check; use `declaresDomainOutcome`
for the invariant and the `*Domain*` timestamps for the actual outcome. When
`reportsDomainOutcome` is `false`, read the three `*Domain*` fields as
meaningless rather than healthy.

What a sweep reports is its OWN result, never a blanket `ok: true` — a uniform
success reproduces the original defect in a shape that reads as covered. The
line each sweep draws is **"cannot do the work" (a domain failure) versus
"nothing to do" (healthy)**: a missing dependency is the first, an empty pass is
the second. `reinits` counts a sweep's own bounded self re-init (below);
`metaRestarts` counts a meta-watchdog-triggered force-restart. A domain failure
deliberately drives neither: re-init recovers a wedged tick, and
restarting the interval does nothing for a failure below the
sweep.

This is a SEPARATE endpoint from `/api/health`'s per-domain sweep trackers
(`prodStateSweep`, `transcriptSweep`, `dispatchWatchdogSweep`). Those cover 3
of the **19** registered sweeps. The other 16 — ask advancement, stale-ask close,
wake-pending retention, short-id map refresh, ask-state refresh, topology,
transcript embedding backfill, deploy.smoke, scheduled follow-ups, task
supervision, conversation presence, conversation title, conversation summary,
guard-events sweep backstop, stdio-log rotation, and
the self-scheduled principal-channel poll — have no domain-specific tracker of
their own, which is why the domain fields above exist on the shared registry
rather than being deferred to a per-sweep tracker that may not exist. Settle the
count with
`curl -s localhost:3737/api/sweeps | jq '.sweeps | length'`.

**`/api/health` carries the AGGREGATE.** Its `sweepLiveness`
block reports `abandonedTicksOutstanding`, the sweeps holding those ticks,
`registrants`, and the declaring/reporting counts — enough that a reader cannot reach
"healthy, just hasn't finished" from a wedged sweep. The three domain trackers it also
carries cannot show abandonment: an abandoned tick never completes, so it produces no
domain outcome for them to report, and `prodStateSweep` can read
`lastSuccessAt: null, lastErrorAt: null, consecutiveFailures: 0` while `/api/sweeps`
shows sweeps wedged with guards held. **Per-sweep detail still
lives on `/api/sweeps`**, which the payload names in `authoritativeSurface`.

### A restarted daemon takes up to 15 minutes to look healthy

**At 12 minutes it looks identically wedged, and that is the single most misleading
reading this subsystem produces.** The abandoned-tick hard release fires at
`DEFAULT_TICK_TIMEOUT_MS × ABANDONED_TICK_HARD_RELEASE_MULTIPLIER` = 5 min × 3 = **15
minutes**. Until it does, a boot tick that wedged is still outstanding, so the sweep
shows a tick open with `lastSuccessAt: null` — indistinguishable from a restart that
accomplished nothing.

Measured: a boot tick abandoned at 17:52:09 had its hard release fire at 18:07:09 **exactly**, and
the next tick succeeded at 18:07:09.248Z. A check at 12 minutes sees a restart that looks failed.

**So: wait past `tickTimeoutMs × 3` before judging a restart**, and read `/api/sweeps`
(or `/api/health`'s `sweepLiveness`) rather than a domain tracker while you wait —
`abandonedTicksOutstanding` falling to zero is the signal that recovery actually
happened. Two further cautions from the same family: a restart is not reliably the
remedy at all (an occurrence has self-cleared with none), and
`minsky cockpit restart` DOES work under the tray under the tray.

**Bounded re-init.** After `REINIT_FAILURE_THRESHOLD` (3) consecutive tick
failures (timeout or unexpected throw — NOT a domain-level failure the
tick's own fail-open try/catch already absorbed), the sweep logs loudly and
force-restarts its own interval, resetting the failure streak.

**Meta-watchdog ("sweep of sweeps").** `startSweepMetaWatchdog` (started
alongside the six sweepers in `src/commands/cockpit/start-command.ts`) scans
the liveness registry on its own cadence (default 60s) and force-restarts
any sweep whose `lastAttemptAt` is stale by more than 2x its own cadence —
recovering a dropped/wedged timer with no tick-level signal to react to.
Deliberately scheduled on a self-rescheduling `setTimeout` CHAIN rather than
its own `setInterval`, since the failure class it recovers from implicates
the shared interval-scheduling layer; sharing that primitive for the
watchdog itself would risk it dying alongside the thing it watches.

**The reach of all of this is exactly the REGISTRANT SET.** The
meta-watchdog iterates the liveness registry, so a loop that is not in the
registry is not merely unrecovered — it is unobserved: absent from
`/api/sweeps`, never scanned, never restarted. Membership is therefore the
first question to ask of any long-lived loop in this daemon, ahead of any
question about its failure modes.

Two ways in, and no third: `createIntervalSweeper`, which registers as a side
effect of scheduling the tick; and `registerSelfSchedulingSweep`, for a loop
that schedules itself and hands back only the RECORDING half — it calls
`noteProgress()` where it demonstrably advanced, supplies its own `restart`,
and declares a PROGRESS BUDGET in place of a cadence (`selfScheduled: true` in
the payload says which of the two `intervalMs` means). `custom/require-registered-cockpit-loop`
fails the build on a new `start*` export that runs a flag-shaped `await` loop
through neither.

**A registrant that has reported NOTHING is still evaluated.** Every
entry carries `registeredAt`, and for a self-scheduling participant the stall
predicate falls back to it when `lastAttemptAt` is still null — so a loop that
parks BEFORE its first progress call is flagged rather than skipped forever. The
skip is retained for an interval sweep, where the null window is
millisecond-scale because the registry drives the tick; treating it as a stall
there would restart every healthy sweep at boot. `registeredAt` also makes
"registered, never reported" a dateable reading on `/api/sweeps` instead of an
inference from a bare null.

This paragraph exists because an enumeration that lists only failure modes leaves a
NON-REGISTRANT loop in neither the covered nor the not-covered set — outside the
enumeration entirely, so repeated `Does NOT cover` audits never surface it (a
parked `startPrincipalChannelPoller` can sit unobserved for hours that way). When
writing a `Does NOT cover`, state the mechanism's MEMBERSHIP boundary, not
only the failures it handles.

**What this does NOT cover:** the daemon process dying (tray supervision
owns that) or the meta-watchdog's own `setTimeout` chain dying
(total timer death) — that residual is detectable via `/api/sweeps`
going stale plus the consumer-side staleness banners
(`inject-prod-state.ts` / `inject-dispatch-watchdog.ts`), with recovery
falling to tray/operator supervision. For a self-scheduling registrant it
also does not clear a park in an await that ignores the abort signal: the
stall is detected, logged and counted, but only the participant's own
per-await bounds can settle it.

**Daemon rotating file log.** `log.warn` — the exact call the factory above uses for every tick
timeout/throw/watchdog event — is a silent no-op under the cockpit
daemon's default logger mode (`@minsky/shared/logger`'s HUMAN mode without
`ENABLE_AGENT_LOGS`), so none of this observability would reach a log file
even where the daemon's raw stdout/stderr IS captured (the tray supervisor
and launchd both redirect it, unbounded, to
`~/.local/state/minsky/logs/cockpit-{stdout,stderr}.log`). `src/cockpit/
daemon-file-log.ts`'s `installDaemonFileLogging()` (called first, before any
sweeper starts, in the `cockpit start` action handler) closes both gaps: it
forces `ENABLE_AGENT_LOGS=true` for the daemon process and attaches a
size-bounded, rotating (winston's built-in `maxsize`/`maxFiles`) JSON+
timestamp File transport at `~/.local/state/minsky/logs/cockpit-daemon.log`,
independent of which of the three daemon-launch paths (tray, launchd, or a
bare manual start) is in use.

**Stdio-redirect log rotation.** The raw stdio capture files the
supervisors write — `~/.local/state/minsky/logs/cockpit-{stdout,stderr}.log`,
redirected by the tray supervisor's `open_log()` and the launchd plist's
`StandardOutPath`/`StandardErrorPath` — have NO rotation of their own
(unbounded, they reached 6.2 GB). `src/cockpit/stdio-log-rotation.ts` bounds them with an
in-daemon sweep (`startStdioLogRotationSweeper`, started immediately after
`installDaemonFileLogging()` in the `cockpit start` handler; liveness visible
as `stdio-log rotation` on `/api/sweeps`): **50 MB cap per stream, 2 rotated
files retained per stream (`.1` newest), 60 s check cadence plus a boot
tick** — worst case ~300 MB on disk across both streams. Rotation is
copy-tail-then-truncate (logrotate's `copytruncate` pattern): the daemon
cannot reopen the supervisor-owned inherited fds 1/2, so rename-based
rotation (newsyslog-style) would leave those fds writing to the renamed
inode forever. Both supervisors open the files O_APPEND, so truncating the
live file in place cleanly resets the write position; only the last 50 MB is
copied into `.1`, so a single boot tick bounds even a multi-GB file left by
a previous run. The documented copytruncate race (raw stdio written between
copy and truncate is lost) is accepted — `cockpit-daemon.log` above is the
primary operational record.

## Slow-clock topology sweeper

The cockpit daemon runs the **slow-clock topology sweeper**
(`startTopologySweeper` in `src/cockpit/sweepers.ts`): one pass at boot, then
hourly, mirroring `startProdStateRefreshSweeper`'s producer/consumer split. Each pass:

1. Resolves the repo root (`findRepoRoot`, `web-dist.ts`) and lists
   `.claude/hooks/` and `.minsky/hooks/` (both, deduped — hooks may live in either directory during the
   compile-pipeline migration).
2. Runs a single bounded, read-only `git log --reverse --diff-filter=A
--name-only -- .claude/hooks .minsky/hooks` (10s timeout, 4MB max-buffer)
   to find each hook file's original install commit — pure derivation logic
   in `src/cockpit/topology-derivation.ts`, impure I/O in
   `src/cockpit/topology-cache.ts`.
3. Queries `retrospective.fired` system events and correlates them
   to install commits by task ref (exact) or time proximity (nearest
   preceding, within 14 days).
4. Writes the result to an in-process cache; the `slow-topology` widget's
   `fetch()` only ever reads this cache — no per-request git subprocess or
   DB query.

Fail-open at every step: a missing repo root, unreadable hook dirs, a failed
git subprocess, or an unreachable DB each degrade to honest `null`/`unknown`
fields (or, for a total failure, leave the last-good cache in place) rather
than fabricating data. The widget payload's `status` field distinguishes
`"pending"` (no successful sweep yet) from `"ready"`.

## Operator dev loop

Dev mode (recommended for active UI work):

```bash
minsky cockpit start --dev --port 3737
```

Starts Express API + Vite dev middleware on a single port. Frontend changes hot-reload via Vite HMR; API routes are served by Express as normal. For server-side auto-restart, wrap with `bun --watch`:

```bash
bun --watch run src/cli.ts cockpit start --dev --port 3737
```

Production mode (pre-built bundle):

```bash
bun run cockpit:build && minsky cockpit start --port 3737
```

When the daemon is run via the **cockpit tray** (the canonical supervisor, ADR-014), this `cockpit:build` step is automatic: the tray rebuilds the bundle at startup if source is newer than `dist/`, and watches `src/cockpit/web/**` for changes while running. Operators running through the tray never need to invoke `cockpit:build` by hand. The auto-rebuild is gated on a source checkout being present — a packaged/no-source install serves the bundle shipped with the app.

## Bind, auth, and CSP posture

The daemon binds `127.0.0.1` (loopback) by default (`src/commands/cockpit/start-command.ts`).
An explicit `--host <host>` opt-in is required to bind any other interface; doing so logs a
one-line warning naming the exposure (cockpit data — tasks, sessions, transcripts, live events —
plus the command surface become reachable from that interface, e.g. the whole LAN for a bare IP
or `0.0.0.0`).

**Loopback bind alone is not a sufficient auth posture.** Any local process of any user on the
machine can reach loopback, DNS-rebinding can drive a victim browser at `localhost`, and the Rung
2A driven-session WS channel needs a token model regardless. So the daemon also enforces:

- **Bearer token** (`src/cockpit/auth.ts`) — a random token generated on first boot and persisted
  at `~/.local/state/minsky/cockpit-token` (mode `0600`), reused across restarts. Every
  non-GET/HEAD/OPTIONS request must carry it, either as `Authorization: Bearer <token>` or via the
  `minsky_cockpit` cookie (`HttpOnly`, `SameSite=Strict`, no `Secure` — the daemon is plain HTTP on
  loopback). The cookie is minted automatically on the first GET, so the SPA's same-origin
  mutation fetches work with zero URL/localStorage plumbing. A `?token=<t>` query-param bootstrap
  is also accepted on any GET (validates, sets the cookie, redirects to strip the param) for a
  future non-loopback opt-in consumer.
- **Tailscale identity can authorize six exact POST routes.** When
  `cockpit.tailscaleIdentityApproval` is configured (off by default), only ask resolution
  (`POST /api/asks/<id>/resolve`), the project priority read and save
  (`POST /api/conductor/area-priorities`) and the four read-only Conductor POST routes
  (`/api/conductor/claude-reading`, `/api/conductor/codex-reading`,
  `/api/conductor/antigravity-reading` and `/api/conductor/pace`) also accept this identity
  when all of these conditions hold. The request arrives on a dedicated loopback listener (`127.0.0.1:<backendPort>`) that only
  the approved HTTPS `tailscale serve` listener targets. The `Tailscale-User-Login` header that
  Serve sets equals the configured owner. The configured HTTPS origin is its exact `Origin` and
  `Host`. Headers alone cannot say which Serve listener delivered a request, so the dedicated port
  is the provenance signal. It is refused on a routable `--host` bind. Identity never authenticates
  the WebSocket (the dedicated listener carries the same token-authenticated WS handler as the
  main port) or any other route. A valid token alone never authorizes any Conductor read or edit on the
  dedicated listener: its handler re-checks the verified owner, so a non-owner holding the token
  is refused there. On the ordinary listener each Conductor request needs the token or cookie plus
  a loopback request with no proxy or Tailscale headers, and a public deployment does not serve it.
  Cookie bootstrap never runs on the dedicated listener, whatever
  its `Host`, and the token is never revealed. Setup, assumptions and revocation: `docs/configuration-guide.md`;
  logic: `src/cockpit/tailscale-identity-approval.ts`.
- **Read-only GET/SSE surfaces are exempt from the token check.** The loopback bind already
  restricts them to the local machine, and plumbing the token to every GET consumer (the tray
  Rust supervisor's `/api/health` poll, the chrome-devtools-mcp dev canary, curl operators) is
  disproportionate at this tier. The Rung 2A WS channel (see below) DOES require the
  token — it is remote command execution, not a read-only surface.
- **Host-header allowlist** (DNS-rebinding defense) — every request's `Host` header must resolve
  to `localhost`, `127.0.0.1`, `::1`, or the configured `--host` value; anything else gets `403`.
  This is what stops an attacker-controlled DNS name that resolves to `127.0.0.1` from reaching
  the daemon under its own `Host` value.
- **Content-Security-Policy** — set on every GET/HEAD response (`src/cockpit/csp.ts`):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:;
connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'`. `--dev` mode (Vite HMR) uses a
  relaxed variant (`'unsafe-inline' 'unsafe-eval'` on `script-src`) since Vite's dev client and
  esbuild's dev transform rely on inline/eval'd script execution the pre-built prod bundle never
  needs.
- **No permissive CORS.** There is no `cors` middleware and no `Access-Control-Allow-Origin`
  response header anywhere in `server.ts` — that absence IS the policy (same-origin only). A
  cross-origin mutation additionally fails an explicit `Origin` check as defense in depth for
  non-browser HTTP clients that set `Origin` manually (browsers already can't get a cross-origin
  `fetch()` to succeed here, and the `SameSite=Strict` cookie is never sent cross-site regardless).

Scope: this posture covers the **local** cockpit daemon only. The Railway-deployed
`services/cockpit/src/server.ts` is a separate entrypoint that binds `0.0.0.0` deliberately for
the platform proxy. Because both entrypoints share the same `createCockpitServer()` factory, the
Railway entrypoint passes `isPublicDeployment: true` (`CockpitServerOptions`), which skips the
Host-header allowlist and the bearer-token/cookie mutation-auth for that deployment — its
incoming `Host` header is a Railway-assigned public hostname that could never satisfy the
loopback-only allowlist. The CSP header and the no-CORS policy are additive/response-only, so
they still apply to the Railway deployment too. The Rung 3 cloud→local relay channel
owns its own, distinct auth surface for that separate concern.

### The public deployment is passkey-gated

**`isPublicDeployment: true` does not mean "no auth."** Without the gate, an unauthenticated
`GET /api/tasks` against a public deployment returns live production tasks, and
`/api/cockpit/session-film/sessions` returns conversations. The flag turns off the two
loopback-shaped defenses above and turns ON a WebAuthn passkey gate in their place.

- **Deny by default.** `requirePasskeySession` (`src/cockpit/passkey-auth.ts`) rejects every
  request without a valid session cookie with `401`. The public-path list is CLOSED — `/api/health`,
  `/api/auth/*`, and the SPA shell plus its static assets — so a route added later is gated on
  arrival rather than by anyone remembering to add it.
- **`/api/health` stays public**, because the Railway healthcheck and the post-deploy
  monitor both poll it unauthenticated.
- **First-run enrollment is once-only.** Enrolling a passkey is permitted without a session only
  while ZERO passkeys exist; after that it requires an existing session. That is what makes the
  gate a gate rather than a race for whoever loads the URL second.
- **Sessions are stored, not signed-stateless** (`cockpit_auth_sessions`), so revoking one is a
  row delete with no secret to rotate. The cookie carries the `__Host-` prefix under TLS.
- **Relying-party id.** `up.railway.app` is on the Public Suffix List, so the rpID must be the
  full deployment hostname; `MINSKY_COCKPIT_RP_ID` / `MINSKY_COCKPIT_ORIGIN` override it. Moving
  to a custom domain changes the rpID and therefore requires re-enrolling every passkey — a
  credential is bound to the rpID it was created under.
- **Fail-closed.** If the auth tables are missing or the database is unreachable, the gate returns
  `503` and keeps denying; it does not fall open. Booting the deploy entrypoint before
  migration `0094` is applied still answers `401` on every data route.

**Every cockpit answers `GET /api/auth/status`**, including the local daemon, which reports
`{ gated: false }`. That route must never be left unmounted: the SPA catch-all answers unmatched
GETs with `index.html`, and an HTML `200` is indistinguishable from a real answer to the client,
which fails closed on it — leaving it unmounted locally would lock the local daemon out of itself.

The local (`!isPublicDeployment`) path is otherwise unchanged: no passkey middleware is mounted,
and the Host allowlist plus bearer/cookie mutation auth apply exactly as described above.

### Published conversation share links

**The one hole in deny-by-default, and it is operator-punched, one conversation at a time.**
The point is handing a single conversation to a single person — "take a look at this" — without
giving them the cockpit or an account. Nothing becomes public by deploying this.

**How to publish.** Open a conversation (`/conversation/:id`) and press **Share**. That opens a
confirmation, and the confirmation is the control, not a courtesy: it names the conversation, how
many turns it has, and when they happened, and it states that everything in the conversation
becomes readable — file contents, command output, tool results, anything an agent pasted in. The
click that opens it mints nothing. **If the confirmation cannot read the conversation, it refuses
to publish** rather than offering a button beside "could not read" — a confirmation that cannot
say what becomes public is not one.

Minting returns a URL of the form `/s/<token>`. **That is the only time the token is ever
readable** — the database stores `sha256(token)`, so a lost URL cannot be recovered, only revoked
and re-minted.

**What the safety actually rests on, in order of how much each does:**

1. **The operator publishes explicitly**, one conversation at a time, behind the confirmation above.
2. **The credential-scrub gate** refuses any transcript ingested before `CREDENTIAL_SCRUB_CUTOFF_ISO`,
   at BOTH publish and render. Re-checking at render matters: the gate is a property of the
   transcript row, so a link minted while it passed stops serving if the row later does not.
3. **Revocation is real** — a `revoked_at` flip, no secret to rotate, effective on the next request.

**The scrub gate does NOT make publishing safe on its own, and the design does not pretend it
does.** It matches credential PATTERNS. It does nothing about PII, customer data, private file
contents, or anything else sensitive-but-unpatterned that an agent read into a transcript —
exactly the categories ADR-025 names as the reason the transcript archive bucket must stay
private, and the class through which live secrets reach transcripts. That is why
step 1 exists and why the confirmation says so in as many words: **read the conversation before
you publish it.**

**What a reader gets.** `/s/<token>` renders that one conversation read-only, with no cockpit
navigation, no mutation affordances, and no path to any other entity. It mounts as a SIBLING of
`AuthGate` and `App` (`src/cockpit/web/main.tsx`) rather than a route inside them, so a page whose
whole purpose is being readable without an account cannot have a sign-in screen rendered over it,
and never mounts SSE or widget polling that would `401` on every tick. It reads exactly one
endpoint and passes an EMPTY entity index — every link it could otherwise render points at a
cockpit route the reader has no session for.

**410 vs 404 is deliberate, and it is for the reader.** A revoked token answers `410 Gone` and
serves no content; an unknown token answers `404`. Someone holding a link that used to work needs
to know it was turned off rather than mistyped, and guessing a 256-bit token is not a threat model.
A transcript that stops passing the scrub gate answers `422`.

**The allow-list stays closed.** `isPublicPath` exempts exactly one new data route,
`/api/shares/public/`. Mint, list and revoke (`/api/shares`) stay gated like everything else —
publishing one conversation opens nothing else, which `conversation-shares.test.ts` pins by
asserting `/api/tasks` and `/api/shares` still `401` while a share is live.

**Never indexed.** The server sets `X-Robots-Tag: noindex, nofollow, noarchive` on both the share
page and its JSON, and the SPA shell carries the matching `<meta name="robots">` so it is in the
HTML a crawler receives before any JavaScript runs. The precedent is other products' shared chat links turning
up in search results. Note the limit: `noindex` is a request that well-behaved
crawlers honor. It is not access control — the token is.

**The inventory (`/shares`)** answers "what is readable by anyone with a link right now."
**Revoked shares stay listed**, dimmed and labeled with their revocation time, rather than
disappearing — confirming "I turned that off" is what an operator opens the page to do, and a row
that vanishes leaves them unable to. The header counts **live shares only**, and a revoked row
carries no revoke control. Last-access time is what makes the page an exposure readout rather than
a receipt: a link nobody has opened in months is a revocation candidate, and one opened after you
thought the reader was done is worth noticing.

Verification: `bun scripts/verify-conversation-share.ts [--url <base>] [--conversation <id>]` mints
a link, reads it with no session, revokes it, and asserts the `410`. Against a gated deployment it
additionally needs `--cookie` from a signed-in browser, since a passkey ceremony cannot be run
headlessly; against a local daemon it reads the bearer token from
`~/.local/state/minsky/cockpit-token` itself.

## Driven-session host and WS channel (Rung 2A)

`src/cockpit/driven-session-host.ts` is the SUPERVISOR: the drive record,
`DrivenSessionRegistry`, `driverGeneration`, restart/reconnect policy, and cost-row bookkeeping — running as a managed part of
the LOCAL cockpit daemon (never the Railway `isPublicDeployment` entrypoint —
see the Bind/auth section above). It does not itself spawn a process or parse
a wire protocol; it delegates to a `DriverTransport`
(`src/cockpit/driver-transport.ts`).

**Decision record ([ADR-047](adr-047-driver-transport-interface.md),
2026-09-02).** The Claude Code `DriverTransport`
implementation is `ClaudeStreamJsonTransport`
(`src/cockpit/claude-transport.ts` + `claude-transport-parsing.ts` +
`claude-cwd-preflight.ts`) — the **genuine `claude` binary**:

```
claude -p --input-format stream-json --output-format stream-json \
  --verbose --include-partial-messages [--dangerously-skip-permissions]
```

cwd set to the target workspace. Stdout is parsed defensively as
newline-delimited stream-json events (the upstream event schema is thin —
anthropics/claude-code#24594 / #24596) into a normalized
`DriverTransportEvent` stream the supervisor consumes without knowing the
wire shape behind it. The supervisor's `DrivenSessionRegistry` tracks each
spawned session — keyed by a spawn-time local id (used by the WS route,
addressable before the child's `init` event can possibly arrive) with the
harness `init` session id recorded as a secondary index once observed. The
genuine binary stays the Claude Code driver under subscription auth; an
Agent Client Protocol client (`AcpTransport`, `src/cockpit/acp-transport.ts`) is the second
implementation, for non-Claude harnesses and, for Claude Code, only under API-key auth.
A parity test (`src/cockpit/driven-session-transport-parity.test.ts`, fixture
under `src/cockpit/__fixtures__/`) replays a recorded stream-json session
through the post-split supervisor and diffs its WebSocket event sequence and
persisted-row-equivalent observer calls against a pre-split capture — the
split's behaviour-preservation evidence.

**Drive authentication.** This section supersedes the blanket refusal of
non-Claude subscriptions in [ADR-047 § Consequences](adr-047-driver-transport-interface.md).
Codex can use its own ChatGPT subscription over ACP. The restriction on
Claude subscriptions remains in force. Only the genuine Claude Code binary
can use a Claude subscription.

The local `POST /api/driven-session` route defaults to
Claude Code and subscription access. In Cockpit, use the arrow next to New
conversation in the navigation rail or on Agents to start with Codex, or search
for Codex in the command palette. In Task detail, choose Codex · ChatGPT in
the model menu. This choice applies to the new drive only. The usual click and
keyboard shortcut still use Claude Code.

For Codex through the local API, send
`{"harnessKind":"codex","authMode":"subscription"}`. Omit the Claude dispatch
model so Codex can use its own model settings. The host chooses the transport
for that harness and rejects an incompatible explicit choice.

| Harness           | Transport            | Subscription            | Explicit `api-key`       |
| ----------------- | -------------------- | ----------------------- | ------------------------ |
| `claude-code`     | `claude-stream-json` | Local Claude Code login | Configured Anthropic key |
| `codex`           | `acp`                | Local ChatGPT login     | Configured OpenAI key    |
| `claude-code-acp` | `acp`                | Refused under ADR-047   | Configured Anthropic key |

The child process does not inherit the service's own billing settings (`driveEnvironment` in
`src/cockpit/drive-auth.ts`): keys, gateway addresses and tokens, and the switches for
Bedrock, Vertex and Foundry. Under `api-key` it then gets one key, the configured
`ai.providers.<provider>.apiKey`. `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in the service's
environment supplies that key and wins over a config file. A subscription drive gets no key. A service that reaches Claude through one of those starts
drives with the local Claude Code login instead, or not at all.

The Cockpit service needs Bun on its PATH for Codex drives, including when
running from a native Minsky binary. Minsky looks for
`@agentclientprotocol/codex-acp` in its own source or bundle installation,
then on PATH. A PATH hit must resolve inside the running Minsky installation
or the service account’s Bun global package tree (`~/.bun/install/global`).
The native binary has no local dependency tree and uses only the latter.
Cockpit verifies the canonical adapter and matching CLI against both package
manifests before constructing the drive environment. For the adapter entry, the CLI
script, both manifests and the native Codex program, it checks the file and every folder up
to the installation root: the service account or root must own them, and neither the group
nor the public may write to them. Both billing modes use
the verified CLI through a private launcher. Only explicit API mode receives
the provider arguments. A candidate must be version 1.8.0 with a Codex CLI `^0.152.0`. One
that fails a check stops the launch, with a message for that check.
If neither package is present, Cockpit asks Bun to install
version 1.8.0 asynchronously in a private directory for that drive. Startup and
resume can therefore require registry access. The installer receives a clean
environment without provider credentials, uses a private cache and skips
lifecycle scripts. Before starting Codex in the workspace, Cockpit checks the
package identity and version and verifies that both executable paths stay in
the private directory. It launches the verified absolute entry with automatic
installation disabled and removes the package tree on failure or exit.
The adapter uses its bundled Codex client. On launch and resume, Codex supplies the model
and effort. The Codex option in Task detail selects the subscription and
does not pin a model.

The drive record stores `harness_kind`, `transport_id`, `auth_mode` and
`harness_conversation_id` (migration 0117). A resume uses the saved selection.
The Codex adapter checks the running client's authentication before opening the
conversation and before sending a prompt. Subscription access requires a verifiable
file-backed ChatGPT account. The adapter reports a login email and mode, but
no direct workspace ID. Cockpit requires agreement with the verified email
and account claim in the native sign-in, and with the account that was signed in
before launch. It compares identities, not file times, because Codex rewrites both
files itself: `auth.json` when it renews a token and `config.toml` when it first
opens a project. On resume it also requires the
original conversation's owner to match that account.
If verification fails, check `codex login status` and the
account that owns the conversation. A rejected subscription never retries on an API key.

For explicit OpenAI API access the adapter starts Codex with a process-local
[provider configuration](https://developers.openai.com/codex/config-reference/)
that reads the key from the child environment. The user's stored sign-in stays
unchanged. The adapter still sends permission requests through the normal ask path.

Endpoints (`src/cockpit/routes/driven-sessions.ts`, mounted only when
`!isPublicDeployment`):

| Path                              | Method | Purpose                                                                                        |
| --------------------------------- | ------ | ---------------------------------------------------------------------------------------------- |
| `/api/driven-session`             | POST   | Spawn a driven session; returns its local id, or `503` with the reason when Codex cannot start |
| `/api/driven-session/:id/stop`    | POST   | Graceful stop (close stdin, SIGTERM fallback)                                                  |
| `/api/driven-session`             | GET    | List app-started sessions (registry snapshot)                                                  |
| `/api/driven-session/turn-active` | GET    | "Is any session mid-turn" signal (below)                                                       |
| `/api/driven-session/:id/ws`      | WS     | Bidirectional event/input channel (below)                                                      |

**Turn-active signal.** `GET /api/driven-session/turn-active`
returns `{ active: boolean, activeSessionIds: string[] }` — a cheap,
in-memory scan of the registry. A Claude Code drive is mid-turn until its LATEST
observed event is a terminal `result`/`minsky_exit`. An ACP drive is mid-turn while
its conversation is being opened and while a sent message has not settled, however
the agent orders its other updates (a record with no live
session driver — any terminal status, or `reconnecting` — is never mid-turn). This
is the pre-restart gate the cockpit-tray watcher's backend-source watcher
(`cockpit-tray/src-tauri/src/watcher_backend.rs`) queries before a
hot-reload daemon restart: if a turn is active, the restart is deferred for
a bounded grace period (`TURN_ACTIVE_GRACE`, 60s, polled every
`TURN_ACTIVE_POLL_INTERVAL`, 5s) and then proceeds regardless — never
indefinitely, since a driven session can sit idle between turns for
hours-days. When a restart interrupts a drive, the host acquires the
resume lock and uses the saved transport. Claude Code uses `claude --resume`.
ACP uses `session/resume`. The host can send an interruption notice once
the conversation resumes. The query fails OPEN on any error/timeout so a broken
or slow signal endpoint never blocks the watcher's restart.

The WS channel (`src/cockpit/driven-session-ws.ts`) attaches to the
daemon's underlying `http.Server` `"upgrade"` event via the `ws` package
(`{ noServer: true }` + `wss.handleUpgrade`) — WS upgrades bypass Express's
request pipeline entirely, so this is a separate attach point wired from
`src/commands/cockpit/start-command.ts` rather than mounted on the Express
app. It replays buffered events on connect, streams new events live and
forwards user turns through the selected transport. Claude Code takes
stream-json messages on stdin. ACP accepts `session/prompt` requests.

A reopened Codex drive waits for authenticated `session/resume` before
replaying local history. Cockpit locates the active rollout by the saved
conversation ID and verifies the ID in the file. It projects and scrubs the
turns before sending a separate history frame to an open socket. Older
segments are not combined with the active file. Claude Code replay and
external attach still use the Claude transcript source.

Codex has 30 seconds to open or resume a conversation and to answer each sign-in
check. An adapter installation comes before that and before the resume lock. If a
resume fails, the socket receives the reason and the saved drive stays unchanged.
Reopening the drive tries again, also for a Codex drive that crashed while the
daemon kept running. Views that open during a resume wait for the same attempt. When
it succeeds, every other open view of the drive reconnects to the new process. A
resumed drive sends its saved history up to the resume, and later turns from its log.
A reply that fails ends its turn with a fixed reason. A message that arrives when the drive
has no process comes back to its page, which shows it as not sent. An unsupported saved provider
selection or a deleted workspace remains a terminal result.

Every upgrade is validated against the SAME bearer
token/cookie and Host allowlist the mutation-auth middleware enforces
(`isValidCockpitAuth`/`isHostAllowed`, shared, not reinvented) — an
unauthenticated or disallowed-Host upgrade never completes the handshake.

Permission posture is an explicit, logged parameter
(`bypassPermissions` | `default`; default `bypassPermissions` —
`--dangerously-skip-permissions`, since Rung 2A ships no permission-prompt
UI). If an org policy blocks that flag, the child exits immediately and the
host surfaces a readable `minsky_error`/`minsky_exit` event on the channel
rather than hanging.

Nested-scope note: the spawned `claude` child inherits the operator's MCP
config and may call back into Minsky MCP tools mid-turn. The cockpit daemon
and the Minsky MCP server are separate OS processes reached over
stdio/HTTP by the child — there is no in-process loop; a `tool_use`/
`tool_result` pair is just another pair of forwarded events to this host.

Out of scope for Rung 2A (deferred to later rungs): SPA rendering of the
channel (Rung 2B), launch-from-task UX (Rung 2C), cost readout (Rung 2D),
a raw PTY/xterm.js terminal view, and the cloud relay (Rung 3).

## Daemon lifecycle and tray

- `cockpit-tray/` — Tauri v2 menu bar app
- [ADR-014](adr-014-cockpit-daemon-lifecycle-ownership.md) — daemon lifecycle ownership (tray-app supervisor)
- Bundle auto-rebuild: the tray keeps the served production bundle fresh — a startup pre-flight rebuild (when `src/cockpit/web/**` is newer than `dist/`) plus a runtime filesystem watcher that rebuilds on source changes (excluding `dist`/`node_modules`/`.git`). A "Last build" line in the tray menu shows when the bundle last refreshed; build failures surface there (serving the prior bundle on a runtime failure, refusing to spawn when there is no bundle at all). All of it no-ops on a no-source install. See `cockpit-tray/README.md` § _Bundle auto-rebuild_.
- Backend auto-restart: the **server-side** complement to the bundle rebuild. The widget registry and route table load at process start, so when backend source (`src/cockpit/server.ts`, `widget-registry.ts`, `widgets/**`, `config.ts`, `types.ts`) changes, the running daemon is stale (new widgets return `Widget not found`) until it restarts. The daemon spawns from source (`bun run src/cli.ts`), so a plain process restart picks up backend changes with no build step. The tray (a) restarts an **adopted** daemon at startup if backend source is newer than the daemon's start time, and (b) watches the daemon's import closure — `src/**` plus each discovered `packages/*/src` (excluding `web/**`, which the rebuild path owns, and the test/fixture family) — and restarts the daemon on a debounced backend module change (`.ts`/`.mts`/`.cts`/`.json`). A "Daemon uptime" line shows how long the daemon has run + the source mtime it was started against, so operators can confirm currency at a glance; a crash-loop on restart (e.g. a syntax error) surfaces the stderr tail in the status line instead of a silent "stopped". Operators never need to manually `kill <pid>` or know that backend changes require a restart (caveat: restart/stop of an _adopted_ daemon depends on `lsof`/`ps` availability + a killable holder; otherwise the tray surfaces the conflict message rather than killing a foreign listener). All of it no-ops on a no-source install. See `cockpit-tray/README.md` § _Backend auto-restart_.
- Out-of-process memory ceiling: every poll, the supervisor reads each spawned child's **swap-inclusive** memory and SIGKILLs one over 2048 MB — the same threshold `DEFAULT_MEMORY_CEILING_MB` (`src/mcp/orphan-exit.ts`) gives the in-process watcher, differing only in who runs the check. That difference is the point: the in-process ceiling, the in-process watchers and the `SIGTERM` handlers are all timers or handlers ON the loop they police, and two `mcp start` processes have been measured at 48.2 GB and 32 GB with every one of them armed and none of them running (a 3s `sample` put all 2483 main-thread samples in one unbroken JS stack, zero `kevent` process-wide). **A process that has wedged its own event loop cannot be the thing that notices.** Mechanism: `footprint -f bytes -p <pid>` on macOS and `VmRSS + VmSwap` from `/proc/<pid>/status` on Linux — the same two interfaces `packages/shared/src/process-memory.ts` reaches, and for the reason it records: `task_info(TASK_VM_INFO)` cannot read another process without `task_for_pid` (root or the debugger entitlement), so a native binding is not an option for a supervisor measuring its child. SIGKILL rather than SIGTERM because the wedged child's `SIGTERM` handler is JS that never runs. Bound: one `POLL_INTERVAL` (5s). A kill the supervisor ordered is classified `ExitClass::CeilingKill` and respawned WITHOUT counting toward the restart throttle — a SIGKILLed process reports the same exit status as any other signalled death, so the supervisor's own record is the only thing that can tell them apart. **Covers supervised children only**; the stdio-proxy population is covered separately, and daemons spawned directly by Claude Desktop have no Minsky supervisor at all.
- Not handled yet: repointing Claude Code at the shared HTTP MCP has not been evaluated.

### Port recovery: displacing a wedged incumbent

When `cockpit start` cannot bind, it classifies the port holder
(`src/cockpit/port-recovery.ts`). A holder matching **this workspace's** recorded pid+port is a
`recognized-zombie`; a holder that does not — including another workspace's cockpit — is
`unrecognized` and is never terminated.

A recognized holder is not refused outright: refusal would be the wrong default, because every
known daemon-wedge mechanism leaves the process **alive and still holding the port**, so a refusal
would turn any wedge into an outage lasting until a human intervened.

The guard probes before deciding, mirroring the predicate ADR-014's supervisor already uses
(`daemon_core.rs`'s `is_ours`). **Displacement requires a positive finding that nothing answered;
every other outcome preserves the incumbent:**

| Probe result at `GET /api/health`                                                 | Outcome                 |
| --------------------------------------------------------------------------------- | ----------------------- |
| Answers with `service: "minsky-cockpit"` — **at any status, including 503**       | preserve                |
| Answers without a `service`, or with a different one                              | preserve (fail-closed)  |
| Nothing answers, but the holder's start time contradicts the recorded `startedAt` | preserve (recycled pid) |
| Nothing answers, start time corroborates                                          | **displace**, then bind |

A **503 preserves deliberately**: the daemon answers 503 while persistence is unhealthy
and the pool recycle self-heals it, so reading a degraded answer as absence would kill a live
process for correctly reporting a problem.

The probe targets the host the bind was **attempted** on, and tries both loopback families for a
wildcard or `localhost` bind. `localhost` alone is not safe here: `findPortHolder` identifies the
holder with `lsof -i tcp@localhost`, chosen because it reaches both families, so it can
name a holder that a single-family probe never reaches — and that miss reads as absence, on the
branch that kills.

`--force` remains the operator override and is now meaningful in both directions: it displaces even
a preserving disposition. It is **not** needed to clear a silent incumbent.

Every port-conflict OUTCOME emits a `cockpit.port_displaced` system event (not displacements only), discriminated by the payload's `outcome` field: `"displaced"` carries the
displaced pid, command, port, and whether `--force` was used, and is emitted after the replacement
binds, because the guard runs before this process has any persistence provider; `"refused"` records
a refusal to displace (either a preserved answering incumbent or an unattributable holder) and
`"displacement-failed"` a kill whose re-bind then failed — both emitted BEFORE the refusing exit,
awaited with a 5s bound, since a fire-and-forget dies with the process. The refusal rows exist
because a preserved-incumbent refusal loop would otherwise record nothing while a stale build
serves. It is the first daemon-lifecycle event type in that enum; every other
type is agent-triggered, so a quiet window in `system_events` means "nobody was working", not
"nothing happened to the daemon". Authoritative payload shapes:
`packages/domain/src/storage/schemas/system-events-schema.ts`.

## Cross-references

- `src/cockpit/CLAUDE.md` — design vocabulary, engineering standards, IA posture (auto-loaded)
- Daemon security hardening (loopback bind default, bearer-token auth, CSP, no-CORS
  policy — see "Bind, auth, and CSP posture" above); `src/cockpit/auth.ts`, `src/cockpit/csp.ts`
- Rung 2A driven-session host + WS channel (see "Driven-session host
  and WS channel" above); REQUIRES the bearer token;
  `src/cockpit/driven-session-host.ts`, `src/cockpit/driven-session-ws.ts`,
  `src/cockpit/routes/driven-sessions.ts`
- The `DriverTransport` split (ADR-047); `src/cockpit/driver-transport.ts`
  (interface), `src/cockpit/claude-transport.ts` + `claude-transport-parsing.ts` +
  `claude-cwd-preflight.ts` (the Claude stream-json implementation)
- Rung 3 cloud→local relay channel; owns its own distinct auth surface, out of scope here
- Memory `Cockpit stack and design/engineering bundle` — durable cross-cutting reference
- Guard vocabulary: "hook" names the Claude Code
  registration mechanics only; "interlock" is the domain noun used here and in
  UI copy; "weld" survives only as a verb ("welding an interlock"). See
  `src/cockpit/CLAUDE.md` §Vocabulary. The `/plant/interlock-history` route
  redirects into `/interceptors`; the plant board's drill-down link still says
  "interlock history".
