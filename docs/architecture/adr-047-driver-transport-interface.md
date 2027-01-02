# ADR-047: The cockpit's driver is a transport behind an interface; Minsky owns the supervisor and the substrate

## Status

**Accepted** — 2026-09-02. Decided by the principal at the close of the session/conversation
investigation, on a concise overview of the architectural shift ("Okay, sounds good. Let's go."),
after the recommendation had been corrected against the program's standing seam (see §Context).
Strategic half: the dated amendment at the top of the conversation-first drive RFC (Notion
`3a5937f0-3cb4-814c-990f-c1e3174b33e0`).

## Decision (read this first)

**The cockpit is a harness-agnostic supervisor with a pluggable driver transport, and Minsky's
semantics live only in the substrate.** Three layers, each with an owner:

1. **Substrate — own, unchanged in role.** Tasks, workspaces, conversations, the adoption series
   (ADR-044), attention, succession (ADR-046), provenance, transcript ingest. The only place
   Minsky semantics live.
2. **Supervisor — own, slimmed.** The cockpit daemon keeps the drive record, driver generations,
   the advisory lock, restart policy and cost rows. It gains one input: Claude Code's per-process
   roster under `~/.claude/sessions/`, consulted before attaching, so a conversation another
   process holds is refused or, for a held terminal conversation, driven only through
   its holder. It does **not** replicate the vendor supervisor's exit
   handoff of in-flight subagents and shell jobs; the drive RFC's interruption notice on resume
   remains the substitute.
3. **Driver transport — buy where the seam allows.** A `DriverTransport` interface with two
   implementations:
   - **`claude-stream-json`** — the existing genuine-binary pipe (`claude -p --input-format
stream-json --output-format stream-json`, `src/cockpit/driven-session-host.ts`). This stays
     the Claude Code driver under subscription auth. It is moved behind the interface, not
     rewritten.
   - **`acp`** — an Agent Client Protocol client (JSON-RPC 2.0 over stdio to an ACP agent
     subprocess; protocol v2 session methods `session/new`, `session/resume`, `session/close`,
     `prompt`, `cancel`, `session/update` notifications, permission requests surfaced as asks).
     Adopted first for non-Claude harnesses — Codex CLI, Gemini CLI, OpenCode, OpenHands all ship
     ACP agents — and for Claude Code **only** under API-key auth or an approval the principal
     obtains.

The drive record carries the harness kind, the transport id, the harness's own conversation id,
and a per-drive auth mode, `subscription` or `api-key`. The adoption table (ADR-044)
is unchanged.

## Context

**The vendor's native supervisor.** Claude Code agent view (v2.1.196 → 2.1.258, August 2026) ships a native
supervisor: a job with a short id under `~/.claude/jobs/<id>/`, a worker process the daemon stops
after an hour idle and restarts on crash or update, exit handoff of in-flight subagents and shell
jobs to the next process, roster-based refusal of held conversations, and reply-from-outside
through agent view. That is the object the driven-session host implements by
hand: job ≙ drive record, worker generation ≙ `driverGeneration`, conversation ≙ conversation.
The survey (Notion `3cf937f0-3cb4-8167-9a32-fec433c55e94`, §Prior art and §Profiles)
found that nobody publishes a supervisor that joins the daemon model to the transcript model, that
nobody ships the substrate layer, and that one cross-harness driver standard has real adoption:
the Agent Client Protocol (39 listed agents; clients in Zed, JetBrains, VS Code, Emacs, Neovim).

**The seam, which bounds the buy.** The Rung 2 specification and the driven-session host
specification carry the program's load-bearing constraint from the harness-host ladder RFC
(`372937f0-3cb4-8142-b3e3-c7238d3b51ba`), quoted from the Rung 2 specification's Summary:

> Constraint (load-bearing): drive the genuine binary, NOT the Agent SDK. Genuine binary + user's
> own creds + user's own machine is the permitted seam; the Agent SDK with OAuth is the prohibited
> path.

The official ACP Claude adapter, `agentclientprotocol/claude-agent-acp`, is built on the Agent
SDK (its README: "This tool implements an ACP agent by using the official Claude Agent SDK"; its
`src/acp-agent.ts` spawns the CLI headlessly via `pathToClaudeCodeExecutable`, passes
`settingSources: ["user", "project", "local"]`, and passes `CLAUDE_CODE_OAUTH_TOKEN` through). The
Agent SDK documentation (`code.claude.com/docs/en/agent-sdk/overview`) states:

> Unless previously approved, Anthropic does not allow third party developers to offer claude.ai
> login or rate limits for their products, including agents built on the Claude Agent SDK. Use
> the API key authentication methods described in the Quickstart instead.

Zed's documentation says its Claude Agent authenticates "with an API key or with Claude Code
where supported", so approvals exist. The constraint is therefore a policy fact, not a code
fact: the adapter would run under a subscription login; the program does not permit it. The
billing condition the Rung 2 specification records (headless `claude -p` "still draw[s] from your
subscription's usage limits") was not re-verified for this decision; it does not change the seam
either way.

**Why ACP is not the Claude Code transport.** The ACP Claude adapter is not the first transport,
because of the seam recorded in the Rung 2 and driven-session host specifications: Claude Code
keeps the genuine pipe; ACP enters through the other harnesses and API-key mode. The customer-
facing question — keep the seam, seek approval, or defer — is a vendor commitment and is parked
with the principal as an open decision.

## Clarification (2026-12-16): what "the prohibited path" covers

The constraint quoted above calls "the Agent SDK with OAuth" the prohibited path. Read against
Anthropic's current wording, that prohibition binds Minsky as a product offered to other people. It
is not a statement about the genuine binary under its owner's own sign-in.

Claude Code's legal and compliance page (`code.claude.com/docs/en/legal-and-compliance`) says, under "Authentication and credential use":

> Developers building products or services that interact with Claude's capabilities, including
> those using the Agent SDK, should use API key authentication through Claude Console or a
> supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai
> login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan
> credentials on behalf of their users.

and, two paragraphs later:

> Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their
> own Claude subscription

The same page says advertised plan limits "assume ordinary, individual usage of Claude Code and the
Agent SDK".

What follows for this record:

- A Minsky build distributed to customers must not sign them in with Claude.ai credentials through
  the Agent SDK, and must not route their requests through plan credentials. That is the prohibited
  path, unchanged.
- An operator running the unmodified `claude` binary on their own machine under their own
  subscription is the permitted seam. This is the same seam the constraint already names.
- The PR reviewer's Claude provider uses that seam: in subscription mode it spawns `claude -p` under
  the operator's own sign-in, one run at a time (`services/reviewer/src/claude-cli-provider.ts`). It
  does not use the Agent SDK and does not call the Messages API with a plan token.
- An unattended reviewer is automated use of a personal plan. Whether a given volume still counts as
  "ordinary, individual usage" is Anthropic's judgment, not something this record settles.

## Amendment (2026-12-31): a third transport, on trial

**A Claude chat can have its process only while it replies.** Eugene chose this as a trial behind a
switch that is off by default (ask#16446). The status of this record is unchanged, and whether it
becomes the standard way is his decision after the trial.

- With the switch on, a restart or crash of the Cockpit no longer cuts off a reply of such a chat.
- A chat between replies holds no memory. Measured with the Minsky tool server on 2026-12-31: 423 MB
  before.
- The first words of a reply come later: 1.2 s instead of 0.4 s in the median of ten replies each.
- A reply that nobody follows ends as an idle process, which stays until a Cockpit runs again.
- With the switch off nothing changes. The switch is `cockpit.drivenSession.processPerReply`.

The Decision above names two implementations of `DriverTransport`, and one long-lived process for
Claude Code. The trial adds a third, `claude-per-reply` (`src/cockpit/claude-reply-transport.ts`). It
runs the same genuine binary under the same sign-in, so the seam in §Context is not touched. A drive
keeps the transport it was started with, so turning the switch off strands no chat.

**How a reply outlives the daemon.** Claude reads from a named pipe that it holds open for reading and
writing itself, and writes to a file. Nothing has to stay alive to hold either end. The files are in
`<state dir>/drives/<drive id>/`, readable by the user alone. The process writes down its own pid and
start time before it becomes `claude`, through a hard link that works only once: so there is no moment
at which a process runs that no record knows, and a reply can never have two. Every other step is one
rename or one link as well, because a Cockpit can end at any moment.

**One Cockpit owns these chats.** It writes its pid and start time into a file that only one can
create, and another takes over once that process is gone. A Cockpit that is not the owner does nothing
with them and says so. An earlier form of the trial let two Cockpits work on the same reply. That
needed a claim for every step, and most faults found in review were in those claims.

**What a message goes through.** It is on disk before it is accepted. Claude's echo of its id is the
receipt. A message without a receipt when the process ends goes out with the next reply, unless the
person stopped the reply or Claude failed on it: then the page shows it as not sent. After a crash in
the middle of writing a message, nothing more is written into that pipe, because Claude ends on a
broken line.

**Limits.** Only Claude chats started on the Cockpit's page. Codex, Telegram, threads on tasks and
asks, and the supervision of tasks keep their transports. A reply cut off by a crash of `claude` or a
restart of the Mac is reported and not resumed. A command that a reply detached from itself outlives
the reply, as it does with the present transport. Between replies no process holds the conversation,
so Claude Code's roster cannot warn a second program that opens it in a terminal. Stop ends a reply
and never the chat, so a chat of the trial stays in the list of drives across restarts.

**Turned down:** a small helper process per chat that holds the pipes, for its memory (ask#16423).

## Alternatives considered

- **Delegate supervision to Claude Code's daemon** (dispatch, reply, attach and subscribe over its
  control socket). Buys exit handoff, liveness and restarts for free. Rejected as the supervisor:
  Claude Code only, against a cross-harness thesis; an undocumented socket protocol that has
  already drifted between versions (`bg-jobs/` → `jobs/`); Anthropic disclaims the file formats;
  and its job holds one conversation for life, narrower than the adoption series. Its roster is
  adopted as an input; its socket stays a candidate channel for the held-conversation verdict.
- **ACP as the Claude Code transport first.** Rejected under subscription auth by the seam above.
  Retained for API-key mode and as the harness-agnostic transport.
- **Keep owning everything**, hand-rolled stream-json parsing included. Rejected: the transport
  is non-core and a standard now exists (`decision-defaults.mdc §Build vs buy`); owning the
  supervisor is the justified flip, since core relevance, three failing mature options, an
  already-built asset, and clear ownership all hold.

## Consequences

- `driven-session-host.ts` splits into a supervisor and a `DriverTransport` interface, with a
  parity test against a pre-refactor capture. The WebSocket protocol the SPA consumes
  does not change.
- The drive record gains `harness_kind`, `transport_id`, `harness_conversation_id` and
  `auth_mode`, backfilled to the values in use when the fields were added. `auth_mode: subscription` is refused for
  any harness other than Claude Code, and for `transport_id: acp` with Claude Code, at the
  transport.
- The per-harness transcript source becomes a seam; Claude Code's transcript tail is unchanged
  and remains the truth for entity-thread turns (ADR-044). The `--mcp-config` provisioning of a
  driven child (ADR-043) is preserved by the Claude transport.
- Attach admissibility reads the vendor roster; the held-conversation channel verdict
  amends the drive RFC's position 5 to "a held conversation is drivable only through its holder,
  or refused".
- The drive's own noun ("drive", ADR-022) is downstream of this record: the entity it names is now
  harness-agnostic and outlives a series of adopted conversations, beside Claude Code's
  "background session" implemented as a "job".
- The customer-facing auth policy is not decided here. Until it is, a customer-facing
  drive of Claude Code uses the genuine binary under the customer's own login or an API key.
- The Rung 2 specification still describes a single-transport host; it should be reconciled
  against this record rather than implemented as written.

## Cross-references

- ADR-022 (workspace / conversation vocabulary; the `session` URI type is unchanged), ADR-023
  (cockpit delivery and the daemon boundary the supervisor lives behind), ADR-043 (agent tool
  surface registry: the MCP server set a driven child is provisioned with), ADR-044 (entity-thread
  turns derive from the harness transcript; the adoption table), ADR-046 (work package; the
  substrate's succession layer).
- RFC: Conversation-first drive (`3a5937f0-3cb4-814c-990f-c1e3174b33e0`, amended 2026-09-02);
  RFC: Minsky desktop app as harness host, the observe→drive ladder
  (`372937f0-3cb4-8142-b3e3-c7238d3b51ba`, source of the seam); RFC: the substrate
  (`367937f0-3cb4-813f-a71d-f269d28fe8fd`, intra-agent continuity across harnesses).
- Analysis: Claude Code — what "session" and "conversation" actually denote & Minsky relevance
  (`3cf937f0-3cb4-8167-9a32-fec433c55e94`).
- Related knowledge: Claude Code's transcript write model; Claude Desktop `/resume` through the
  holder.
