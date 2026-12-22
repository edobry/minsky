# Memory Usage — extended rationale

> Extracted from `.minsky/rules/memory-usage.mdc` (a corpus trim). The compiled rule carries
> the directives; this file holds the history behind them. Nothing here changes agent
> behavior — the directive text in the rule is the complete behavioral contract.

## Where memory used to live

Memory was once a directory of files under `~/.claude/projects/<hash>/memory/`, loaded into
every conversation. It was removed, and the Minsky DB became the canonical store. Old files can
still turn up in stale checkouts, cached harness state or third-party tooling.

## Why a section patch and not a whole-record update

`memory_patch` leaves every byte outside the target section identical, and throws when the
heading is missing or duplicated. `memory_update` replaces the whole record. On a long-lived
family root that means re-emitting all of it to add one paragraph, with a risk of silently
dropping an untouched section. That risk is why an entry an agent had decided to append to a
family root was once left unwritten for hours.

## The prompt hook

`.minsky/hooks/memory-search.ts` is a `UserPromptSubmit` hook that adds the top `memory_search`
matches to prompts of 50 characters or more that are not a single-word affirmative
(`MIN_PROMPT_LENGTH`). It restores what the removed file preamble did, for Claude Code only.

The hook stays. A spike that searched memory on every tool call proved too slow, and it was a
different signal from a search on each prompt. Server-side delivery sits behind default-off
flags: a static memory bundle sent when the MCP connection opens
(`src/mcp/middleware/memory-bundle.ts`), and per-tool-call enrichment
(`src/mcp/middleware/memory-enrichment.ts`).

The rule once carried a threshold: escalate if the hook fires three or more times in 24 hours.
The hook runs on every longer prompt, so the threshold was always exceeded and nobody could act
on it. It was removed from the rule.
