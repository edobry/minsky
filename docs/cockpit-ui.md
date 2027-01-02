# Cockpit UI — operator guide

Operator-facing reference for Cockpit's web surfaces. The architecture reference
(widget contract, VSM placement, subsystem map) lives in
[`docs/architecture/cockpit.md`](architecture/cockpit.md); this guide documents
what each surface is for and how to read it.

## The rail

The persistent left navigation spine. Top to bottom: the New
conversation action, the pinned Attention digest, the workstream spine
(Workstreams / Digest), then the Browse entity entry points, with Settings and
the build identity in the footer.

Below the `md` breakpoint (768px) the rail is replaced by a slim top bar and a
hamburger-triggered drawer carrying the same nav. The drawer is always
full-width — the collapse below applies to the desktop rail only.

### Collapsing it

The rail collapses from 240px to a 56px **icon rail**, to give a wide-canvas
surface — the conversation film view above all, also the plant board and the
task graph — back ~184px of content width.

- **Toggle:** the panel icon at the right of the rail header (its only remaining
  control once collapsed, so the collapsed state is always self-reversing).
- **Shortcut:** `⌘B`. Suppressed while focus is in a text field, so it never
  fires out from under you mid-compose.
- **Collapsed, you keep:** every destination, as a centered icon whose tooltip
  and accessible name are still its label; the Attention digest's pending count;
  the New conversation action; Settings; and any failed-launch error.
- **Collapsed, you lose** (all restored by expanding): the wordmark's home link,
  the project filter, and the footer's build-identity sha. Note the project
  filter in particular — if you have scoped the cockpit to one project, that
  scope is still in force but is not visible in a collapsed rail.
- **Persistence:** stored per browser origin in `localStorage`, so it survives
  navigation and reload. If storage is unavailable the preference simply becomes
  session-ephemeral and the rail opens expanded.

### The project filter

A single Postgres can hold rows from several projects (ADR-021). When the rail
knows 2+ projects, a "Filter by project" dropdown appears at the top of the
rail (below the wordmark, above the New conversation action), letting you
view one project's data at a time, or "All projects" (the default). The
selection persists across navigation and reload (`localStorage`, matching the
rail-collapse preference above), and every scoped widget/page on every route
re-fetches under the new filter.

Renders nothing for a single-project deployment — there is nothing to filter,
so the control would be pure noise.

**Per-option triage summary.** Each option in the open dropdown carries a
muted one-line summary — e.g. "40 need you · 3 working" for a project with
pending asks and active agents, or "clear" for a project with neither — so
"which project needs me" is answerable at the point of choosing, without
switching into that project first. The "All projects" option shows the
cross-project aggregate. If a project's summary fails to load, the option
reads "status unavailable" — never a fabricated "clear" — so an outage never
reads as a healthy project. The summary line is a snapshot fetched while the
dropdown is open; it does not change what the closed dropdown or the
underlying filter behavior look like.

### Keyboard shortcuts

| Chord            | Does                                  |
| ---------------- | ------------------------------------- |
| `⌘K` / `Ctrl+K`  | Open the command palette              |
| `⌘B`             | Collapse / expand the rail            |
| `⌘⇧O`            | Start a new conversation              |
| `⌘⇧[` / `⌘⇧]`    | Previous / next tab, in strip order   |
| `⌃Tab` / `⌃⇧Tab` | Previous / next tab, in recency order |
| `⌘W`             | Close the tab you are looking at      |
| `⌘⇧W`            | Close the cockpit window              |

The first five yield to text entry. The tab-cycling chords are reserved by
browsers for their own tab switching, so they fire only inside the cockpit tray
window and are simply inert in a browser tab.

`⌘W` / `⌘⇧W` are tray-window only for a different reason: they are entries in
the Window menu, so a browser tab keeps browser behavior (`⌘W` closes the
browser tab). In the tray, `⌘W` closes the active entity tab — the browser
mapping, which is why window-close moved to `⌘⇧W`. On a list page or the
dashboard there is no tab in view, so `⌘W` does nothing rather than closing the
window out from under your working set.

## The side peek

Clicking an entity reference — an `mt#NNNN` in prose, an ask, a memory, a
changeset, anywhere one is rendered — opens that entity in a **side pane over the
current page** instead of navigating to it. The page behind stays exactly where
it was: same scroll position, same loaded data, same URL path. Closing the pane
costs one Esc and returns you to what you were reading, with nothing left behind.

**"A reference" includes the ones an agent typed.** Whether the cockpit recognized
a bare `mt#NNNN` in the text, or the agent wrote the link itself as
`[mem#NNN](minsky://memory/…)`, the same click peeks. Memory and task links inside stored
conversations therefore behave the same as the identical reference on a memory or task
page, since that is the form agents are told to emit.

Peeking deliberately does **not** open a tab. The tab strip records where you have
NAVIGATED; a peek is the path that does not navigate, which is the whole reason it
is cheap.

| Gesture                        | Does                                                      |
| ------------------------------ | --------------------------------------------------------- |
| Click a reference              | Peek it — **replacing** whatever pane is already open     |
| `⇧`-click a reference          | **Hold** the current pane; the next click opens beside it |
| `⌘`/`Ctrl`-click, middle-click | Promote: open as a full page (and therefore as a tab)     |
| Click anywhere off the peek    | Close **every** open pane at once                         |
| `Esc`                          | Close the newest pane (repeat to unwind held panes)       |
| Browser Back                   | Close the newest pane                                     |
| Header pin control             | Hold this pane, same as `⇧`-click                         |
| Header ↗ control              | Open this pane's entity as a full page                    |
| Drag the peek's left edge      | Resize the peek; the width is remembered                  |
| Double-click that edge, `Home` | Forget your width and go back to the default              |

**Holding is how you compare two things.** By default one pane is open at a time
and each click reuses it, so reading down a conversation never accumulates panes.
When you want to keep something on screen while you look at the next thing, hold
it — and because every extra pane costs a deliberate gesture, there is no cap and
nothing is ever evicted or buried behind something else.

**Clicking away closes the whole peek; `Esc` takes it apart one pane at a time.**
Those are deliberately different, because they answer different intentions: a
click on the page behind means you are done peeking and want the page back, while
`Esc` is how you dismantle a held pair a pane at a time. "Away" means away from
the peek as a whole — clicking one pane never closes the pane beside it, and
clicking an entity reference opens that entity rather than closing anything, so
neither reading a held pair nor walking from one entity to the next can dismiss
the assembly out from under you. Tabbing into the page behind is not a dismissal
either; only a click is — and neither is dragging the peek's own edge to resize it.

**How wide the peek gets is yours.** Drag the seam along its left edge, or focus
it and use the arrow keys (`⇧` for bigger steps); the width you land on is
remembered for next time. Double-click the seam, or press `Home`, to forget it and
go back to the default. Two bounds you cannot drag past: the peek never gets so
narrow that it stops being readable, and it never takes so much of the window that
the page behind loses its majority — the second one tightens as you hold more
panes, since the whole row has to fit. If you want a full-width view of something,
that is what the header's ↗ control is for.

**A peek is addressable and disposable.** The open panes live in the URL as a
`?peek=` parameter, so copying the link, sharing it, or reloading brings the same
panes back. Nothing is persisted anywhere else: navigate away from the page you
peeked FROM and the whole assembly is gone.

Every routable entity type renders a real pane body (asks, sessions, conversations and
interceptors included). The convention that holds: a peek renders the same component the entity's full page
renders, never a separate compact copy that could quietly drift out of agreement
with it.

### The pane is a glance column, not a narrow page

