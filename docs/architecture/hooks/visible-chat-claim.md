# visible-chat-claim

PostToolUse advisory. After a successful `tasks_spec_patch`, `tasks_spec_search_replace`, `tasks_edit`, `memory_create`, or `memory_patch`, scans the authored text for sentences that claim a message was sent to the principal in chat. Visible evidence is assistant transcript lines whose content blocks are plain `text` (not reasoning) in the ten minutes before the write.

When no visible message could substantiate a claim, the hook injects `additionalContext` quoting the sentence. The write is never denied.

Matching requires at least one distinctive subject token from the claim (generic words such as
`written` do not count). A visible line must contain that token. Subagent writes are judged
against the subagent transcript only. Dry-run tool results are ignored.

Override: `MINSKY_SKIP_VISIBLE_CHAT_CLAIM`.
