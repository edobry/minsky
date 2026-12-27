# Ask-Permission Bridge

PreToolUse hook on `Bash` + `mcp__minsky__session_exec` that lets an **operator-approved Ask
authorize the corresponding action** at the harness permission layer. Without it, an approval
routed through the Ask substrate would still hit a second, manual approval at the Claude Code
auto-mode classifier, which cannot see Ask contents; the operator would have to hand-type the
literal command after approving it.

## Mechanism

1. **Issuance** — `bun scripts/grant-ask-action.ts --ask <askId> --command-exact "<cmd>"`
   (or `--command-pattern <regex>`; `--tool` defaults to `Bash`; `--ttl-minutes` defaults
   to 15). The script verifies the ask server-side BEFORE writing a grant to
   `~/.local/state/minsky/ask-grants.json` (`.minsky/hooks/ask-grant-store.ts` — the third
   instance of the ADR-028 D5/D8 file-based grant-store pattern, adding one-shot
   `consumedAt` marking). Overbroad patterns (fewer than 12 literal chars after stripping
   regex metacharacters) are refused — a `.*` grant would be a standing capability, which
   this store must never hold.
2. **Decision** — on a matching tool call, `ask-permission-bridge.ts` re-verifies the
   referenced Ask server-side via `minsky tools asks list` (`.minsky/hooks/ask-verification.ts`):
   the ask must exist among recent responded/closed asks, have kind `authorization.approve`,
   `response.responder === "operator"` (agent/policy/timeout responders refused — the
   self-respond vector; see [What `operator` proves](#what-operator-on-an-answer-proves)), and an approving response value (`{ approved: true }`-shaped;
   conservative default is NOT approving — the inbox `{ message }` payload does not qualify,
   so approval flows through the cockpit's approve control, or through a yes he typed in a chat
   that Minsky found there itself; see below).
3. **Allow** — the grant is consumed (one-shot, BEFORE the decision is emitted), a
   best-effort `hook.fired { decision: "overridden" }` audit event links askId → tool call,
   and the hook emits `permissionDecision: "allow"` with an audit reason naming the askId.

## Decision ladder (fail-safe by construction)

| Situation                                        | Outcome                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Subagent invocation (`agent_id` present)         | silent defer                                                                       |
| Tool not Bash/session_exec, or no command string | silent defer                                                                       |
| Grant store unreadable                           | defer + stderr warning                                                             |
| No matching unconsumed/unexpired grant           | silent defer (the common path)                                                     |
| Ask verification UNAVAILABLE (CLI/DB down)       | defer + warning — never allow on unverifiable state                                |
| Grant matched, ask verification NEGATIVE         | **DENY + loud warning** (fabrication signal; grant left unconsumed for inspection) |
| Grant matched, ask verified, consume race lost   | defer + warning                                                                    |
| Grant matched + verified + consumed              | **ALLOW** + audit                                                                  |

Per the vendor hook contract (https://code.claude.com/docs/en/hooks), exit 0 with no output
means "no decision" — the normal permission flow applies. The harness combines PreToolUse
decisions with deny outranking allow, so the bridge structurally cannot bypass other guards
(git/gh CLI ban, bypass-merge guard): it only preempts the permission classifier when no
other hook denies.

## Composition with bulk mutations

`tasks_bulk-edit`'s dry-run mints a scope token binding the approved change set; the
operator-facing Ask carries that token; the grant's command pattern includes the exact
execute command (token embedded), so the bridge allows only that execute call — and
`tasks_bulk-edit`'s server-side drift check remains an independent second control.

## Registration

Standalone `settings.json` matcher block (NOT `GUARD_REGISTRY`/dispatcher): the dispatcher's
deny-aggregation contract does not carry `permissionDecision: "allow"` outputs — mirrors
`parallel-work-guard.ts`'s standalone registration. The matcher names the server `minsky`, unlike
the other matchers for Minsky tools: a server name does not prove that the server is Minsky, so for
`session_exec` under any other name the bridge does not run and the normal permission flow applies.
Source in `.minsky/hooks/`; compiled to
`.claude/hooks/` via `minsky compile --target claude-hooks`.

## What `operator` on an answer proves

Minsky decides the name on an answer; the caller cannot. An answer over MCP is stored under the
agent's own id, also when it asks for `operator`, with one exception: the call names a chat and
words the operator typed there, and Minsky finds the message itself (`chat`, last row). So an agent
cannot approve its own request by mistake, and what it says the operator said in chat counts only
when Minsky has verified the original reply. Each answer also stores which way it came in
(`response.answeredVia`):

| `answeredVia`       | How it came in                                                  | Name on it                                               |
| ------------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| `cockpit-local`     | The Cockpit, let in by the daemon's token                       | `operator`                                               |
| `cockpit-remote`    | The Cockpit, let in by the owner's Tailscale sign-in or passkey | `operator`                                               |
| `client-dialog`     | A question that the agent's client showed to its user           | `operator`                                               |
| `cli`               | `minsky asks respond`                                           | The agent in a Claude Code or Codex shell, or `operator` |
| `principal-channel` | The phone chat channel                                          | `principal-channel`                                      |
| `mcp`               | A Minsky tool call                                              | The agent                                                |
| `chat`              | A Minsky tool call that names a chat and his words there        | `operator`, once Minsky found the words itself           |

For `chat`, the reply must come after the Ask and its last edit. For Claude, Minsky reads the
named conversation file and looks up a message the app marks as sent by a person.

For Codex Desktop, Minsky reads the ingested conversation in Postgres. One direct composer
reply must follow the exact question and its Ask number or link. The server must confirm that
the stored evidence is current and keep the source stable until the decision commits. A queued
or relayed message, a withdrawal, or a capture service that cannot provide this guarantee leaves
the Ask open. Automatic Codex capture is off. The answer command cannot start an import.

In both cases Minsky reads the complete message. An approval is stored only when the message
asks nothing and every part of it is known to be harmless there (agreement, the option's or the
title's own words, a few fillers, plain punctuation). An emoji, a symbol, quoted text or a code
block in it means that nothing is stored. An option whose value approves is read this way whatever
its label says.
The rules are in the
[command reference](../../asks-mutation-command-reference.md#asks_respond--whose-answer-is-recorded).
In every other case nothing is recorded under any name and the ask stays open.

**What it does not prove.** Every program on the operator's machine runs with the operator's rights.
One that sets out to cheat can still answer as `operator`: through the local Cockpit, by imitating
the headers of the remote one on its local port, from a shell without the agent's variables, or by
altering the local records or imitating the Desktop client.
`answeredVia` is therefore a record of the path and no proof of the person. A proof would need
something only the operator can do for each answer, such as a passkey; that is not built.

Every grant, every allow and the ask itself are recorded (store file, `hook.fired` event, permission
reason), so a forged approval can be found afterwards.

## Cross-references

- `tasks_bulk-edit` — bulk-mutation primitives (the dry-run token grants bind to)
- The capability-escalation loop RFC (the authz-failure sibling; its Out-of-scope
  explicitly excludes harness-side classifier denials, which is exactly this hook's surface)
- ADR-028 D5/D8 — the grant-store pattern lineage
- Auto-classifier denials are stateless (the failure class this closes)
- A permission denial is a route not taken (the confused-deputy guardrail)
