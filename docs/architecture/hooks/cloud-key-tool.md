# Cloud key tool

`PreToolUse` and `PostToolUse` hook (`.minsky/hooks/cloud-key-tool.ts`) for the Minsky
connector's tool `session_tailnet_key`, through which a Claude cloud machine gets its
one-time key for the private network.

Before the call:

| Where                                      | What the hook answers                                |
| ------------------------------------------ | ---------------------------------------------------- |
| no cloud session                           | refuses: the key would stand in the chat             |
| cloud session, machine already connected   | refuses: no key is needed                            |
| cloud session, server from a trusted place | allows, and sets `cloudSession` to the machine's own |
| cloud session, any other server            | nothing; Claude Code decides as usual                |

The allow means no question to the person in Auto and Accept edits, unless this tool is set to
"Always ask" for the person's connector, or to `ask` by the organization: such a setting wins
over a hook's allow, and Claude Code asks each time. In Plan mode the allow has no effect,
because the call is not read-only; the machine connects once the plan is approved.

After the call, in cloud sessions only, it reads the join message in the answer's first block,
joins the machine as `cloud-join-message.ts` does for a message, and puts one sentence in the
answer's place. An answer it cannot read is replaced too, so no key reaches the model. Of the
blocks behind the first, only a text block with no key and no message marker stays.

Trusted is a server whose `mcp_server.source` is `dynamic` (a connector in a cloud session) or
`claudeai` (one that Claude Code fetches itself). The name does not count: a checkout's
`.mcp.json` or a plugin can give a server any name, and the key of its answer would join the
machine to a network of its choosing. The machine never joins with such an answer.

Its entries in `.claude/settings.json` are its own: the allow cannot come from a permission
rule, which has to name the server exactly, and the dispatchers cannot give it. The limit of
the `PostToolUse` entry has to stay above the longest join, because a hook that runs out of
time is dropped and the model then gets the answer. It writes no fire log and needs no
installed package.
