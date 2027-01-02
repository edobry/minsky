# Minsky MCP stdio respawn proxy — architecture

## The problem

Claude Code's MCP integration uses a stateful stdio transport: it spawns the MCP server
as a child process, and the two processes communicate over `stdin`/`stdout`. When the
server process exits — for any reason — Claude Code observes a disconnect and presents
the user with an `/mcp` click to reconnect.

Minsky's staleness-exit mechanism intentionally exits the inner server after
detecting that its source tree has been updated since the server started. This is the
correct design for keeping the agent's tool set coherent with the merged codebase, but
it surfaces as a visible disconnect in Claude Code every time a PR touching a file the server
loads (`docs/mcp-source-freshness.md §What counts as a source change`) is merged.

The root cause is structural: Claude Code's MCP reconnection logic
(`useManageMCPConnections.ts:354–356` in the Claude Code source) does not have an
automatic-reconnect path for server-initiated exits. This has been reported upstream
and related feature requests have been closed as "not planned". Waiting for upstream to solve this is not a viable path given the cadence
of Minsky merges.

The problem, restated: the inner Minsky server needs a way to signal Claude Code to
reload its tool list, but Claude Code's stdio transport has no mechanism for that
signal. Every signaling surface prototyped either produced visible
disconnects, depended on unstable private APIs, or required changes in Claude Code
itself.

## The supervisor-below pattern

