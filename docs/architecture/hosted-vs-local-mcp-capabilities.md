# Hosted vs. local MCP server capabilities

Minsky runs the same MCP tool surface in two deployment shapes that do **not**
have the same capabilities. An agent that loses its local server and reaches for
the hosted one (or vice-versa) needs to know which operations only the local
server can fulfill. This document is the reference for that split.

## The two servers

|                     | **Local** (`minsky mcp start`, stdio)                     | **Hosted** (`minsky mcp start --http`, Railway) |
| ------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| Transport           | stdio (per-session subprocess)                            | HTTP (long-lived container)                     |
| `git` binary        | present (developer machine)                               | **absent** — the runtime image ships no `git`   |
| Session workspace   | on local disk under `~/.local/state/minsky/sessions/<id>` | **none** — ephemeral container, no clones       |
| Repo backend source | local `.git` + `.minsky/config.yaml`                      | `.minsky/config.yaml` only                      |
| Task DB             | shared (Supabase)                                         | shared (Supabase) — same data                   |

The hosted image's missing `git` is **intentional, not drift**. The root
`Dockerfile` bundles the server (`bun build --target=bun --outdir=dist
--entry-naming minsky.js --sourcemap=external --minify src/cli.ts`) specifically
to remove the runtime `git` dependency; the server reads
its repo backend from `.minsky/config.yaml`, not from `git`. See the `Dockerfile`
comments and `docs/architecture/bundling.md`.

Consequence: hosted is an **HTTP-MCP / metadata-only surface**. It can serve task
and session _metadata_ (shared DB) and GitHub-API-backed reads, but it cannot
create, mutate, or run anything inside a local session workspace.

## What works on hosted vs. local-only

**Local-only** (require `git` and/or a session workspace — these fail on hosted):

- All `git.*` commands (`git_log`, `git_commit`, `git_push`, `git_clone`,
  `git_diff`, `git_status`, `git_stash*`, `git_merge`,
  `git_checkout`, `git_pull`, `git_blame`, `git_search`, `git_restore`,
  `git_reset`, `git_conflicts`). Hosted has no `git` binary and no local repo.
- Session creation / mutation / execution: `session_start`, `session_commit`,
  `session_update`, `session_exec`, `session_edit_file`, `session_pr_create`,
  `session_pr_merge`, `session_pr_edit`, `session_cleanup`, `session_repair`,
  `session_review`, `session_conflicts`, `session_apply_post_merge_state_sync`.