Same component, different render context — and the pane supplies the context:

- **The pane owns the gutters.** `SheetBody` and `SheetHeader` carry matching
  horizontal padding, so no body has to remember to pad itself and none of them
  can disagree about where the column's left edge is.
- **The title and body scroll independently.** The title wraps up to six lines
  or a quarter of the window height, whichever is smaller. Only a title that
  overflows joins the Tab order. Swipe on it or press `Tab` to focus it and use
  the arrow keys to scroll. Hold, Open as page and Close stay visible.
  `SheetBody` provides the body’s single scrolling area. Content inside it
  should never add a nested scrollbar.
- **The pane is the frame.** A body drops its card border and background tint
  here — a second frame drawn a gutter's width inside the first reads as a
  mistake, and the pane already says where the content begins and ends.
- **Width is proportional below ~924px.** The pane is 26rem wherever there is
  room, and yields to 45% of the viewport below that, so the page behind keeps
  the majority column at every window size. A peek that takes two-thirds of a
  narrow window has defeated its own purpose.

Bodies find out which context they are in from their `WidgetVariant`: `peek`
rather than `page-body`. `page-body` means "inside a route wrapper", and every
route that uses it supplies padding and a measure the pane does not — composing it
in a pane renders a page-density layout with the page removed from around it.

The geometry is verified in a real browser by
`scripts/verify-peek-pane-layout.ts`, because none of it can be asserted under
happy-dom (no layout engine — every measurement reads 0).

## Home (`/`)

**Needs you** lists pending Asks. Open a request to answer it. Its primary
action, priority, age and deadline help you decide where to start. When the
Ask carries `homeResolutionPath: workspace` in metadata and names a parent or
cited session, the primary action is **Check workspace first**. If that path
is set and no session is named, Home shows **Workspace visit required**
instead of a reply action. When it carries `homeResolutionPath: inline`, the
ordinary reply control applies (for example **Write a reply**). Without that
metadata, Home does not infer a requirement from the wording. If a request
names a workspace shown on Home, its activity appears inside the request.
Tapping that card still opens the Ask. When the Ask cites a workspace as
evidence and the path is not inline, **Inspect workspace** opens that cite
separately from answering. Home shows the requester's instructions beside
the reply action. Use **Read full instructions** to expand a long question in
place. A repeated title appears once. Missing instructions show **Workspace
requirement unknown**. If the request came from another workspace, **Open
parent workspace** opens it without answering the Ask.
Above ten requests, open a group to see its
filtered list. With a project selected, the link to pending Asks elsewhere
clears the filter.

**With agents** counts working, idle and recently stale workspaces. Open a
row to inspect that workspace. **Stale** means the last signal is old.
The work may still be running. Stale workspaces leave this overview after
24 hours. Use **All agents** for the full list, including conversations,
drives and groups of subagents.

Read a track from 90 minutes ago on the left to now on the right. Each
vertical mark is an event linked to that workspace. The text gives the
number of matching events and the age of the latest one. **Activity or
creation** gives the age of the workspace’s last activity record. When
there is no such record, the service supplies the workspace creation time
instead. That value never draws a mark on the track. Neither reading
measures how much work is finished.

Home samples the latest 100 events across the current view. When that cap
is reached, the track covers only the sampled span, not the full 90 minutes,
so unsampled time is not drawn as silence. Under a project filter the
history is partial. Only events linked to a task in that project qualify, so
an event linked only to the workspace drops out. **No matching events**
means none in that sample. **Activity unavailable** means the feed could
not be read.

On phones the decisions come first. Main goals and service health below
the overview can still need attention when the Ask queue is empty.

## Plant Board (`/plant`)

A single whole-system view: all of Minsky on one board, laid out on the VSM
five-organ skeleton in a process-engineering (P&ID) visual language. Reached via
the **Plant** entry in the cockpit rail, or directly at `/plant`.

The `/agents` fleet table defaults to **needs-me-first** ordering:
rows needing the operator — an open bound ask, or a non-terminal PR
on a recently-active lane — rank above working/idle/done, with recency only
within a band; the liveness dot and the needs-me badge are two independent
status channels, and the absence of a badge is the calm state. An explicit
`?ag_sort=` URL param still selects any other ordering.

Its purpose is comprehension and observability-in-the-felt-sense: see the system's
structure, watch it breathe, and build an intuitive model of its rhythms over time
(the design rationale covers the living plant, four timescales and the honest-motion law).

### Reviewer bot status dot

The reviewer bot's dot comes from the reviewer widget's health probe, polled every 15 s by the
board. **Healthy** and **unhealthy** reflect `health.ok`. **Unknown** means the widget
could not be read (request failure, degraded widget, malformed response), which is different from
the reviewer being unreachable.

An unhealthy reading from any of these turns the board header to degraded: the MCP server,
embeddings, Postgres, the reviewer bot and the ops daemon. The ops daemon counts as unhealthy
whenever the Services page's Ops card shows anything other than healthy. An unknown reading does
not degrade the header, and neither do credentials. The header itself reads unknown when the
Cockpit's own API cannot be reached.

### The organs

- **S1 · Operations** — the process line: TASKS → READY → SESSIONS → AGENTS → PR →
  REVIEW → DONE, with the CHANGES_REQUESTED recirculation arc.
