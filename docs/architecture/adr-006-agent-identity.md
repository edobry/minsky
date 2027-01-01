# ADR-006: Agent identity scheme for MCP callers

**Status:** Accepted; amended
**Companion:** [Position: Agent identity is an authority question](https://www.notion.so/34a937f03cb48143bfbedd8710972daf)

## Context

Minsky session records have an `agentId` column (added in migration 0022) that was reserved for tracking which agent is acting in a given session. It was left unpopulated pending research, because the question "who is this?" turned out to be harder than the column's type signature suggested.

System 2 / Mesh features depend on this being filled: scope-overlap signals, the native subagent system, any future cross-session coordination. Until `agentId` is meaningful, those features either produce bad data or don't work at all.

### What the question actually asks

"Who is this?" decomposes into three granularities:

1. **Kind** — which harness (Claude Code, Codex, Cursor, Zed, Linear's agent, the user's own script)
2. **Instance** — which specific session, conversation, or tab of that harness
3. **Actor** — which agent inside that instance (main vs subagent, nested subagents)

Answering (1) is easy. Answering (2) and (3) is where the ecosystem hasn't shipped the primitive.

### What MCP actually exposes (empirical)

Captured from live invocations (fixtures: `docs/research/fixtures/mt953-claude-code-2.1.117-capture.jsonl`, `mt953-claude-code-subagent-capture.jsonl`):

- `clientInfo.name = "claude-code"` (not `claude-ai`, which is what older third-party docs claim).
- Extended `clientInfo` fields beyond MCP spec: `title`, `version`, `websiteUrl`, `description`.
- `clientCapabilities = {elicitation: {form: {}}, roots: {}}`.
- Environment: `CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT=cli` (interactive) or `sdk-cli` (headless), `CLAUDE_CODE_EXECPATH=…`.
- `RequestHandlerExtra.sessionId` is empty on stdio (populated only for HTTP transport).
- `_meta` on tool calls carries `progressToken` (MCP standard) and `claudecode/toolUseId` (Claude-Code-specific, per-invocation, not per-conversation).
- **Task-tool subagents share the parent's MCP connection**. Captured: one connection, one `clientInfo`, no marker distinguishing subagent calls from main-agent calls. Confirms the premise of upstream [anthropics/claude-code#32514](https://github.com/anthropics/claude-code/issues/32514).

### What the ecosystem ships (or doesn't)

Eight positions exist, reducible to four authority modes (see the companion position paper for detail):

1. **Transport auth** (OAuth 2.1 Bearer tokens, A2A, [SEP-1289](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1289) — dormant)
2. **Protocol-native primitives** (A2A Agent Cards; SEP-1289 again — dormant)
3. **Payload-declared metadata** (Langfuse W3C Trace Context in `_meta`; [#32514](https://github.com/anthropics/claude-code/issues/32514) `agent_context` — open, no response)
4. **Environment-enforced** (Claude Code hooks with access to `session_id`; Cloudflare Mesh)
5. **Policy middleware** (Permit.io, Cerbos)
6. **Decentralized identity** (W3C DIDs + VCs, AIP — no deployments)
7. **Zero-Trust / principal-of-action** (Cloudflare, Microsoft, CyberArk — enterprise)
8. **Agent self-identification by prompt** — rejected because sub-agents can't know they are sub-agents

The critical fact: every MCP-specific identity proposal we could depend on is stuck. SEP-1289 has no sponsor, `agent_context` injection hasn't shipped. Waiting blocks scope-overlap signals and the native subagent system.

**Upstream status:** the stuck proposals are dead. [#32514](https://github.com/anthropics/claude-code/issues/32514) was closed by a stale-bot and locked; SEP-1289 is closed; the MCP 2026-07-28 spec revision moves the transport stateless and delegates identity to OAuth/OIDC, so no ambient session identity is coming from the protocol. What did ship, quietly, is Claude Code setting the conversation UUID as the `CLAUDE_CODE_SESSION_ID` env var on spawned MCP server processes. That is the signal Phase 2 consumes (see §Layer 3 — Enforced).

## Decision

Three capture layers, resolved by authority. The higher-authority layer wins when more than one fires.

### Layer 3 — Enforced

The Minsky stdio proxy (`src/mcp/stdio-proxy/conversation-identity.ts`) injects the conversation id into `_meta["io.minsky/agent_id"]` on every inbound MCP `tools/call`. The proxy sits on the raw JSON-RPC stream and already parses every inbound line, so identity is structurally present for Claude Code callers regardless of whether upstream ships `agent_context`. The conversation id comes from `CLAUDE_CODE_SESSION_ID`, which Claude Code sets in the environment of every MCP server process it spawns (distinct values were observed across five concurrent conversations). A PreToolUse hook cannot do this job: the documented hook output contract (`updatedInput`) replaces a tool's ARGUMENTS only, and there is no hook path to protocol-level `_meta`. An already-declared `_meta["io.minsky/agent_id"]` is preserved, not overwritten (forward-compatibility with subagent-grain declarations). If upstream ever ships a per-call identity field, it slots in as a reader addition and downstream is unchanged.

**Threats handled:** confusion (different conversations get different ids), silence (the proxy always stamps Claude Code calls).
**Threats not handled:** forgery (the proxy runs on the caller's machine, but nothing verifies the injected value against the conversation it claims to name).

**Conversation switches.** The env value is fixed at proxy spawn, so an in-process conversation switch (`/clear`, in-process resume) would attribute calls to the pre-switch conversation. The proxy therefore resolves a `<claude-pid> → sessionId` mapping (`@minsky/shared/conversation-pid-map`, populated by a SessionStart hook) per request, and an in-process `/clear` or resume is picked up. Both writers — `src/mcp/stdio-proxy/conversation-identity.ts` and the `minsky mcp shim` writer (`src/mcp/shim/identity.ts`, ADR-038) — resolve through one shared implementation, `packages/domain/src/agent-identity/live-conversation.ts`, so this holds on both transports. The ancestor walk (`resolveHarness`) stops at the nearest recognized harness process (`claude`, `agy`, `antigravity`, `Antigravity`, `language_server`) so a nested non-Claude worker launched from a Claude shell neither overwrites nor inherits the ancestor Claude process's mapping or `CLAUDE_CODE_SESSION_ID`. Antigravity (`antigravity-client`) carries its own per-request `_meta["antigravity.google/conversation_id"]`, which Layer 2 resolves as `com.google.antigravity:conv:<id>`. The `ps`-shelling footprint this adds to the shim was measured: the shim's bundle is 13,504 bytes against `rss-budget.test.ts`'s 51,200-byte gate, and its RSS is 31 MB against that test's 60 MB bound. ADR-038 still frames a default-flip of the shim transport as pending, so the shim is not a repo-wide default.

**Presence-claim path.** The presence-claim writer does not read the env var. `src/mcp/server.ts`'s `resolveCallerIdentity` delegates to `resolveAgentIdWithLayer`, whose inputs are entirely caller-supplied, and `packages/domain/src/agent-identity/resolve.ts` contains zero `process.env` reads. It goes through a writer (proxy or shim) and propagates that writer's stamp faithfully, so a stale stamp from a writer shows up in presence claims. Consumers that DO read the env var directly are pinned to spawn-time regardless of transport: `resolveCallerActorId` (`packages/domain/src/agent-identity/caller.ts`) reads `CLAUDE_AGENT_ID` and `CLAUDE_CODE_SESSION_ID` as its CLI-path fallback. That is correct where it is used — the CLI runs as a child of the harness, so its environment names the current conversation — and it is not on the presence-claim path.

### Layer 2 — Declared

A cooperating caller sets `_meta["io.minsky/agent_id"]` on each MCP request. Populated by:

- Minsky-dispatched native subagents (the subagent system sets this at dispatch with the correct parent chain)
- Remote triggers that know their run ID
- Any harness that opts into the convention

Matches Langfuse's `_meta`-for-correlation pattern. Uses the namespaced-`_meta` convention that Claude Code itself already uses (`claudecode/toolUseId`). Forward-compatible with any MCP-standard identity field that eventually ships.

**Threats handled:** silence for cooperating callers.
**Threats not handled:** forgery (no verification).

**Where the server reads it.** The reader takes the SDK's handler
context, and that context has two shapes: v1's flat `extra._meta`, and — since the
v2 SDK migration — `ctx.mcpReq._meta`, with the reserved
`io.modelcontextprotocol/*` envelope keys lifted out. `requestMetaOf`
(`packages/domain/src/agent-identity/layer2.ts`) reads both, v2 first. A reader that
consulted only the v1 field would drop every declared identity: each connection would fall to
Layer 1, the daemon log would carry zero `layerThatAnswered: 2` lines, and presence claims would
collapse onto one `proc:` id per daemon. A test fixture that hand-builds the v1 shape cannot catch
this, so the regression test drives the real SDK `Server` over `InMemoryTransport`
(`src/mcp/server-declared-identity-v2-ctx.test.ts`).

### Layer 1 — Ascribed

Fallback when Layers 3 and 2 don't produce a value. The ID is `clientInfo.name` (normalized to the
reverse-domain `kind` table below) plus a SHA-256 hash that names **the client**, taken from the
first of these that applies:

1. **A process id the client sent about itself**, in `_meta["io.minsky/process_agent_id"]`. The
   `minsky mcp shim` sends one whenever it has no conversation id to stamp: the hash of
   `(hostname, user, pid, start-time)` computed over the shim's own process, with the `kind` taken
   from the `clientInfo.name` its client sent in `initialize`. Only the `proc` and `hash` scopes are
   accepted under this key. It is not a declaration, so it never outranks a conversation id sent in
   any Layer 2 form, including `baggage`.
2. **On a server that multiplexes connections (HTTP)**: the hash of
   `(hostname, user, <per-connection session key>)`.
3. **On a server with one client per process (stdio)**: the hash of
   `(hostname, user, pid, start-time)` of the server process.

Persistence differs by source. The shim's id lasts as long as the shim process, so it survives
restarts of the shared local daemon (ADR-038). An HTTP connection's id lasts as long as the
connection; a reconnect, including the one every daemon restart forces, gets a fresh id. A stdio
server's id lasts as long as the server process.

**Threats handled:** silence (always produces some ID).
**Threats not handled:** confusion (distinct clients get distinct hashes, but not a conversation-scoped distinction — several conversations sharing one client process or one connection share one ID; the desktop app's app-level server routes every Code-tab conversation through one shim), forgery.

Layer 1 IDs are process or connection labels, never conversation addresses. Anything that routes
work back to "the conversation that did this" (ask wakes) must exclude the `proc` and `hash` scopes
whatever the layer that answered (`isConversationGrain`), since a cooperating caller may also
declare a `proc`-scoped ID at Layer 2.

### Format

```
{kind}:{scope}:{id}[@{parent-agentId}]
```

- `kind` — reverse-domain string, forward-compatible with SEP-1289. Normalization table:

| `clientInfo.name` / channel                                                    | `kind`                         |
| ------------------------------------------------------------------------------ | ------------------------------ |
| `claude-code`                                                                  | `com.anthropic.claude-code`    |
| `claude-ai` (Claude desktop app, Chat)                                         | `com.anthropic.claude-desktop` |
| `local-agent-mode-<server>` (desktop app, Code tab via app-configured servers) | `com.anthropic.claude-desktop` |
| `codex-tui`, `codex_vscode`                                                    | `com.openai.codex`             |
| `antigravity-client`, `antigravity` (Google Antigravity app and `agy` CLI)     | `com.google.antigravity`       |
| `cursor`                                                                       | `com.cursor.cursor`            |
| `zed` (or Zed's declared name)                                                 | `app.zed.zed`                  |
| Minsky-dispatched subagent                                                     | `minsky.native-subagent`       |
| GitHub-App-based agent (non-MCP channel)                                       | `github-app`                   |
| No recognized signal                                                           | `unknown`                      |

- `scope` — how `id` is scoped: `conv` (conversation UUID), `run` (execution run), `proc` (process-level fallback), `inst` (installation), `hash` (last-resort hash).
- `id` — unique within kind+scope.
- `@parent-agentId` — optional nested delegation chain.

### Examples per scenario

| Scenario                                      | agentId                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code tab A, proxy active               | `com.anthropic.claude-code:conv:8f3a2d1b-…`                                                   |
| Claude Code tab B, same machine, proxy active | `com.anthropic.claude-code:conv:9c4e5f2a-…`                                                   |
| Claude Code inside remote trigger             | `com.anthropic.claude-code:conv:<id>@com.anthropic.triggers:run:<run-id>`                     |
| Task-tool subagent, pre-#32514                | Collapses to parent — **not distinguishable**                                                 |
| Task-tool subagent, post-#32514               | `com.anthropic.claude-code:conv:<parent>/task:<sub-id>@<parent-agentId>`                      |
| Codex CLI                                     | `com.openai.codex:proc:<host-hash>/<pid>` (ascribed; no instance signal today)                |
| Cursor                                        | `com.cursor.cursor:proc:<host-hash>/<pid>` (ascribed until Cursor-specific enforcement added) |
| Zed                                           | `app.zed.zed:proc:<host-hash>/<pid>` (ascribed)                                               |
| GitHub Copilot coding agent                   | `github-app:copilot-swe-agent:inst:<id>` (git/GitHub channel, not MCP)                        |
| Linear agent, other GitHub App-based agents   | `github-app:<slug>:inst:<id>`                                                                 |
| Minsky native subagent                        | `minsky.native-subagent:run:<task-id>@<parent-agentId>`                                       |
| No recognized signal                          | `unknown:hash:<sha256(host,user,pid,start)>`                                                  |

### Privacy

Hostnames hashed by default (SHA-256, first 16 hex chars). Opt-out via configuration for single-user deployments that prefer legibility.

### Verification

**Layer 0 (transport-auth) is implemented** for the hosted Minsky MCP HTTP transport. The deployed implementation is OAuth 2.1 Bearer per the MCP Authorization draft: `oidc-provider`-backed authorization-server endpoints (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/register`, `/oauth/authorize`, `/oauth/token`) plus a token-validation middleware on `/mcp` that validates issued bearer tokens against the persisted token store and enforces RFC 8707 audience binding. Successfully-validated tokens map to the principal class `oauth:claude-ai:user-<sub>@conv-<convId>` (the `@conv-<convId>` segment is omitted in v1; claude.ai-side conversation propagation is not yet wired). The principal is injected into the MCP request context so downstream consumers (mesh, audit, knowledge) see it as agentId.

The local stdio transport for Claude Code remains untouched — it doesn't go through the OAuth gate and continues to rely on Layers 1–3. Layer 0 specifically targets the hosted multi-user case (claude.ai web wiring) where the per-user identity is the load-bearing question and trust cannot be anchored at the caller's machine.

The format is designed so each layer slots in independently. The authenticated principal at Layer 0 lives in the auth layer; agentIds continue to do intra-principal correlation per the original three-layer scheme.

### Non-MCP callers

GitHub Copilot's coding agent, Linear's agent, and any future GitHub-App-based agent never hit Minsky's MCP server. They push commits and open PRs. Their identity flows through commit authorship and GitHub App installation IDs. The `github-app:<slug>:install:<id>` branch captures this channel explicitly, orthogonal to the MCP-channel branches.

## Consequences

### Positive

- **Ships with today's signals.** Layers 1 and 2 need only existing MCP fields plus a convention. Layer 3 needs only the `CLAUDE_CODE_SESSION_ID` env var Claude Code already sets.
- **Solves confusion and silence** for the Claude Code main agent case (the majority of Minsky traffic).
- **Honest about unsolved cases.** Task-tool subagents collapse to parent; documented, not papered over.
- **Forward-compatible.** SEP-1289 landing or `agent_context` injection shipping each requires only a reader addition. Format doesn't change.
- **Orthogonal git-channel branch** handles Copilot / Linear / GitHub Apps without contaminating the MCP-channel scheme.
- **Minsky-dispatched subagents get correct parent chains** because Minsky controls dispatch.

### Negative

- **No forgery defense.** A caller can claim `_meta["io.minsky/agent_id"]: "com.anthropic.claude-code:conv:spoofed"` and Minsky will accept it. Acceptable under single-user trust; unacceptable for any multi-user deployment — first thing to fix.
- **Three code paths, resolved by priority.** More surface than a single-layer scheme.
- **Layer 3 is Claude-Code-specific.** Codex, Cursor, Windsurf, Zed fall to Layer 2 (if they cooperate) or Layer 1 (if they don't) until each harness has a stable hook API we can target.
- **Task-tool subagent gap.** Claude Code's subagent MCP calls are indistinguishable from the parent until upstream #32514 ships. Confirmed empirically.

### Open

- Claude Code Web — no capture yet; whether it speaks MCP to local servers and what transport are unknown.
- Anthropic remote triggers — no capture from inside one; run ID propagation mechanism unverified.
- Cursor, Zed `clientInfo.name` — not empirically verified (requires manual MCP config in each tool; deferred).

## Alternatives considered

**Transport auth (OAuth 2.1 / SEP-1289 / MCP Authorization draft).** Heavy for local single-user tooling. Identifies the application, not the conversation. MCP Authorization is drafting; SEP-1289 is dormant. Initially deferred for local use; now implemented for the hosted Minsky MCP HTTP transport. claude.ai web's MCP integration drove the adoption — claude.ai requires the OAuth flow as a precondition for adding remote MCP servers, and the hosted Minsky MCP needs per-user identity that the static-bearer-token path cannot provide. The local stdio transport remains on the static-bearer path; Layer 0 is HTTP-transport-specific.

**Decentralized identity (DIDs + Verifiable Credentials).** No production deployments; infrastructure (ledger, issuers, wallets) disproportionate to the coordination problem we have today. Rejected; remains a long-term target if the ecosystem moves.

**Wait for SEP-1289 / #32514 / an upstream session-id to ship.** The upstream proposals stalled for a year or more with no movement. Waiting blocks scope-overlap signals and the native subagent system. Rejected; our scheme absorbs any of them landing without rework.

**Single declared layer via `_meta`.** Claude Code doesn't cooperate today (no `agent_context` injection until #32514 ships). A declared-only scheme produces no signal for Claude Code, which is the majority of traffic. Rejected.

**Single enforced layer (Claude-Code-specific signal only).** The enforced layer is Claude-Code-specific. Other harnesses fall back to nothing. Rejected.

**Prompt-level self-identification ("tell the agent to include its ID in calls").** Sub-agents can't know they are sub-agents (the argument in #32514). Fails the case that makes identity interesting. Rejected.

## Implementation

Phases after Layer 2 are gated on external events:

- Phase 1 — Layer 1 (ascribed) and Layer 2 (declared `_meta` reader), including the format parser and MCP server integration. `agentId` resolver, kind normalization table, hash construction, `_meta["io.minsky/agent_id"]` convention documented for callers.
- Phase 2 — conversation-scoped identity for Claude Code callers: the stdio proxy resolves `CLAUDE_CODE_SESSION_ID` into `com.anthropic.claude-code:conv:<uuid>` and stamps `_meta["io.minsky/agent_id"]` on every inbound `tools/call`; the inner server's existing Layer-2 reader resolves it with no server-side changes. A PreToolUse-hook mechanism cannot reach `_meta` per the documented hook contract — see §Layer 3 — Enforced.
- Phase 3 — upstream per-call identity: not coming ([anthropics/claude-code#32514](https://github.com/anthropics/claude-code/issues/32514) was closed by a stale-bot and locked; no `agent_context` will ship). Retained for completeness; if an upstream per-call identity field ever ships, it slots in as a reader addition per the format's forward-compat design.
- Phase 4 — Layer 0 OAuth 2.1 Bearer verification for the hosted Minsky MCP HTTP transport. `OAuthIdentityProvider` capability-based abstraction backed by `InProcessOAuthProvider` (wraps `oidc-provider` + Postgres adapter), with discovery + DCR endpoints, PKCE + RFC 8707 authorize/token flow, and `/mcp` token-validation middleware + agentId propagation. Coexists with the existing static-bearer-token path for local stdio.
- Phase 5 (gated on per-harness readiness) — equivalent Layer 3 enforcement for Codex, Cursor, Windsurf, Zed as their hook APIs mature.

Each phase is separately shippable; earlier phases produce value without waiting for later ones.

## References

- Position paper: [Notion — Position: Agent identity is an authority question](https://www.notion.so/34a937f03cb48143bfbedd8710972daf)
- Research (archived in Notion): [MCP signal capture](https://app.notion.com/p/439937f03cb4813e83c2f36875d6e9c0), [ecosystem survey](https://app.notion.com/p/439937f03cb4819d905ef43b4ecb10d3)
- Fixtures: `docs/research/fixtures/mt953-claude-code-2.1.117-capture.jsonl`, `docs/research/fixtures/mt953-claude-code-subagent-capture.jsonl`
- Session schema: `packages/domain/src/storage/schemas/session-schema.ts` (`agent_id` column, migration 0022)
- SessionRecord type: `packages/domain/src/session/types.ts:35`
- Upstream: [MCP Authorization draft](https://modelcontextprotocol.io/specification/draft/basic/authorization), [SEP-1289](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1289), [Claude Code #32514](https://github.com/anthropics/claude-code/issues/32514), [Claude Code #25642](https://github.com/anthropics/claude-code/issues/25642), [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