- Session **file** tools registered outside the shared-command registry
  (`session_read_file`, `session_write_file`, `session_search_replace`,
  `session_move_file`, etc.). On hosted these currently fail with a filesystem
  `ENOENT` (the workspace doesn't exist) rather than the documented capability
  error — extending the documented error to that path is not handled yet.

**Local-only for another reason** (needs a program the hosted image does not have):

- `principal_compose` starts the `claude` CLI, which the hosted image does not install. The
  hosted server still lists the tool, because the capability guard described below covers only
  `git.*` and session commands. A call there is not rejected with the capability error; it
  answers `composed: false` with the reason `could-not-start`. See
  `docs/architecture/principal-compose.md`.

**Hosted-OK** (DB- or GitHub-API-served reads; no workspace access):

- `session_get`, `session_list`, `session_dir`, `session_search`,
  `session_inspect`
- `session_pr_list`, `session_pr_get`, `session_pr_checks`
- All non-session, non-git metadata/config/task tools (`tasks_*`, `config_*`,
  `rules_*`, `memory_*`, etc.), except `principal_compose` (above)

### Git attribution in `session_commit` responses

MCP clients may store tool results in conversation history. To keep Git author details out
of the response metadata, `session_commit` now omits `authorName` and `authorEmail`.
If your client used those fields, use the returned `commitHash` to look up the author in
the same Git repository. Git history and the author shown by `minsky session commit`
are unchanged. Commit messages and other free text can still contain names or addresses.

## How the boundary is enforced

`packages/domain/src/configuration/guard.ts` → `guardHostedCapability(commandId)`,
called from `guardProjectSetup` (which every shared-registry command passes through
at `src/adapters/mcp/shared-command-integration.ts`, before dispatch). When the
server is in hosted mode (`setHostedMode(true)`, set when started with `--http`):

- every `git.*` command, and
- every `session.*` command **not** in the `HOSTED_SAFE_SESSION_COMMANDS`
  allowlist,

is rejected with a `ValidationError` naming the command and pointing the caller at
the local `minsky mcp` server — **before** it reaches the `git clone` / workspace
access that would otherwise fail with the opaque `/bin/sh: 1: git: not found`.

The allowlist is **fail-closed**: a new session command is unsupported-on-hosted by
default until it is verified to be DB/API-only and added to
`HOSTED_SAFE_SESSION_COMMANDS`. This is deliberate — a false _allow_ reaches the raw
`git: not found`, the exact bad UX this guard removes; a false _block_ only returns a
clean "use the local server" message.

## Why not just install `git` on hosted?

Considered and rejected. Installing `git` (and `bun`/`gh`) into the hosted
image would contradict the deliberate bundling architecture that removed the runtime
`git` dependency, and hosted has no local-disk session model to clone _into_ in the
first place — session storage is local-filesystem by design (out of scope:
migrating session storage off the local filesystem). The
documented-error path is the correct fix for the capability gap.

## A third boundary: MCP protocol capabilities across the shim

Everything above is about MINSKY's capabilities — which of our commands a server will
run. There is a second, independent capability axis: the **MCP protocol's own**
client-capability negotiation, declared in the `initialize` handshake. The two are
unrelated mechanisms and fail in different places, so they are documented separately.

With `.mcp.json` pointing at `minsky mcp shim` (ADR-038), a local
connection is not client-to-server — it is client → shim → daemon. **The shim is
one-directional**: it reads a line from stdin, POSTs it, and writes the responses back.
It opens no GET/SSE stream and holds no correlation table. So a **server-initiated
request** outside a running call has no path to the client.

When the declaration was forwarded verbatim, the shim also read the whole response before
forwarding any of it, so a request sent inside the response stream could not surface until
that stream closed, which could not happen until the request was answered. Every
`direction.decide` ask was routed to the MCP elicitation transport and blocked the calling
agent for minutes. The shim now forwards each message as it arrives, so such a request
reaches the client. Whether its answer finds the way back is not tested.

So `src/mcp/shim/capabilities.ts` **removes `elicitation` from the declared set as the
`initialize` frame crosses the shim.** The principle is that a capability declaration
describes a CONNECTION, not a client program: the MCP spec's normative sentence is
"Clients that support elicitation MUST declare the `elicitation` capability during
initialization", and its model has a client and a server on one wire with no
intermediary. Through this connection, elicitation is not supported.

Two things worth knowing when reading that file:

- **The narrowing is minimal on purpose.** `sampling` and `roots` are also
  server-initiated and equally unservicable here, and are deliberately left declared —
  nothing in this repo calls them, so removing them would change what a connection
  reports without fixing anything. The admission test is "server-initiated **and**
  actually called here."
- **It is not a verdict against elicitation.** Once the shim is shown to carry
  server-initiated requests and their answers, deleting the transform restores the
  capability with no other change.

Routing consequence for asks: with elicitation undeclared, the ADR-008 router falls
through to the static kind→transport binding, so `direction.decide` goes to the
operator inbox. That is Shape B's specified fallback ("async or host-doesn't-support-it
→ write to the Inbox queue"), not a degradation of it.

A related fix is independent of the narrowing above: capabilities are resolved per CallTool
request from the connection that made the call (`SingleConnectionCapabilityRegistry`), rather than
from a registry that answers for the whole daemon process. Without that, one connected
elicitation-capable client would influence routing for asks filed by others. The fleet-wide class
survives as `MCPConnectionTracker`, named so it cannot be reached by a caller expecting caller
scope.

Keep the pair in view: the shim narrowing and per-connection resolution are two independent fixes
for one symptom. The narrowing stops THIS client advertising a capability its transport cannot
carry; per-connection resolution stops ANOTHER client's advertisement deciding this caller's route.
Either alone leaves the deadlock reachable — with only the narrowing in place, `direction.decide`
still hung ~330s.

## Cross-references

- `docs/architecture/adr-038-local-shared-mcp-daemon-architecture.md` — the shim topology
- `src/mcp/shim/capabilities.ts` — the narrowing, with its admission test
- `docs/architecture/bundling.md` — the bundling that removed runtime `git`
- `docs/architecture/stdio-proxy.md` — the stdio respawn proxy that fixed the disconnect class
  motivating the hosted fallback
- `packages/domain/src/configuration/guard.ts` — the guard implementation