- **S2 · Coordination** — interlock valves (◇) on the S1 pipe (the derived hook fleet;
  "hook" names the Claude Code registration mechanics, "interlock" the domain
  noun — see `src/cockpit/CLAUDE.md` §Vocabulary).
  The fleet's derived count is a badge on the DONE valve — see
  [Slow-clock topology + interlock history](#slow-clock-topology--interlock-history) below.
- **S3 · Management + 3★** — instrument gauges, each drawn with its real alarm setpoint.
- **S4 · Future** — backlog feed tank + deploy loop.
- **S5 · Identity** — rules/decision-defaults canopy and the operator node.
- **Attention seam** — the pink channel coupling the system to the operator
  (ask ↑ / decision ↓).
- **Learning loop** — failure → retrospective → memory → rule → welded interlock.

### Idle-honesty gestures

The board only moves when something is genuinely happening. Three motions exist,
all CSS-driven and all gated by `prefers-reduced-motion` (a reduced-motion user
sees a fully static board):

- **3★ scan sweep** — slow audit sweep across the S1 line (`vsm-scan`, a CSS
  `stroke-dashoffset` animation — deliberately **not** SVG SMIL, so reduced-motion
  disables it).
- **Tank breath** — slow level oscillation on the tanks (`vsm-breath`).
- **Ask pulse** — the seam circle pulses while an ask is pending (`vsm-ask-pulse`).

No motion is ever decorative: a calm system reads calm. (The honest-motion law: motion appears only when something genuinely happens.)

### What's real in v1

This is the v1 slice. Exactly **one** level is wired to live data: the
**READY tank** count, fetched from `/api/tasks`. Every other level/gauge is a
clearly-marked placeholder (`—`).

- **v2** wires the fast-clock dot-motion from the `system_events` log
  so entities visibly move on real transitions.
- **v3** adds the time-scrubber and the phone vital-signs form factor.

### Slow-clock topology + interlock history

The board's SLOW timescale ("plant grows valves") is real: the S2 valve
inventory and the Learning Loop's interlock count are derived from the live
guard-hook registry (`.claude/hooks/` / `.minsky/hooks/`), not a hardcoded
constant.

- **S2 valve count badge** — the plant keeps its 4 fixed positional valves
  (one per hook would be unreadable at the real hook count, currently
  ~48); the DONE valve instead shows a small **`N interlocks`** badge with
  the derived total. Before the first slow-clock sweep completes, the badge
  is honestly absent rather than showing a fabricated zero.
- **Interlock history** (part of `/interceptors`; reached
  via the Learning Loop node's "interlock history →" link, which now lands on the
  catalog, and per-entry on `/interceptors/:name`) — for every derived interlock:
  its **install date** (from `git log`, oldest add-commit per hook file),
  a **commit link** to GitHub, and — where derivable — the **originating
  `retrospective.fired` event** that produced it. Retrospective
  correlation is two-tier: an exact match on the task ref parsed from the
  install commit's subject (`type(mt#N): ...`), falling back to the nearest
  preceding retrospective within a 14-day window. Neither match renders
  "unknown" — never a guessed link.
- **Cadence** — derivation (a bounded `git log` read + a DB query) runs
  server-side at cockpit boot and on an hourly-class sweep; the widget never
  spawns git or queries the DB per request. A new hook merged to main
  appears on the board within one such refresh.

### Tokens

The seven VSM organ colors are cockpit-local OKLCH tokens (`--vsm-s1` … `--vsm-learn`)
defined in `src/cockpit/web/index.css` and documented in
[`docs/brand-system.md`](brand-system.md) §2. They follow the brand system's
semantic-token discipline — no raw hex on the surface.

## Calibration reviews (`/interceptors`)

Activity and costs cover the period shown on the page. The review count covers
all calibration logs declared for this project, including logs with no matching
catalog entry. A single interceptor can have several logs. The number of reviews
due can therefore differ from the number of rows you see.

Expand the excluded logs warning to see which counts are missing. Cockpit leaves
a log out of the review count if the file is missing, unreadable, contains data
but no valid records, or has unreadable review history. If only some logs can be
checked, the count covers those logs. If none can be checked, the count is
unavailable. A readable empty log really has zero records.

Open an interceptor to see its logs. **Records** counts the observations in the
current log. **New** counts records since the last review. **Counted as injected**
uses the review command's convention, which includes records with no recorded
suppression outcome. The figure alone cannot tell you how many messages a
person saw.

When review history cannot be read, the current total can still be known. If
the log is shorter than at the last review, for example after rotation, the old
review position is beyond the end of the file. Review is due, but neither count
since that review can be calculated. Opening the page leaves the review position
unchanged.

## Agents / unified run list (`/agents`)

The Agents page merges every kind of active work into one list — Minsky workspace
sessions, standalone harness conversations, and collapsed subagent/unattributed
groups — instead of separate pages per kind (the "unified run list"). Each row
carries a **Kind** badge, and the control bar's **Kind** dropdown filters to one:

| Kind badge       | Row represents                                                                                                                                                                                                                                                                                            | Click behavior                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Agent**        | A dispatched Minsky workspace session (`kind: "dispatched-agent"`).                                                                                                                                                                                                                                       | Opens the workspace detail route.                                                                                                                                 |
| **Conversation** | A standalone harness conversation with no workspace link and no spawn parent (`kind: "principal-conversation"`) — e.g. the operator's own chat.                                                                                                                                                           | Opens the conversation route.                                                                                                                                     |
| **Subagent**     | One or more subagent conversations collapsed under a parent that isn't in the current view (`kind: "subagent-group"`). Synthetic — not a real entity.                                                                                                                                                     | Not a link; expands to reveal the nested conversations, each of which links individually.                                                                         |
| **Drivable**     | An app-started driven session — the input-capable surface at `/driven/:id`.                                                                                                                                                                                                                               | Opens the drive view.                                                                                                                                             |
| **Unattributed** | The collapsed aggregate of every NULL-project-attribution conversation (and NULL-attributed subagent whose out-of-view parent can't be resolved) under a **specific** project filter. Synthetic — not a real entity, and only ever appears when `?project=` names one project rather than "All projects". | Not a link; expands to reveal the individual unattributed conversations, each of which links individually — same collapsed-container shape as **Subagent** above. |

**Why "Unattributed" exists:** `agent_transcripts.project_id` is resolved
best-effort at ingest and is nullable by design, so a specific project filter's
window query includes every NULL-attribution conversation alongside the filtered
project's own rows (never silently hiding one whose attribution failed to
resolve). Rendering each as its own peer row floods a narrow filter — live-measured
at a 45:2 ratio against one project's own activity — so they collapse into this
one row instead. Full mechanism: `src/cockpit/widgets/run-merge.ts`'s module
header ("Collapsed rendering under a narrow filter").

## Services (`/services`)

Home lists only services with a verified healthy reading. **Checking** means
the first reading is still pending. **Unavailable** means Home could not verify
the current reading, even if the last check succeeded. Neither means the
service is down. An explicit alarm expands the status card. If the card lacks
the data it needs, the **Alarm** link still opens the service.

On Home, **Reviewer** opens `/reviewer`. Other service names link to their
cards at `/services#<widget-id>`. The `details →` link opens **Services**,
also available in the rail and command palette (Cmd-K, "Services").

**Services** shows all five cards, including healthy ones. The Ops card lists
each background loop, whether it is enabled, whether it can write (`execute`)
or only log its plan (`dry-run`), its interval, its last run and the number of
failures since the daemon started.

Above the cards, Services shows the Mac’s most recent completed sleep since
boot. The start time appears in your local time zone. The duration comes from
the macOS kernel’s sleep and wake times. It describes the host and does not
establish how long any one service was unavailable.

- **No Mac sleep recorded since boot** means the kernel returned an empty
  sleep and wake record.
- **Host sleep data unavailable** means the host does not support the reading
  or Cockpit could not get a valid pair of times. The Mac may still have slept.

These services are single instances shared by every project, so the page shows
instance-wide status whatever project filter is active, and says so while a
specific project is selected. Credentials and the cockpit's own system info stay
on `/settings`.

## Answering asks (`/asks`)

The pending count tells you how many open questions need your answer in the selected
project. Two decisions about one task count separately. Routine notices and automated
reviews stay out of the inbox. You can still look them up by ID or query their state.
An urgent incident or a request explicitly handed to you remains visible.

Expand a new decision or permission request to read **Why you** and **Why now**.
The first explains which choice belongs to you. The second identifies what will change
when you answer. Older questions may lack these explanations. The person responsible
for the work checks that it still needs your answer. The asks supervisor handles
questions with no clear owner or conflicting evidence.

Choose an option in the inbox or open the ask to write your reply. Select **Add note**
to give the requester context. Enter starts a new line in the note. **Remove note**
keeps your answer. Choose **Send** when both are ready. A suggested response has the
same note field before you confirm it. Credential and app access panels let you
add a note to a decline. Keep passwords and keys out of notes.

Each note follows the question and the chosen option in this tab. Switching between
options keeps their drafts separate. Erasing a written reply discards the associated
note. A failed send leaves the draft available to retry. To read the result, open
the ask or expand its row in **Resolved**. The saved note appears with the recorded
answer. It can explain the limits of permission and cannot grant permission itself.

## Messages (`/messages`)

Open **Messages** from the navigation rail to see sends and receipts in the
selected project's transcripts. This read-only feed uses records already
imported on this machine. It never opens a socket or intercepts a message.

The feed starts with the latest 50 rows. Use **Show 50 older rows** (or the
remaining count) for the next batch, or **Show all** to display everything
returned for this project. **Show latest 50** returns to the short list.
The counts and matching use the full result even when older rows are hidden.

### Reading the network

Open **Messages → Network** to see conversations linked by matched receipts.
**Feed** is the default. Return to it to see both rows or investigate traffic
outside the map. Switching views preserves the selected project.

Each circle represents a conversation. Activity determines its size. An arrow
runs from the sending conversation to the receiving one and grows thicker with
the count in that direction. One paired send and receipt count as **one**
message. Repeated deliveries count separately. A two-way pair has traffic in
both directions, which by itself says nothing about replies or work completed.

The date picker uses the **UTC date of the receipt**. A send just before
midnight can appear on the following day. Choose **All receipt dates** to
include undated receipts. The counts outside the map cover the entire feed even
when a day is selected. Unmatched, ambiguous, incomplete and same-conversation
records stay out of the graph. Native Codex and Antigravity routes are outside
this feed.

Select a circle or search the directory by name or ID. The contact list breaks
down sent and received counts by sender kind. **Unknown kind** means the feed
could not identify a sender type. **Agent (uncertain)** means the feed called
a sender an agent but recorded an address that could belong to a Desktop chat.
The map keeps the reported conversation IDs in both cases. A name is a label
observed on a receipt and does not authenticate the sender.

Choose a contact to narrow the evidence to that pair. **See matching receipts**
jumps to timestamps, sender kinds, message text and links to both conversations.
**All conversations** returns to the directory with your search intact.

### Reading a row

A **Sent** row records a `SendMessage` call. A **Received** row records a
delivery, either on a regular turn or in a command queued while the receiver
was busy. A matched exchange links both conversations. Its two rows count as
one matched receipt.

The sender label describes the address the receiving chat recorded.

- **Chat peer** means a Claude Desktop chat address (`local_` followed by a
  UUID) or a Unix socket address.
- **Agent** means a worker name within a conversation.
- **Sender type unknown** means the address format was unrecognized.

These labels are unverified. A sender address, process ID or message ID alone
cannot establish who sent a message or match it to a send.

### How messages are counted

A queued receipt can appear again as a regular turn. Copies within the same
receiving chat from the same sender count once when they share a record or
message ID and their text agrees. The feed prefers a readable regular record.
It keeps separate messages with conflicting text or without a shared ID.

Matching requires the exact text and a recorded delivery time between the
start of the sending turn and five minutes after it ended. Each recorded
copy's time can supply evidence. If more than one send or receipt fits, the
feed says **ambiguous** and leaves the counterpart open.

**No delivery record found** means that the feed found no matching receipt.
The receiver may be outside the imported transcripts. A held, refused or
expired message may also leave only a send. The difference between sent and
received counts cannot tell you how many messages failed.

### Coverage limits, stated on the page

- Only local, imported transcripts are visible. Recent messages may still be
  waiting for import. Incoming records require a conversation indexed by a
  regular peer turn or a queued peer record.
- Coverage counts missing transcript lines and unreadable senders separately
  for regular turns and queued records, per receiving conversation. A copy
  in one chat cannot fill a gap in another. These counts can appear even in
  an empty feed.
- The sender lookup reads the newest 500 indexed send records before filtering
  by project. A notice appears when the scan reaches that limit. **Show all**
  reveals the full returned feed within that limit.
- The page counts indexed turns where the transcript has no send. It cannot
  count sends absent from the index entirely.

## Driven sessions (`/driven/:id`)

Cockpit starts a drive on the local daemon using your signed-in Claude Code
or Codex client. Your conversation opens at `/driven/:id`. This feature is
unavailable on the public deployment.

### Launching

- **New conversation** in the navigation rail or on **Agents** starts Claude
  Code in the daemon's repository. The shortcut **⌘⇧O** does the same.
  Use the adjacent arrow and choose **Codex** to use your ChatGPT subscription.
  You can also open the command palette with **⌘K** and choose
  **New conversation with Codex**.
- **Task detail** shows a launch action when the task's status allows it.
  For example, a ready task offers **Start session**. Launching reuses or
  creates the task's workspace and runs the client in that clone. Existing
  workspace and drive links keep their destinations.
  The model menu next to the launch button defaults to Sonnet. For Claude Code it offers Sonnet,
  Opus, Haiku and Fable from `packages/domain/src/ai/dispatch-models.ts`.
  Cockpit passes the full Claude model name to `--model`.
  Choose **Codex · ChatGPT** to let Codex select its model. **Plan in session**
  sends the planning command as soon as the conversation opens.
- The choice applies to this drive. On reopen, Cockpit uses the saved
  provider and billing mode. Check the label above the conversation. If
  Cockpit cannot verify your subscription, check the local client sign-in
  and the original account. Cockpit does not retry with a paid API key.
- Drives ignore gateway and cloud settings in the Cockpit service's environment:
  `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`,
  `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_FOUNDRY`. They would change who bills the
  drive.
- A subscription drive never uses an API key, also when the service's environment has one.
  A drive with explicit API access uses the configured key of its provider. `OPENAI_API_KEY` or
  `ANTHROPIC_API_KEY` in the service's environment supplies that key and wins over a config file.
- **Permissions** are separate from billing. Claude Code starts with
  `bypassPermissions` by default, so it can act without interactive approval.
  A scratch drive works directly in the daemon's repository. Codex keeps its
  own approval settings. Cockpit routes Codex permission requests to Asks and
  refuses them if the ask store is unavailable.
- **Codex sign-in** requires Bun on the Cockpit service PATH and a private
  file-based ChatGPT sign-in. An installed adapter must be
  `@agentclientprotocol/codex-acp` 1.8.0 with a Codex CLI `^0.152.0`, in Minsky’s own
  dependencies or the service account’s Bun global installation. The service account must own
  those files, and no other account may have write access to them. Another project’s package
  cannot be used. The refusal says which of these is not met.
  When the service has no installed Codex adapter, starting or reopening a drive requires package registry access. Cockpit
  prepares the pinned adapter privately without provider credentials.
  Cockpit compares the login reported by Codex
  with the verified email and workspace in that sign-in. On reopen it also
  checks the saved conversation's owner. A token that Codex renews by itself does
  not interrupt the drive. If another account or workspace signs in while the drive
  is running, the next message is refused and the drive stops. Sign in to the original
  account and reload the page to resume. If that fails, correct the reported cause
  and reload again.
- **A failed reply** shows its reason next to the drive's status. The drive stays
  open, so you can send the message again.
- **MCP tools** — Claude Code receives the `minsky`
  MCP server via `--mcp-config` plus `--strict-mcp-config`, so the
  agent has the `mcp__minsky__*` toolset rather than shelling out to the CLI.
  This is required because the child's working directory is a workspace clone,
  and Claude Code resolves MCP servers per-project: the operator's `.mcp.json`
  lives in the main checkout and is gitignored, so a clone inherits none of it.
  `--strict-mcp-config` keeps the surface from varying with whichever claude.ai
  connectors and plugins the operator happens to have configured. Each session
  costs one additional `minsky mcp start` process (~57 MB RSS); if concurrent driven sessions routinely exceed ~4, revisit
  against the hosted-HTTP server option.
- **Which servers** — For Claude Code, `cockpit.drivenSession.mcpServers` selects the
  set, resolved by name against the operator's `.mcp.json` in the **daemon's**
  checkout (not the session clone, which never has one) and copied verbatim.
  Default `["minsky", "github"]`; override with
  `MINSKY_COCKPIT_DRIVEN_SESSION_MCP_SERVERS` (comma-separated). `minsky` is
  always present and always synthesized — it must point at the running build and
  this session's repo path, so an inherited entry of the same name never shadows
  it.

  Two exclusions are deliberate. **`supabase` is resolvable but not a default**:
  Claude Code drives default to `bypassPermissions` and can run from a phone
  unattended, and that server carries `execute_sql` / `apply_migration` against
  the production project — adding it is an explicit operator decision.
  **Remote/OAuth servers are refused outright**, with a log line naming the
  server: a headless `claude -p` child cannot complete an OAuth flow (vendor-documented at
  code.claude.com/docs/en/mcp), and because `-p` waits for pending servers before
  the first turn, emitting one would cost up to `MCP_TIMEOUT` — 30s by default —
  of dead latency on **every** spawn while still delivering no tools. Notion is
  the motivating case, and an auth path a headless child can use is not available yet.

  Verify a real spawn with
  `bun scripts/verify-driven-session-mcp-config.ts <workspace> <daemon-checkout>`,
  which probes a tool from every provisioned server rather than assuming a
  declared server is a reachable one.

### Claude only while it replies (trial)

`minsky config set cockpit.drivenSession.processPerReply true`, then restart the Cockpit. From then
on a Claude chat started on the Cockpit's page has a process only during a reply:

- A reply runs on when the Cockpit restarts or crashes. The page shows all of it once the server is
  back. If the Mac restarts or Claude itself crashes, the page says that the reply was cut off.
- An idle chat uses no memory. The first words of a reply come about 0.8 s later than otherwise.
- **Stop** ends the reply and the commands it runs, and the chat goes on. With no reply running, it
  does nothing.
- A message sent during a reply goes into that reply. If it cannot, it is marked as kept and goes out
  next. A message that a stopped reply had not taken in is marked as not sent.

A chat keeps the way it was started with, also when the switch changes. Codex chats, Telegram, and
the threads on tasks and asks are not part of the trial.

The input, the output and the messages of the last reply are in `~/.local/state/minsky/drives/`,
readable only by you. They are replaced by the next reply. 24 hours after the last one the chat's
folder is removed, at the latest when a Cockpit next runs. The chat itself stays and goes on with the
next message. Claude Code's own conversation files are separate and stay.

One Cockpit runs all these chats: the first one that uses the state folder. Any other says "Another
Cockpit runs this chat" on their pages, refuses to stop them, and starts new chats the usual way. When
the first one has ended, another takes the chats over within 30 seconds, with their replies and
messages. Which one it is stands in `drives/.owner-<number>`, as pid and start time. Cockpits that
share the state folder must also share the database.

Every 30 seconds the Cockpit looks into the folders for unfinished work, and logs what became of each
such chat in the line `replies picked up`. A chat that cannot be opened is tried five times. Then its
page says why, and the sweep `claude replies` counts as failed in `/api/sweeps`. After 24 hours it is
tried once more. What it had not finished is removed only if the database answers that the chat does
not exist, or if it can never be opened, for example because its workspace is gone. A chat whose
folder cannot be read costs no other chat anything.

Check it with `bun scripts/verify-claude-per-reply.ts`, or with the real Claude with `--live`.

### Reopening a drive

If a drive never connects and retries run out, its tab shows an error and stays
open for this visit. Cockpit leaves it out of the tabs it restores on reload.
Opening the drive URL directly still tries to connect, including when you reload
that URL. Once the drive starts successfully, Cockpit clears the marker and
saves the tab again.

### Reading the run list

Driven sessions appear in the unified `/agents` run list alongside observe-only
rows. What the marker carries is **controllability** — whether the cockpit can
send this conversation a turn — and it is labeled **Drivable** (amber):

- A standalone **Drivable**-badged row is an app-started session; opening it
  goes to the drive view (`/driven/:id`).
- A workspace (**Agent**) row with a small **Drive** chip has an app-started
  session bound to it — the chip links to the drive view; the row itself still
  opens the workspace detail page.
- iTerm/externally-started sessions never get the marker; they are readable but
  not yet controllable.

**Vocabulary.** The words "driven" and "observed" no longer appear in
user-facing copy anywhere in the cockpit. They named an implementation
distinction, not one the operator has any use for: the same conversation moves
between those states over its life. The surfaced vocabulary is "drive view" (the
input-capable surface) and "drivable" (a conversation the cockpit can currently
send a turn to). Route strings, identifiers and code comments keep the old
names — only user-facing copy follows the surfaced vocabulary.

### Check the task and its owner before replying

The conversation header links to the task and the selected workspace.
The provider and conversation ID link to the conversation you are reading.
That can be different from the conversation that owns the task.

**Owner** says **This conversation** when you are reading the owner's
history. From a related conversation, follow the owner's name to read
that history. If Cockpit cannot verify the destination, it shows the
claim without a link. **Claimed · owner unknown** means the task has
a claim but no verified owner. **Unclaimed** requires an explicit empty
claim. **Unavailable** means Cockpit cannot establish the answer.

In a workspace with several conversations, the URL keeps the selected
conversation. Follow the owner link and use Back to return to that
selection and any linked turn. Opening a link never claims the task,
starts a drive or sends a message.

### The conversation route accepts both id spaces

`/conversation/:id` is the read surface for every conversation, whichever
pipeline delivered it, and it accepts **either** id:

- a harness **conversation uuid**, or
- a session driver's spawn-time **local id** — a permanently valid alias, resolved
  internally rather than redirected, so stored links keep working.

Resolution is a lookup against the registry snapshot (`GET /api/driven-session`),
never a guess from the id's shape: a default local id is minted as
`randomUUID()`, so it is uuid-shaped and indistinguishable from a conversation
id by inspection, while an entity-thread local id is not uuid-shaped at all.

Before the harness `init` frame a session driver has **no** conversation id — there
is nothing to resolve the local id INTO — so the route renders a first-class
"starting" state rather than a 404, and advances on its own when the frame
arrives. A session driver that reached a terminal status without ever linking says so
instead of starting forever.

**The route is read-only.** No composer, send path, or session driver channel is
reachable on it — it never opens the driven WebSocket at all. Controllability
lives on `/driven/:id`. Mounting a composer on this route is not built yet, and it would need the
same presence-based refusal as attach (`POST /api/driven-session/attach`), because a second writer on
a conversation's transcript silently forks its history.

### Runs of agent actions fold behind one line

A stretch of **three or more consecutive machinery turns** between two things
the agent said renders as a single dim summary line rather than as N rows:

```
▸ 1m · thought, ran 2 shell commands, called minsky tasks_spec_patch, 4 reads
```

Click anywhere on the line to expand it into the individual rows; click again to
collapse. Expansion is **two-stage** — the fold opens to the per-call rows, and
each of those still has its own payload disclosure beneath it. The
rows are genuinely absent while collapsed, not hidden with CSS, which is where
the density comes from.

**Nothing is ever lost.** Expanding a fold yields every action it stood for, in
order. The summary is a view, never a replacement for the record.

**What never folds**, so it cannot hide inside a calm-looking line:

- anything the agent or the operator _said_ — prose and user turns
- any call that **errored** or was interrupted. A failure SPLITS the run around
  it: summary, open error row, summary
- **spawn dispatches** — the violet badge is structure you orient by
- compaction boundaries, and harness retry turns
- `WebSearch`, `WebFetch` and `Skill` calls, which keep their own row
- runs of one or two turns, where a fold would cost more than it saves

**Mutating calls are always named.** The summary names every tool that CHANGED
something (`tasks_spec_patch`, `session_commit`) and reduces read-only calls to
a count. A tool the classifier does not recognise is named too, rather than
assumed harmless. Classification comes from `packages/shared/src/tool-effect.ts`.
This is deliberately unlike the Claude Code terminal, which renders
`called minsky` and drops which tool ran — fine when you are watching your own
agent live, wrong for someone auditing a run afterwards.

**Deep links open the fold they land in.** A turn address or film-moment link
that targets a call inside a collapsed run arrives with that run already open
and the row marked.

**Expand all / Collapse all** act on folds as well as on individual calls. Fold
state is per-view only — nothing is remembered between visits, so a historical
conversation reads the same on any day.

### Opening a subagent from the Film tab

Select a spawn node to open its inspector. When the film has a link to the
child conversation, the stage and event ribbon show the subagent kind with a
distinguishing suffix. **Open child conversation** goes straight to that
conversation. When the child link is unavailable, the node shows the subagent
kind and the inspector says there is no Cockpit page for that target.

### A subagent conversation opens with its dispatch brief

A conversation dispatched by another agent begins with the brief that agent
wrote. It renders as its own block — labelled **dispatch brief** on a violet
rail matching the spawn-lineage colour, never under the operator's own label,
because the parent AGENT composed it. The header carries the task, the
workspace session, a `read-only` badge when the dispatch declared that intent,
and an ascent link back to the exact `Agent` call that dispatched it. Generated
tooling boilerplate is folded; Minsky's own prompt watermarks are stripped.

**It is pinned above the thread, because it would otherwise be unreachable.**
The brief is turn 0, and the thread is FETCHED a page at a time
from the tail — so on any conversation longer than one page turn 0 has not been
fetched at all, and it would sit several `load earlier turns` clicks away. The server
sends it alongside the first page as a separate head block and the view renders
it above the start boundary, so reading top-down gives the assignment, then what
is still unfetched, then the turns.

Consequences worth knowing when reading a conversation:

- **The boundary count does not change.** `N earlier turns not loaded` still
  counts real unfetched history; the brief is additive and is not one of them.
- **The brief appears exactly once.** Page back far enough to fetch turn 0 and
  the pinned copy stands down, because the real turn is now in the thread.
- **No brief, no affordance.** A root conversation — or a subagent dispatched
  before dispatch stamps existed — renders with no
  empty container above the thread.

### Identity registration and deeplinks

App-started sessions register their workspace↔conversation identity **at spawn
time**: when the child's `system/init` event yields its harness session id, the
daemon writes a `driven_spawn` row (confidence 1.0) into `minsky_session_links`
(plus the `agent_transcripts` stub row the FK requires). The workspace detail
page therefore resolves the live conversation with no cwd-matching heuristics.
`minsky://session/<workspace-id>` deeplinks keep routing to `/agents/:id` (the
`minsky://` URI type set is pinned by ADR-022 stage 1); a banner on that page
links through to the drive view when a driven session is bound.

### Cost & usage (`/agents/cost`)

Every turn's terminal `result` event (per-turn `total_cost_usd`, token counts,
cache-creation/cache-read tokens, per-model `modelUsage` mix, duration) is
captured in the daemon host's event path and persisted to Postgres
(`driven_session_cost`, one row per turn — reuses the reviewer-service
cost-tracking shape where sensible). The `/agents/cost`
page (linked from the Agents page header) reads the `driven-session-cost`
widget's rollup: a global aggregate (total spend at API rates, token totals, a
daily/monthly spend projection at the observed cadence) plus a per-session
breakdown table.

