# Grok Build storage discovery

Durable record of supported, authorized discovery and read paths for Grok Build
clients. This memo records storage layout, conversation ID grammar, Agents Window
JSONL structural keys, unsupported sources, missing fields, and access limits.
It quotes no conversation body.

Observation results below are transcribed from the parent Discovery record of
2 January 2027. This write-up did not re-open live Grok stores or conversation
files. A later authorized discovery may refresh CLI layout; that is a separate
step.

## Method

The parent Discovery pass of 2 January 2027 performed a read-only inventory on
this Mac (`GROK_HOME` default `~/.grok`). Warrant for on-disk observation is that
record, not a fresh live read. This memo does not ingest, tail, copy, or quote
live Grok or Cursor conversation files.

Vendor CLI layout was read from the public sessions guide
(`https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md`)
and from the bundled copy at `~/.grok/docs/user-guide/17-sessions.md`. That guide
describes CLI sessions under `~/.grok/sessions/`. It does not describe Agents
Window `agent-transcripts/` layout. Docs are not proof of the installed CLI tree.

In-repo reference reads (not live Grok stores):

- `packages/domain/src/transcripts/transcript-source.ts`: `TranscriptSource`,
  `SUPPLIED_HARNESSES` is `codex` and `antigravity` only. `RETAINED_TYPES` and
  `isRetainedClaudeLine` are Claude-shaped.
- `packages/shared/src/constants.ts`: `looksLikeConversationId` accepts a UUID or
  `agent-a` plus 16 hex characters.

## Storage-path matrix

| Surface                                 | Root                                  | Project key                                                                         | Conversation artifact                                                                     | Observed on this Mac (parent record)                                                        |
| --------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Grok Build Agents Window (desktop host) | `~/.grok/agent-host-daemon/projects/` | `Users-edobry-Projects-minsky` (workspace path with leading `/` dropped, `/` → `-`) | `agent-transcripts/<id>/<id>.jsonl`; subagents under `<id>/subagents/<subagent-id>.jsonl` | 45 parent transcript dirs for minsky; also `agent-tools/`, `terminals/`, `assets/` siblings |
| Grok terminal / CLI                     | `~/.grok/sessions/<url-encoded-cwd>/` | encoded cwd group                                                                   | per-session `updates.jsonl`, `chat_history.jsonl`, `summary.json`                         | No `updates.jsonl` or `summary.json` under the minsky cwd; CLI UNVERIFIED                   |
| Legacy Cursor editor                    | `~/.cursor/projects/`                 | `Users-edobry-Projects-minsky`                                                      | Cursor-native `agent-transcripts/` when present                                           | No `agent-transcripts/` dir; only `canvases/`, `mcps/`, `terminals/`                        |
| Host metadata (not transcript)          | `~/.grok/agent-host-daemon/`          | —                                                                                   | `daemon.json`, `data.sqlite`, `mcp/`, `cursor_agent_stores/`                              | Present; not an ingest source                                                               |
| Install / agent identity                | `~/.grok/agent_id`                    | —                                                                                   | single-line UUID                                                                          | Present; machine-scoped, not a conversation id                                              |

A missing CLI session under the minsky cwd is UNVERIFIED. It is not evidence that
the CLI format is absent. Docs describe `updates.jsonl` as the authoritative
conversation log; that claim stays unverified on this Mac until a local CLI
session exists under the minsky cwd.

Primary incremental-read target on this workstation, per the parent record, is
the Agents Window tree, not CLI `updates.jsonl`.

Shared with Cursor: the project-key encoding (`Users-edobry-Projects-minsky`) and
the directory name `agent-transcripts/` as a Cursor-shaped layout. Distinct from
Cursor: Grok Build Agents Window stores that tree under
`~/.grok/agent-host-daemon/projects/`, while `~/.cursor/projects/` on this Mac
had no `agent-transcripts/` directory. A legacy Cursor alias is a clue only.

## Conversation ID grammar

Grammar below is taken from observed directory and file names in the parent
Discovery record, not from docs alone.

1. **Agents Window chat id.** Lowercase RFC-4122 UUID, 36 characters, hyphenated
   `8-4-4-4-12`. Directory name equals the JSONL basename (`<id>/<id>.jsonl`).
   Subagent file name is the subagent id. Observed on holder
   `d8cd8168-34cb-4c70-9256-5823db8eb0ed` and subagent
   `b21f3f53-e4cb-4218-b749-ba2754d5421c`.
