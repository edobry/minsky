# Cloud key tool

`PreToolUse` and `PostToolUse` hook (`.minsky/hooks/cloud-key-tool.ts`) for the Minsky
connector's tool `session_tailnet_key`, which is to hand a Claude cloud machine the key for
the private network.

**State: a trial.** The tool does not exist yet. The hook acts on one call only: `debug_echo`
with the message `minsky-cloud-trial`, in a cloud session (`CLAUDE_CODE_REMOTE=true`). It
allows that call without a permission question and replaces the answer with one line:

    minsky-cloud-trial: tool=<name>; mcp_server.name=<name|absent>; mcp_server.source=<source|absent>; tool_response=<form>

The line holds nothing of the answer's content. Every other call, and every call outside a
cloud session, is left as it is.

Its entries in `.claude/settings.json` are its own: the allow cannot come from a permission
rule, which has to name the server exactly, and the dispatchers cannot give it. It writes no
fire log and needs no installed package.