**Billing-premise note:** the Agent SDK / `claude -p`
billing split is paused — headless usage draws from the operator's
subscription at $0 marginal cost. These numbers are the API-RATE EQUIVALENT
the stream's own `result` events report — consumption/rate observability and
re-application readiness, not a live dollar bill.

## Proposals (`/proposals`)

The operator-facing half of the EngProd toil-miner's curation gate (RFC Notion
`3ac937f0-3cb4-816e-8af7-e5380f10a24b`, Phase 1). The miner mines recurring
tool-call patterns from agent transcripts and files a TODO task tagged
`engprod-proposal` per surviving cluster; this surface is where an
operator reviews and disposes of those proposals. The tag is what keeps a
pending proposal out of `tasks_available`: it makes the task's computed
autonomy class `principal-gated` (`docs/autonomy-class.md`).

### Recovery after an interrupted filing

The native Minsky backend commits the task, spec and proposal ledger entry
together. The miner records the run summary later. If that summary is missing,
a matching ledger entry still protects the proposal from repeat analysis on
retry. If the transaction rolled back, the next attempt may repeat analysis.
External task backends write the ledger separately and can leave an untracked
task after an interruption.

For older proposals, compare the cluster signature in the task spec with the
ledger's `cluster_signature` and `filed_task_id`. If the task has no matching
entry, check earlier rejections and later proposals for that signature before
reconciling the task manually. A later proposal can be legitimate after the
frequency doubles. The miner does not automatically repair or delete old tasks.