2. **CLI id.** Vendor guide: UUIDv7 when host-generated; a client may supply
   `-s <id>`. Treat as UUID grammar unless later local proof shows otherwise.
   CLI remains UNVERIFIED on this Mac. CLI `updates.jsonl` stays UNVERIFIED until
   a local session exists.
3. **Cockpit.** UUID-shaped Agents Window ids match `looksLikeConversationId`.
   Harness-label policy stays with later routing work, not this memo.
4. **Live-process identity.** `MOLTEN_GLASS_SESSION_ID` identifies the live
   process. Do not assume it equals the on-disk id without a correlation test.
   Correlation is out of scope while live collection is forbidden.

## Agents Window JSONL line shape

Structural keys only. No conversation body is quoted or checked in.

Top-level keys observed: `role` (`user` | `assistant`); `message.content[]`
blocks with `type` `text` | `tool_use` (`name`, `input`; optional `id` on the
block). This is not Claude Code top-level `type` / `uuid` / `timestamp`.

Sample counts on the holder file in the parent pass: about 300 assistant lines
and 51 user lines; about 2031 `tool_use` blocks and 307 `text` blocks. Zero
`tool_result` content blocks across the 45 minsky Agents Window JSONL files in
that pass (0 files matched). Tool outcomes may appear only in later assistant
prose or in a channel not exported to this JSONL. A later decoder must not
assume Claude-style `tool_result` rows without a falsifying read.

Compaction siblings `compaction/segment_*.md` plus `INDEX.md` may sit beside the
JSONL. Raw JSONL remains present alongside those files.

No per-line timestamps were recorded in the parent Discovery of this export.
Ordering evidence available from that pass is file order.

## Unsupported sources, missing fields, access limits

Unsupported or non-ingest sources named by the parent record:

- Host metadata under `~/.grok/agent-host-daemon/` (`daemon.json`, `data.sqlite`,
  `mcp/`, `cursor_agent_stores/`) is not a transcript ingest source.
- `~/.grok/agent_id` is machine-scoped install identity, not a conversation id.
- CLI `chat_history.jsonl` is model-request history in the vendor guide, distinct
  from `updates.jsonl`. Neither file was observed under the minsky cwd.
- Legacy Cursor `~/.cursor/projects/` had no `agent-transcripts/` directory.
- Compaction markdown is summary offload, not the raw turn stream.

Missing fields:

- Absent `tool_result` rows on Agents Window JSONL.
- No per-line `timestamp` or `uuid` recorded on that export.
- Tool outcome content is unavailable from the exported JSONL when no result row
  exists. Later assistant prose is not a tool outcome.
- Whether desktop JSONL is complete for MCP tool results, or only for UI-selected
  tools, was left open: a subagent sample used `Shell` / `Read`; a parent chat
  used the legacy `exec` tool name.

Access limits:

- This memo did not re-open live Grok stores or conversation files.
- Live collection, ingest, decoder implementation, persistence, and Cockpit
  registration are out of scope here.
- CLI `updates.jsonl` proof waits until a local session exists under the minsky
  cwd.
- `MOLTEN_GLASS_SESSION_ID` correlation to the on-disk id is unauthorized while
  live collection is forbidden.
- Credential files, MCP approval stores, and client configuration are not
  transcript sources.

## Fixture needs for the later decoder

This memo records fixture needs only. It adds no fixture files.

Later decoder fixtures stay synthetic under
`packages/domain/src/transcripts/fixtures/grok-build/` (path TBD at decoder
implementation). Shape: Agents Window JSONL, not CLI `updates.jsonl`, until CLI
proof lands.

Required cases:

- holder-minimal alternating user/assistant text
- mixed `tool_use` names (`Shell`, `Read`, legacy `exec`)
- reverse-order calls with no `tool_result` (unknown outcomes)
- subagent path metadata
- worker vs human user lines
- colliding native id across harness/project
- truncated last line
- repeated identical stream
- secret-shaped strings in text and `tool_use.input`

Optional: compaction metadata stub. Reserve the name `cli-updates.jsonl`; withhold
content until CLI proof.

## In-repo adapter notes

A later Grok path should implement `TranscriptSource` rather than apply Claude
`RETAINED_TYPES` blindly. `discoverSessions` would walk
`agent-transcripts/*/*.jsonl`; `isSubagent` is true when the path contains
`/subagents/`. Do not add `grok_build` to `SUPPLIED_HARNESSES` in this discovery
step. Later ingest, if authorized, lands raw lines in the insert-only
`transcript_lines` table described by ADR-045. This memo does not change that
mechanism.

## What this memo does not do

No live Grok collection. No ingest. No decoder. No change to
`transcript-source.ts`. No quoting of conversation bodies.