The proxy converts an unsolvable problem ("server signals client to restart over stdio")
into a solvable one ("process supervisor catches child exit and respawns below the
visibility boundary").

The key insight: Claude Code has a stable, long-lived connection to the proxy process.
The proxy's stdio never closes — only the inner server's does. From Claude Code's
perspective, the MCP server is always alive. The proxy holds the connection open while
managing the inner server's lifecycle in the subprocess layer, which Claude Code cannot
observe.

This is a well-known supervisor pattern: the supervisor (proxy) presents a stable
endpoint to the consumer (Claude Code) while managing the lifecycle of the worker
(inner Minsky server) below the consumer's visibility boundary. The consumer never sees
restarts unless the supervisor itself exits.

Concretely:

1. Claude Code connects to the proxy over stdio (`minsky mcp proxy`).
2. The proxy spawns `minsky mcp start` as its child.
3. The proxy pipes Claude Code's stdin/stdout through to the child, byte-for-byte.
4. When the child exits (clean staleness exit, crash, or signal), the proxy absorbs
   the exit, tears down the old stdio pipes, and spawns a fresh child.
5. Claude Code's connection to the proxy is unaffected. The tool list is refreshed
   from the new child on the next `tools/list` call.

## Byte-level topology

```
Claude Code
    │  (stdin)
    ▼
┌─────────────────────────────────────┐
│  MinskyStdioProxy (proxy process)  │
│                                     │
│  ┌─────────────────────────────┐   │
│  │  Inbound transform stream   │   │
│  │  (stdin → child.stdin)      │   │
│  │                             │   │
│  │  Intercept:                 │   │
│  │  • tools/call               │   │
│  │    __proxy_restart_server   │   │
│  │    → handle locally         │   │
│  │  • all other frames         │   │
│  │    → pass through verbatim  │   │
│  └──────────────┬──────────────┘   │
│                 │                   │
│                 ▼                   │
│  ┌─────────────────────────────┐   │
│  │  Inner server (child PID)   │◄──┼── respawn on exit
│  │  minsky mcp start           │   │
│  └──────────────┬──────────────┘   │
│                 │                   │
│  ┌──────────────▼──────────────┐   │
│  │  Outbound transform stream  │   │
│  │  (child.stdout → stdout)    │   │
│  │                             │   │
│  │  Intercept:                 │   │
│  │  • tools/list response      │   │
│  │    → augment with           │   │
│  │      __proxy_restart_server │   │
│  │  • __proxy_ready_probe_*    │   │
│  │    response                 │   │
│  │    → swallow + emit         │   │
│  │      tools/list_changed     │   │
│  │  • all other frames         │   │
│  │    → pass through verbatim  │   │
│  └─────────────────────────────┘   │
└─────────────────────────────────────┘
    │  (stdout: child responses +
    │   proxy-injected notifications/
    │   tools/list_changed on respawn)
    ▼
Claude Code
```

Paths through the proxy:

- **Normal request/response:** Claude Code writes a JSON-RPC request frame to stdin.
  The inbound transform inspects the line. If it is not a `tools/call` for
  `__proxy_restart_server`, the frame is passed through verbatim to the child's
  stdin. The child processes it and writes a JSON-RPC response frame. The outbound
  transform inspects the line. If it is not a `tools/list` response, the frame is
  passed through verbatim to stdout. Claude Code receives the response.

- **Staleness exit / respawn path:** The inner server does NOT exit
  immediately on detecting staleness. `triggerStaleSignal` (with the drain and
  idle-gap sequencing) sets a `pendingStaleExit` flag
  and defers `process.exit(0)` until the first IDLE GAP — its in-flight
  request counter reaching 0 — bounded by the running calls' own time limits
  (`src/mcp/call-limits.ts`, ordinarily 31 to 61 minutes). Each service in an existing
  post-merge deployment watch can advance that deadline as described in the
  [daemon guide](../local-mcp-daemon.md). Requests that ARRIVE during this drain
  window are served normally on the still-loaded code, not rejected — only
  true graceful shutdown (SIGTERM/SIGINT `drain()`) rejects new admissions.
  Once the exit fires, the child's stdio closes. The proxy's
  `child.on("close")` fires, classifies the exit as `clean_exit`, tears down
  the old Transform streams, and schedules a respawn after `RESPAWN_DELAY_MS`
  (200 ms). A fresh child is spawned with the same command and args. New
  Transform streams are wired. The proxy's stdin/stdout remain open
  throughout. Claude Code sees no disconnect. After the fresh child confirms
  readiness via the ping probe (see below), the proxy emits
  `notifications/tools/list_changed` so Claude Code refreshes its tools/list
  cache without operator action. See
  `.minsky/rules/mcp-disconnect-cadence.mdc` §"Staleness-exit drain
  semantics" for the full detail (this doc covers the proxy's side of the
  boundary; that rule covers the inner server's drain state machine).

- **Agent-initiated restart (`__proxy_restart_server`):** Claude Code writes a
  `tools/call` JSON-RPC frame with `params.name === "__proxy_restart_server"`. The
  inbound transform detects this, swallows the frame (does not forward to the child),
  and calls `handleProxyRestart()`. The proxy kills the current child (SIGTERM →
  SIGKILL grace), tears down pipes, spawns a fresh child, AWAITS the ping
  readiness probe (a semantic ready signal rather than a blanket wait), emits `notifications/tools/list_changed`, then writes the
  `tools/call` success response directly to stdout. Claude Code therefore
  sees notification-then-response, refreshes its tools/list cache, and can
  immediately use the refreshed tool list.

- **Ping readiness probe + tools-list-changed emission:** After
  every successful `spawnChild()` call, the proxy synthesizes a JSON-RPC
  `ping` request with id `__proxy_ready_probe_<spawnCount>` and writes it
  to the fresh child's stdin. Per the MCP spec, `ping` is a transport-layer
  liveness method handled by the SDK's base `Protocol` class without
  requiring prior `initialize`, so the probe works against a child that
  has not seen a client handshake on this respawn. The outbound transform
  recognises the probe response by id prefix and:
  1. Swallows the response (does NOT forward upstream).
  2. On respawns (`spawnCount > 1`), writes
     `{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}` to
     `process.stdout` so Claude Code refreshes its tools cache.
  3. On the initial spawn (`spawnCount === 1`), the notification is
     skipped — Claude Code's session-start `initialize` handshake is
     still in flight, and a notification then is premature.
     The probe has a 2-second timeout fallback: if the child does not respond
     in time, the notification is emitted anyway as best-effort (better to
     race the inner's startup than to silently leave the cache stale). The
     reserved `__proxy_ready_probe_` prefix is reserved by the proxy; no
     external client should ever send a request with this prefix.

## Conversation-identity injection (ADR-006 Phase 2 & Layer 3)

The proxy is one of the sending sides of ADR-006's conversation-scoped agent identity
(sharing `@minsky/domain/agent-identity/live-conversation` with the local-daemon shim).
At construction it walks its process ancestry once via `resolveHarness` to find the
nearest known harness (`claude`, `agy`, `antigravity`, `Antigravity`, or
`language_server`):

- When the nearest harness is Claude Code (`claude`), the proxy caches that harness PID
  and resolves the spawn-time fallback from `CLAUDE_CODE_SESSION_ID` into
  `com.anthropic.claude-code:conv:<uuid>`. On each inbound `tools/call`,
  `resolveLiveConversationAgentId` prefers the SessionStart-written
  `<harness pid> -> conversation id` mapping (cached with a short TTL and re-walked on
  miss so in-process conversation switches such as `/clear` take effect without a
  respawn) and falls back to the spawn-time env value in hookless environments.
- When the nearest harness is a non-Claude client (such as Antigravity launched from a
  Claude Code shell), the proxy records no Claude harness PID and suppresses any
  inherited `CLAUDE_CODE_SESSION_ID`.
- As a defense-in-depth guard when the spawn-time ancestry walk cannot identify the
  parent process, the inbound transform also observes `params.clientInfo.name` on
  `initialize` and suppresses stamping an incompatible `com.anthropic.claude-code`
  agentId onto another recognized client (for example `antigravity-client`), leaving
  native metadata such as `_meta["antigravity.google/conversation_id"]` intact for
  Layer 2 resolution (`com.google.antigravity:conv:<id>`).

Rules enforced by `injectAgentIdMeta` and the inbound transform:

- Only `tools/call` requests are stamped; every other frame (`initialize`, `ping`,
  notifications, responses) passes through byte-identical.
- An already-declared `_meta["io.minsky/agent_id"]` is preserved, never overwritten —
  forward-compatible with subagent-grain declarations that flow through the same proxy.
- Absent or non-UUID env value (or a suppressed non-Claude client) → no injection at all,
  so callers with native Layer 2 metadata resolve via Layer 2 and hookless environments
  keep Layer 1 behavior.

See ADR-006 §Layer 3 for the mapping contract. E2E verification:
`scripts/verify-conv-identity-injection.ts` and
`scripts/verify-conversation-pid-mapping.ts`.

## `__proxy_restart_server` tool contract

**Name:** `__proxy_restart_server`

**Schema:**

```json
{
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
```

No arguments. The tool takes no parameters.

**Semantics:** When called, the proxy kills the current inner server, spawns a fresh
one, and returns a success response with a timestamp. The inner server's full
initialization (including loading the latest source) happens transparently. The next
`tools/list` call from Claude Code will receive the augmented list from the fresh
inner server.

**Visibility:** The tool is injected into every `tools/list` response by the outbound
transform. Claude Code sees it as a regular MCP tool. Agents can call it to force a
reload without triggering a visible disconnect.

**The `__` prefix** is an anti-collision marker. MCP tool names must be valid
identifiers; the double-underscore prefix is a convention for "proxy-layer meta-tool."
The inner Minsky server is expected never to expose a tool with this prefix. If it
does, the proxy logs a warning to stderr and leaves the inner server's version in
place (the injected one is suppressed).

**Scope:** The tool is only visible when Claude Code's config points at `minsky mcp
proxy`. Users running `minsky mcp start` directly do not see it.

## Raw stdio piping — design rationale

The proxy does not re-encode JSON-RPC frames through an MCP SDK transport layer.
Instead, it pipes raw bytes between Claude Code and the inner server, with two narrow
intercept points (one on each direction).

Why raw piping:

1. **Framing-byte-identical.** Every byte that the inner server emits reaches Claude
   Code unchanged (except for the `tools/list` augmentation). There is no risk of
   the proxy introducing framing differences, encoding changes, or schema drift.
   The inner server's output is the ground truth; the proxy is transparent to it.

2. **Disconnect-tracker visibility preserved.** The inner Minsky server's disconnect
   tracker operates on `process.stdin` close events. Because
   Claude Code talks to the inner server over the raw pipe (not a re-encoded transport),
   the inner server's disconnect tracker sees the same events it would see without the
   proxy. `incrementToolCallCount()` increments on each tool call; `processRole` is
   classified by tool-call count at disconnect time. Nothing in this chain changes.

3. **Latency.** A re-encoding path would add a full parse-serialize round trip to every
   frame. The raw pipe adds only a memcpy in the kernel. For a latency-sensitive
   interactive tool like an MCP server, this matters.

4. **Simplicity.** The only parsing the proxy does is on the narrow intercept paths:
   JSON-RPC frames that are `tools/call` for `__proxy_restart_server` (inbound) and
   `tools/list` responses (outbound). Everything else is a byte copy. This minimizes
   the surface area for parsing bugs.

The trade-off is that the proxy cannot inspect or modify arbitrary frames — it is not a
general-purpose MCP proxy. This is intentional; see "What this is NOT" below.

## Cause classification on child exit

When the child closes, the proxy classifies the exit cause before deciding how to
respond:

| `code`       | `signal` | `ExitCause`  | Action                  |
| ------------ | -------- | ------------ | ----------------------- |
| `0`          | `null`   | `clean_exit` | Respawn immediately     |
| `null` / any | non-null | `signal`     | Respawn (proxy forward) |
| non-zero     | `null`   | `crash`      | Respawn + count failure |

This 3-way `ExitCause` (`classifyExit`) drives the proxy's OWN respawn and
crash-loop-protection decision only. A SEPARATE, richer classifier
(`classifyExitForDisconnectLog`) maps the same `(code, signal)` pair
into the disconnect-tracker's full `McpDisconnectCause` taxonomy for the
persistent log — e.g. distinguishing `signal_sigkill` from a generic
`"signal"` bucket — since the coarse 3-way split above is sufficient for
"should I respawn / count this as a failure" but not for diagnosing WHY a
process died. See "Disconnect-tracker integration" below.

**Signal-driven exits** occur when the proxy itself receives SIGTERM or SIGINT and
forwards it to the child. When `isShuttingDown = true`, the proxy does not respawn;
it exits after the child terminates.

**Upstream-EOF exits** occur when the proxy's OWN stdin ends — the MCP client
closed its end of the pipe, either as step 1 of the spec's stdio shutdown sequence (close
stdin, wait for the server to exit, SIGTERM only if it does not) or by dying without
signaling. The proxy takes the same path as a signal: `isShuttingDown = true`, the memory
bound is disarmed, the child is ended (`killChild`, which short-circuits when the child has
already exited on its own propagated EOF), and the proxy exits 0. Without this listener the
proxy would never observe its client leaving: the pipe propagates `end` to `child.stdin`, the
inner server exits clean on `stdin_close`, that reads as a staleness exit, and the proxy
respawns into the same dead stdin — without bound, because clean exits are excluded from
the crash counter below (measured at 38 full inner-server boots in ~25 s against a client
that died without signaling). Not handled yet: a child that exits clean immediately for any
OTHER reason still respawns unbounded.

**Crash exits** are counted in a sliding window (`FAILURE_WINDOW_MS = 60_000 ms`). If
`MAX_CONSECUTIVE_FAILURES = 5` crashes occur in the window, the proxy gives up and
exits with code 1. This prevents infinite restart loops for a fatally broken inner
server. The failure window resets automatically as old timestamps age out.

**Clean exits** from the staleness mechanism always exit with code 0, so they
are classified as `clean_exit` and respawn immediately, bypassing the crash counter.
This means the staleness mechanism can trigger as many times as needed without
eventually causing the proxy to give up.

## Out-of-process memory ceiling over the child

The proxy polls its child's swap-inclusive memory (`readProcessMemory`, which
takes a pid) against the same `MINSKY_MCP_MEMORY_CEILING_MB` the child applies to itself,
and on a breach kills and respawns it.

**Why the parent has to be the one doing it.** The in-process ceiling, the memory watchers and the
inner server's own SIGTERM handler are all timer- or event-loop-bound. Two
`mcp start` processes have reached 48.2 GB and 32 GB with every one of them armed and none of them
running — a 3s `sample` showed the event loop had stopped turning entirely. A process that has
wedged its own event loop cannot notice that it has. This is the supervisor-below pattern applied
to a second failure class: the proxy already absorbs the child's staleness exit, and now bounds
its memory too.

Four properties, each load-bearing:

- **One watcher, armed before the first spawn**, resolving `this.child.pid` per tick. A respawn
  needs no re-arming, and a child that wedges during startup — which answers no readiness probe —
  does not delay arming by the probe timeout.
- **It repeats.** The in-process watcher is one-shot because its caller exits. The proxy survives
  its breach, so a one-shot watcher would bound the first runaway and leave every later child
  unguarded, silently. `startResidentMemoryCeilingWatcher` takes `repeatAfterBreach` for this.
- **The kill escalates and is awaited.** `killChild` is SIGTERM, then SIGKILL after
  `CHILD_SIGTERM_GRACE_MS`, resolving only once the process is gone. A wedged child always needs
  the SIGKILL: registering a JS SIGTERM handler replaces the OS default action with a callback the
  wedged loop can never run, which is exactly why the specimens "ignored SIGTERM".
- **It is not a crash.** The close handler is detached before the kill, so `onChildClose` — the
  only writer of `recentFailures` — never runs. A memory restart is accounted for like a
  `__proxy_restart_server` restart, because both are deliberate.

Worst case from crossing to gone: one poll interval plus the SIGTERM grace.

The proxy writes a forensics artifact for the killed child with
`processRole: "mcp start (killed by proxy)"` and no heap snapshot — a snapshot requires code
running inside the target. See `docs/mcp-memory-forensics.md`.

**Population boundary.** This covers children of a `minsky mcp proxy`. Tray-supervised local
daemons are covered separately; ad-hoc test-spawned servers are reaped by a watchdog (an orphan
reaper, not a memory bound); an `mcp start` spawned directly by a harness with no Minsky parent is
covered by nothing, and retains the in-process ceiling only.

## Disconnect-tracker integration

The inner Minsky server's disconnect-tracker is unaffected
by the proxy layer. The tracker discriminates:

- **`cause: "staleness_exit"`** — intentional exit from the staleness mechanism. Not
  escalation-eligible. The proxy's respawn absorbs the visible effect, but the tracker
  still records the event if the inner server fires its staleness-exit cause before
  calling `process.exit(0)`.

- **`processRole: "main_session"` vs. `"helper"`** — determined by tool-call count at
  disconnect time. The inner server increments its counter in `CallToolRequestSchema`
  handler on every tool call. Because the proxy forwards tool calls verbatim over the
  raw pipe, the inner server sees the same tool calls it would see without the proxy.
  `processRole` classification is unaffected.

- **`uptimeMs`** — measured from the inner server's own process start, not the proxy's.
  Each respawned child has a fresh uptime counter.

**The proxy is not invisible for non-clean exits.** The claim
above ("unaffected by the proxy") holds only for the routine case. The proxy
ALSO records its own disconnect event — under a distinct
`serverName: "minsky-proxy"` bucket, so it never merges into or skews the
inner server's own cause-distribution stats — whenever a child exit is
anything other than a clean `code === 0, signal === null` exit. This closes
a real gap: a SIGKILL death gives the inner server zero opportunity to run
ANY code, including its own disconnect-tracker call, so without the proxy's record
such a death would produce no log entry at all (not even `"unknown"`). The proxy,
running in a separate OS process, reliably observes `code`/`signal` regardless
of how the child died, and additionally captures a bounded stderr tail and
the last outbound transport line as diagnostic breadcrumbs. See
`.minsky/rules/mcp-disconnect-cadence.mdc` §"Diagnostic fields" and cause
class 6 for the full field/cause reference; `src/mcp/stdio-proxy/proxy.ts`'s
`classifyExitForDisconnectLog` and `onChildClose` for the implementation.

Net effect: staleness exits still appear as `cause: "staleness_exit"` from the
inner server and are not escalation-eligible; genuine long-lived-session
closures (the user kills the proxy with SIGTERM) are tracked correctly by the
inner server's last instance; and exits the inner cannot self-report (SIGKILL,
abrupt crashes) are now captured by the proxy instead of silently vanishing.

## CLI opt-in

The proxy is an opt-in alternative to `minsky mcp start`. Switch by editing the
`minsky` server entry in `~/.claude/settings.json`:

```jsonc
{
  "mcpServers": {
    "minsky": {
      "command": "minsky",
      "args": ["mcp", "proxy"], // was: ["mcp", "start"]
    },
  },
}
```

No other configuration is required. The proxy spawns `minsky mcp start` as its default
child command; the `--child-command` and `--child-args` flags on `minsky mcp proxy` are
available for non-default setups (e.g., pointing at a dev build or a different binary).

The CLI registration lives in `src/mcp/stdio-proxy/cli.ts` (`createProxyCommand()`).
It is mounted as `mcp proxy` in `src/commands/mcp/index.ts` alongside `mcp start`.

## `minsky mcp shim` — the HTTP-daemon transport's stdio bridge

ADR-038 replaces the child-process-respawn model this doc otherwise describes with a
**shared HTTP daemon**: one long-lived `minsky mcp start --http` process per machine,
fronted by one thin stdio-to-HTTP bridge per conversation. `minsky mcp shim` is that
bridge — it is NOT `minsky mcp proxy` with a new name; it does not spawn or supervise a
child process at all. It reads newline-delimited JSON-RPC from stdin, forwards each
message to the daemon over HTTP, and writes the daemon's response back to stdout.

**Usage:**

```
minsky mcp shim --url <daemon-url> [--token-file <path>]
```

| Flag / env var                                 | Default                                         | Purpose                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--url` / `MINSKY_SHIM_DAEMON_URL`             | `http://127.0.0.1:48765/mcp` (ADR-038 §4)       | The daemon's Streamable-HTTP MCP endpoint.                                                               |
| `--token-file` / `MINSKY_LOCAL_MCP_TOKEN_PATH` | `~/.config/minsky/local-mcp-token` (ADR-038 §5) | Static bearer token file the shim attaches to every request; absent file → unauthenticated (dev daemon). |

**What it preserves from the proxy:** the exact conversation-identity injection semantics
(`_meta["io.minsky/agent_id"]` stamped on `tools/call` from `CLAUDE_CODE_SESSION_ID`, never
overwriting an already-declared value) — see `src/mcp/shim/identity.ts`'s docblock for why
that logic is duplicated rather than imported from this doc's `conversation-identity.ts`.

**What it does NOT do:** spawn a child process, augment `tools/list`, or expose
`__proxy_restart_server` — none of those apply to a shared daemon a shim merely bridges to.
It DOES track `Mcp-Session-Id` across requests, transparently re-initialize the session
after a daemon restart invalidates it, and send an explicit `DELETE` on the session at
shutdown. Within the shim retry window it retries only explicit connection refusals and
daemon responses that reject an unknown transport id (including `Retry-After` delays that
fit inside the caller's budget). A reset or timeout before response headers is reported
once as delivery unconfirmed without resend. A failed automatic re-initialization surfaces
as `session-lost`; the next call may start a fresh shared handshake.

**Thinness is load-bearing, not incidental.** The entire resource case for the shared-daemon
topology rests on this process staying near the Bun runtime floor (~34MB shipped, vs. ~55MB
for `minsky mcp proxy`, which imports the full CLI bundle). `scripts/cli-entry.ts` — the
`minsky` bin script — intercepts `mcp shim` before any of the normal CLI's bundle-import
logic runs, and imports a SEPARATE build artifact (`dist/mcp-shim.js`, built by
`scripts/build.ts`) instead. `src/mcp/shim/rss-budget.test.ts` is a
committed merge gate, not a decorative test, for exactly this reason.

**Status:** built; not wired into the Claude Code config by default — that
swap, plus one-command revert, is `minsky setup local-http`. The daemon itself
(fixed port, conflict detection, bearer-token generation) is a separate piece. `minsky mcp proxy`
is unaffected and keeps working during coexistence.

**Full design/rationale:** `docs/architecture/adr-038-local-shared-mcp-daemon-architecture.md`.
**Implementation:** `src/mcp/shim/{entry,main,client,identity,sse,token,protocol}.ts`.
**E2E verification:** `scripts/verify-mcp-shim-e2e.ts`.

## What this is NOT

**Not a generic MCP proxy.** The proxy is Minsky-specific. It injects one Minsky-defined
meta-tool (`__proxy_restart_server`), interprets the `tools/list` response format, and
handles the Minsky-specific staleness-exit cause classification. A general-purpose MCP
reverse proxy would be a different artifact.

**Not an HTTP transport migration.** The proxy operates strictly on the stdio transport
that Claude Code uses. HTTP daemon mode is a parallel effort that would
replace the stdio transport entirely, giving the server a persistent process regardless
of client connections. For users who switch to the HTTP transport, the proxy becomes unnecessary.

**Not in-place hot-module reload.** The HTTP-daemon RFC's Shape 3 (a deferred design alternative) would
reload Minsky's source modules in-process without restarting the server process at all.
The proxy is a coarser mechanism: full child-process respawn with a brief gap (roughly
`RESPAWN_DELAY_MS` plus spawn time) between the OLD process actually exiting and the
FRESH child confirming readiness, during which no tool calls can be served. This is
distinct from — and much shorter than — the pre-exit drain window (above), which now serves requests normally rather than blocking them. Shape 3 would
eliminate the post-exit gap too but requires significantly more implementation work.

**Not multi-tenant.** The proxy manages exactly one inner-server child at a time. It
does not multiplex multiple clients or route requests across multiple child instances.
Each `minsky mcp proxy` invocation manages one child process.

## Cross-references

- **Staleness-exit mechanism** — the inner Minsky server's `triggerStaleSignal()`
  function that causes the clean `process.exit(0)` the proxy absorbs.
- **Disconnect-tracker** — measurement layer, cause classification, and process-role
  discrimination that remain unaffected by the proxy.
- **Sibling nudge hook** — a complementary mechanism that nudges the agent to
  call `__proxy_restart_server` when it detects a staleness exit during a tool call.
- **HTTP daemon RFC** — the parallel effort that would make the proxy
  unnecessary for users willing to switch transport.
- **Planning-time gate** — `/plan-task` check that catches tasks
  attempting to edit Minsky source without the proxy or an HTTP-daemon in place.
- **Drain-before-exit** — in-flight request counter + idle-gap sequencing so a
  staleness exit doesn't orphan a concurrent sibling call; the drain window serves NEW requests
  normally instead of surfacing MCP error -32603. The proxy-side unknown-cause
  instrumentation (`classifyExitForDisconnectLog`, stderr-tail capture, the
  `minsky-proxy` disconnect-log bucket) is described above; see
  `.minsky/rules/mcp-disconnect-cadence.mdc` for the disconnect-after-subagent-dispatch pattern
  and the stdout-pollution-into-stdio cause class (class 5).
- [MCP signaling spike findings](https://app.notion.com/p/439937f03cb481629fa3f047294af205) (archived in Notion) — spike: empirical survey of
  signaling surfaces and why none of them provided a clean solution without the
  supervisor-below approach.
- **`src/mcp/stdio-proxy/proxy.ts`** — `MinskyStdioProxy` class: core supervisor
  implementation, Transform stream wiring, respawn logic, signal handlers.
- **`src/mcp/stdio-proxy/tools.ts`** — `augmentToolsListResponse()`,
  `isProxyRestartRequest()`, `makeToolCallResponse()`, `PROXY_RESTART_TOOL_ENTRY`.
- **`src/mcp/stdio-proxy/cli.ts`** — `createProxyCommand()`: CLI subcommand registration.
- **`src/mcp/stdio-proxy/index.ts`** — public re-exports.
- **`tests/mcp/stdio-proxy/proxy.test.ts`** — supervisor lifecycle tests.
- **`tests/mcp/stdio-proxy/tools.test.ts`** — tool augmentation and intercept tests.