### Reviewing proposals

Proposals are grouped by the mining run that produced them, each with its
evidence block (tool sequence, occurrence frequency, distinct sessions,
chain length) and rank within the run (by mined score, descending). Every
run — even one that filed zero proposals — shows its own counters (turns
scanned, clusters found, clusters sent to the LLM stage, suppressed
breakdown, LLM errors), so an operator can tell a healthy quiet run ("nothing
found this run") apart from one that errored.

- **Accept** swaps the task's `engprod-proposal` tag for `engprod-accepted`
  (status untouched) and records `accepted` in the ledger. The task is now an
  ordinary agent-filed TODO — `pull-only` under the computed class — and
  routable.
- **Reject** requires a free-text reason, closes the task (`-> CLOSED`), and
  records `rejected` + the reason in the ledger — the ledger's re-surface
  threshold reads this verdict to decide whether the same recurring pattern
  is allowed to be re-proposed later (only once its observed frequency at
  least doubles).

A proposal's disposition is derived from its task's status and tags, the
same table the ledger's own reconciliation uses (`decideReconciliation`):
CLOSED → rejected; `engprod-accepted`, or a status past TODO (someone planned
it outside this page) → accepted; otherwise pending.

Both actions write the task row and the ledger's verdict in a single
database transaction — the ledger is the miner's only persistent memory of
past decisions, so a task update that lands without its matching ledger
write would let a rejected cluster silently reappear on the next mining run.

A proposal whose evidence predates every recorded mining run (an
interrupted/untracked tick — no `engprod_miner_runs` row survived) renders
under a distinct "No matching run record" heading rather than being
attributed to the wrong run.

## Operator endpoints

### `GET /api/engprod/proposals`

Read-only (no auth beyond the standard loopback/token gate — see
`docs/architecture/cockpit.md`'s auth posture). Returns
`{ runs: EngprodRunSummary[], proposals: EngprodProposalRow[] }`: every task
tagged `engprod-proposal` or `engprod-accepted` (any status — an
already-actioned proposal still renders, showing its final disposition),
each row carrying its `tags`, plus the most recent mining runs.
Grouping-by-run, ranking and disposition are derived client-side
(`src/cockpit/web/lib/engprod-proposals.ts`).

### `POST /api/engprod/proposals/:taskId/accept`

Mutation (bearer/cookie auth, same as every other cockpit mutation
endpoint). No body. `404` if the task doesn't exist, `400` if it carries
neither proposal tag, `409` if it is no longer pending (already accepted or
CLOSED — the error names which), `500` if no matching ledger row exists (a
hard failure — the task write is rolled back rather than left to diverge
from the ledger). On success: `{ ok: true, taskId, status, tags }` with the
`engprod-proposal` tag replaced by `engprod-accepted` and the status
unchanged.

### `POST /api/engprod/proposals/:taskId/reject`

Mutation, same auth and guard sequence as accept. Body: `{ "reason":
"<non-empty free text>" }` — `400` if `reason` is missing, non-string, or
empty/whitespace-only. On success: `{ ok: true, taskId, status: "CLOSED" }`.

### `POST /api/driven-session`

Spawn a driven session (mutation — bearer/cookie auth). Body shapes, all
optional and `taskId`/`cwd` mutually exclusive (400 when both are present):

| Body                    | Behavior                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `{ "taskId": "mt#N" }`  | Task-bound: bind-or-create the task's workspace, spawn with cwd = the workspace directory. |
| `{ "cwd": "/abs/dir" }` | Explicit-directory launch (the original shape).                                            |
| `{}`                    | Scratch: cwd defaults to the daemon's own working directory; no task binding.              |

Any shape accepts `permissionMode` (`bypassPermissions` or `default`). Claude Code
uses subscription access by default. For Codex, include
`{"harnessKind":"codex","authMode":"subscription"}` and omit `model`.
Explicit API access requires `authMode: "api-key"` and the matching configured key.
See [drive authentication](architecture/cockpit.md) for supported combinations.

For Claude Code, `model` accepts a dispatch-model id from
`packages/domain/src/ai/dispatch-models.ts`: `"sonnet"` \| `"opus"` \| `"haiku"` \|
`"fable"`. When present it is resolved to a full model name (for example `"opus"` to
`claude-opus-5-6`) and passed as the spawned binary's `--model` argument; an unrecognized id
is rejected with `400` rather than silently falling back to the default. Omit it to inherit
the CLI's own default model.
Returns `201` with `{ sessionId, harnessSessionId, harnessKind, authMode, cwd, taskId,
minskySessionId, permissionMode, status, pid, startedAt, exitCode, argv }` —
`sessionId` is the spawn-time local id that addresses `/driven/:id` and the
per-session WebSocket. A Codex drive that cannot start returns `503` with `{ error }`, which
names the cause. Correct it and send the request again. A Claude Code drive that cannot start
still returns `201`, with `status: "unrecoverable"`. Companions: `POST /api/driven-session/:id/stop`
(graceful stop; for a chat of the trial above it ends the reply and not the chat, and answers `500`
if that failed and `409` if another Cockpit runs the chat), `GET /api/driven-session` (registry snapshot, same row
shape), and `GET /api/driven-session/turn-active` (cheap "is any
session mid-turn" signal consumed by the cockpit-tray watcher's pre-restart
gate; see `docs/architecture/cockpit.md`'s Operator endpoints table for
detail).

### `POST /api/driven-session/attach`

Attach a session driver to a conversation Minsky did **not** spawn — one the
operator started in their own terminal. Body: `{ "conversationId":
"<uuid>" }`. Mutation, same auth as the spawn route above.

Unlike the spawn route, this does not create a conversation; it puts an input
channel on an existing one, resolved from its on-disk transcript under
`~/.claude/projects/**`. On success the session behaves like any other driven
session — same row shape, same WebSocket, same cost/link recording.

| Status | Meaning                                                                                |
| ------ | -------------------------------------------------------------------------------------- |
| `201`  | Attached. Body is the same session summary the spawn route returns.                    |
| `409`  | **Refused** — a writer holds (or may hold) the conversation. See below.                |
| `423`  | Another _cockpit_ session driver won the advisory lock. A retry may succeed.           |
| `404`  | No on-disk transcript for that id, or one with no recoverable cwd.                     |
| `400`  | Missing, empty, or syntactically impossible `conversationId` (rejected with zero I/O). |

**Why attach can be refused.** `claude --resume` has no multi-writer safety:
two processes resuming one conversation both succeed and both append to the
same transcript, recording the same `parentUuid` — a silent history fork with
no error surface. So the cockpit refuses unless the conversation is
demonstrably idle. Liveness comes from the hook-fed presence signal
(`GET /api/conversation/:id/presence`):

| Presence      | Attach | Rationale                                                         |
| ------------- | ------ | ----------------------------------------------------------------- |
| `IDLE`        | admit  | The designed case.                                                |
| `ENDED`       | admit  | Observed `SessionEnd`; nothing holds the file.                    |
| `LIVE`        | refuse | A writer is mid-turn.                                             |
| `NEEDS_INPUT` | refuse | A writer is attached and waiting on a human.                      |
| `STALLED`     | refuse | Last seen mid-work, since quiet — a wedged writer still holds it. |
| `UNKNOWN`     | refuse | No telemetry is not evidence of idleness.                         |

A `409` body carries `{ refused: true, presence, reason, message }`, where
`message` is operator-facing prose explaining the risk — render it rather than
the reason code. `reason` is one of `live-writer`, `awaiting-human`, `possibly-wedged`,
`live-elsewhere`, `roster-unknown`, `own-chat` (a chat of the Cockpit has it and cannot be opened) or
`no-telemetry`. A presence store that is unreachable refuses
as `no-telemetry` rather than admitting.

**History replay:** the drive channel replays an attached conversation's on-disk history,
so the pane opens with its prior turns rather than empty.

### Memory curation worklists

`/memories` leads with five **worklists**. Each is a count whose
click navigates the table to exactly that population, where the write actions below
are available — so they are queue heads for curation, not statistics.

| Worklist   | Predicate                                           | URL                                 |
| ---------- | --------------------------------------------------- | ----------------------------------- |
| Untagged   | `cardinality(tags) = 0`                             | `?mem_f_untagged=true`              |
| Never read | `last_accessed_at IS NULL`                          | `?mem_f_neverAccessed=true`         |
| Cold       | `last_accessed_at IS NOT NULL AND < now() - N days` | `?mem_f_cold=true&mem_f_coldDays=N` |
| Duplicates | grouped by `md5(content)` — a page VIEW, read-only  | `?mem_view=duplicates`              |
| Superseded | `superseded_by IS NOT NULL`                         | `?mem_f_onlySuperseded=true`        |

**"Cold", not "stale", and the distinction is load-bearing.** `MemoryListFilter.unreadOrCold` is
`last_accessed_at IS NULL **OR** older than N` — a union that SUBSUMES never-read, so it cannot
render the two as separate lists. At its own 90-day default it returned 252
rows against never-read's 251 when measured, because exactly one record in the corpus had been read but not
within 90 days; built on it, two of the five worklists would have been the same list with
near-identical counts. `cold` is therefore a separate, disjoint filter. Separately, "stale"
already means something else here — `staleness.ts` emits `⚠️ POSSIBLY OBSOLETE` for a memory whose
_tracking task_ shipped. The cohort chip is therefore labelled "Cold" and the field is named
`unreadOrCold` (not `stale`), so the word means one thing in this
codebase. Legacy `?mem_f_stale=true` links still filter and still light the chip: the old name is
kept as a READ-ONLY alias at every layer that reads it (the page's cohort check, the list widget's
filter state, the cockpit query parser, and the `memory.list` tool's `--stale` /
`--staleness-days` params). Nothing writes it any more.

The **Cold** default of 14 days is grounded in the measured read distribution, not chosen round:
of 1,093 ever-read records, 805 were read within 7 days and 152 more within 14, after which the
tail collapses (112 / 18 / 6).

**Duplicates surfaces and never acts.** The dedup key decision and the cleanup are not settled yet, so
the view exposes no destructive control and links out. Its content-only `md5(content)` key also
catches renamed copies, which is why it reports a different population than a
`(name, content)` key — that difference is an input to the dedup-key decision.

A **growth panel** below the worklists shows creations per week over 8 weeks, split
handoff/retrospective/other, leading with the handoff share.

**Search mode overrides every filter.** When the toolbar's search box is non-empty the table
queries `memories-search`, which applies no `mem_f_*` filter at all. Clicking a worklist or a
cohort chip therefore clears the search first, and neither highlights while a search is active.

### Memory curation write actions

`/memories` and `/memory/:id` offer row-level and bulk write actions — edit
tags, edit name/description, supersede, and hard delete (the widget transport is
`GET`-only, so these go through dedicated mutation routes). Every mutation routes through the shared command registry
(`memory.update` / `memory.supersede` / `memory.delete`), never
`MemoryService` directly, per ADR-004: the command layer is where
`checkDerivation`, `validateAssociations` (ADR-012's closed association-type
vocabulary), and the `tracksTask` auto-derivation actually run, and a route
calling the service would silently skip all of them.

#### `PATCH /api/memories/:id`

Mutation (same auth gate as every other cockpit mutation endpoint — see
`docs/architecture/cockpit.md`'s auth posture). Body: any of `name`,
`description`, `tags` (string array), `associations`
(`Record<string, string[]>`). An unknown field, or a wrong-typed value for
one of these, returns `400` without reaching the command layer. `404` if the
memory does not exist. A non-empty `associations` value under a key outside
ADR-012's vocabulary is rejected `400` by the command layer itself (the
message names ADR-012 — this is the check that only exists because the route
goes through the command layer rather than the bare service). On success:
`{ record: MemoryRecord }`.

#### `POST /api/memories/:id/supersede`

Mutation. Body: `type`, `name`, `description`, `content`, `scope` (all
required non-empty strings; `type`/`scope` must be a valid enum value) plus
optional `projectId`, `tags`, `confidence`, `reason`. `400` on a
missing/invalid required field or an unknown field. `404` if the old memory
does not exist. On success: `{ old: MemoryRecord, replacement: MemoryRecord }`
— the old row's `supersededBy` points at the replacement's id.

**Actor attribution is server-ascribed, never caller-supplied.**
`sourceAgentId`/`sourceSessionId` are not accepted in the request body at
all — a request that includes either is rejected `400` as an unknown field —
and every replacement record's `sourceAgentId` is unconditionally set
server-side to the fixed `COCKPIT_OPERATOR_SOURCE_AGENT_ID` constant.

### `POST /api/asks/:id/resolve`

Cockpit reads the answer from `payload` and accepts an optional plain-text `note`
beside it. A note needs a separate choice or written reply. Blank notes are omitted.
The server records the responder as `operator` and sets `answeredVia` to
`cockpit-local` or `cockpit-remote` from the request channel. Only the structured
answer participates in the approval check. Read `response.note` for context and
observe any limits before acting.

After saving the answer, Cockpit acknowledges it without waiting for notifications.
The winning request attempts an `ask.answered` activity event with the saved Ask ID,
responder and channel. When the Ask identifies a filing conversation, Cockpit also
attempts a [requester wake](background-polling.md). Either delivery can fail independently.
The saved answer remains available. A notification failure is no reason to submit it again.
The requester still needs its original receipt to claim a blocking answer.

#### `DELETE /api/memories/:id`

Mutation. Hard delete — the row is removed and the memory's embedding row is
best-effort removed from `memories_embeddings`. **There is no undo, and
unlike tasks (`deleted_task_ids`) memory has no short-id tombstone table** —
once a `mem#N` record is deleted, that short id can be reissued to a
different, unrelated future record. The cockpit's delete-confirmation dialog
states both consequences before the operator confirms. On success:
`{ deleted: true, id }`.

#### `POST /api/memories/bulk/retag` · `POST /api/memories/bulk/delete`

Mutation. Both follow `operational-safety-dry-run-first`: body
`{ "ids": string[], "execute"?: boolean }` (retag also takes
`"tags": string[]`). `execute` defaults to `false` (preview) — the response
lists exactly which records would change (id, current state, new state) with
no write performed. Pass `execute: true` to apply. A selection larger than
10 records (`BULK_RECORD_CAP`) is refused `400` regardless of `execute`,
naming the `operational-safety-dry-run-first` discipline rather than
silently truncating the selection.

### `GET /api/health`

The cockpit daemon exposes a lightweight health endpoint at
`GET http://localhost:3737/api/health`. Useful for scripts, uptime monitors, and
the tray app's health poll:

```json
{
  "status": "ok",
  "db": "ok"
}
```

The `db` field tracks the persistence-layer state:

| Value           | Meaning                                                                                                                                                                                                                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"ok"`          | DB connection is healthy; all persistence-backed widgets and endpoints work.                                                                                                                                                                                                                          |
| `"degraded"`    | At least one DB init attempt failed (circuit breaker tripped, connection timeout, etc.). The daemon stays up and serves the UI; widgets that need DB fall back gracefully. A background retry loop is running — see `docs/persistence-configuration.md §Cockpit daemon: circuit-breaker degradation`. |
| `"unreachable"` | No connection attempt has been made yet (initial state at boot, or after a singleton reset).                                                                                                                                                                                                          |

When `db` is `"degraded"` the daemon **does not restart** — it continues serving the
UI and re-attempts the DB connection every 30 s in the background. The tray app's
health indicator reflects the `db` field in addition to overall HTTP reachability.

#### Slowed-down launch jobs

macOS holds a launch job, and everything it starts, at a low priority unless its launch entry
sets `ProcessType` to `Interactive`. The `launchJobs` field says which running Minsky jobs are
held back:

```json
{
  "launchJobs": {
    "state": "slowed",
    "slowed": ["com.example.minsky-job"],
    "checkedAt": "2026-01-01T12:00:00.000Z"
  }
}
```

| `state`            | Meaning                                                                |
| ------------------ | ---------------------------------------------------------------------- |
| `"ok"`             | Every running Minsky job was read and none is slowed down.             |
| `"slowed"`         | The jobs named in `slowed` run at a low priority.                      |
| `"not-checked"`    | There is no verdict yet, or a job could not be read. Not a clean bill. |
| `"not-applicable"` | The system is not macOS.                                               |

The check runs when the endpoint is read and the last one is more than a minute old, so a
response carries the previous reading. It does not change `status`: a restart by the same
launch entry would get the same priority.

While `state` is `"slowed"`, every page of the Cockpit shows a warning that names the jobs. To
fix one, set `ProcessType` to `Interactive` in its launch entry and load the entry again
(`launchctl bootout`, then `launchctl bootstrap`). Restarting the job is not enough, because
launchd keeps the settings the entry was loaded with.

## Cross-references

- Plant Board design: the living plant, four timescales, the honest-motion law; v1 slice, v2 motion,
  v3 scrubber/phone (the §Plant Board surface)
- Slow-clock topology auto-derivation + interlock history (§Slow-clock topology + interlock history)
- Guard vocabulary: "hook" = registration mechanics, "interlock" = domain noun, "weld" = verb only;
  "weld" does not appear in route names
- Harness-host ladder: driven-session host, drive view, task-bound launch, cost/usage readout (the
  §Driven sessions surface)
- The rail: persistent spine, mobile drawer, desktop collapse (the §The rail surface)
- Agents unified run list, project-scoped filtering, the NULL-attribution collapse (the §Agents /
  unified run list surface)
- Cross-session peer messages, sends and deliveries correlated, with selectable receiver rows (the §Messages surface); driving a
  conversation through the same socket is a separate concern
- Memory curation write path (retag / edit / supersede / delete), routed through the shared command
  registry per ADR-004 (the §Memory curation surface)
- [`docs/architecture/cockpit.md`](architecture/cockpit.md) — cockpit architecture reference
- [`docs/brand-system.md`](brand-system.md) — tokens, motion budget, `prefers-reduced-motion`
