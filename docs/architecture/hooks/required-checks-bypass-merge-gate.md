# Required-Checks Bypass-Merge Gate

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

`.claude/hooks/require-checks-on-bypass-merge.ts` (source:
`.minsky/hooks/require-checks-on-bypass-merge.ts`) is layer 2 of
the two-layer required-checks-status defense: `require-review-before-merge.ts`
enforces `evaluateRequiredChecksStatus` on the `session_pr_merge`
MCP-tool surface; this hook applies the SAME logic (imported directly, one
source of truth) to the raw `gh api -X PUT .../pulls/<N>/merge` bypass
surface (every tool that runs a shell command), which the MCP-tool matcher does not cover.
PreToolUse on every such tool: matches a `gh api PUT .../pulls/<N>/merge`
segment, resolves the PR's HEAD SHA + base branch, then denies unless every
branch-protection-required status check has concluded `success` on that
HEAD.

## "Cannot read" vs "read and failed"

When the check-runs or branch-protection FETCH ITSELF fails (gh transport/parse
failure — the "cannot read" class), a denial text indistinguishable from the
"read successfully but a check is genuinely red/pending" class ("read and failed")
would be dangerous: `evaluateRequiredChecksStatus`'s generic "Unable to query ...
investigate before retrying. Override after manual verification:
MINSKY_SKIP_REQUIRED_CHECKS=1" text, read literally, nudges toward bypass on a
TRANSPORT failure, and the transport failure could be masking a genuinely failing
build (a persistent 503 from GitHub has hidden a real CI failure on a PR).

The hook therefore splits the two classes explicitly. After
`evaluateRequiredChecksStatus` returns a denial, the hook checks whether
the underlying `protectionParseResult` or `allRunsParseResult` itself
failed (`!ok`) — that's the "cannot read" signal:

- **"Read and failed"** (both parses succeeded; `evaluateRequiredChecksStatus`
  found a genuinely failing/pending/missing required check): denial text is
  the original `gateResult.reason` (fix the CI or wait), with no D8
  grant consultation.
- **"Cannot read"** (a parse failed — CI status is UNKNOWN, not confirmed
  red): the hook FIRST consults the D8 guard-grant store
  (`.minsky/hooks/guard-grant-store.ts`, reason-mandatory, TTL'd,
  scope-bound to `owner/repo#prNumber`, guard name
  `require-checks-on-bypass-merge`). A valid grant permits with an audit
  line naming the grant's reason. No valid grant produces a DISTINCT denial
  text that explicitly states the read failed (not the build), instructs
  against treating it as a bypass signal, and names TWO recoveries: (a)
  retry once GitHub API health is confirmed (githubstatus.com), or (b) if
  independently verified green via another channel (e.g. the GitHub UI),
  issue a scoped grant via `bun scripts/grant-guard-override.ts --guard
require-checks-on-bypass-merge --scope <owner>/<repo>#<prNumber> --reason
'<evidence>'`. The `MINSKY_SKIP_REQUIRED_CHECKS=1` launch-time env
  var remains available for operator-terminal use (unreachable mid-session
  for an agent — the exact class the grant-file channel was built
  for, per `guard-grant-store.ts`'s own motivation doc).

Before reaching either branch, `checkRunsFetch` is wired through
`pr-context.ts`'s `fetchCheckRunsRaw`, which itself retries via the
`minsky forge check_runs_list` CLI on a gh transport-class failure (see
`pr-data-fetch-layer.md`'s "Forge-CLI fallback" section) — so the "cannot
read" class is reached only when BOTH `gh` AND the forge-CLI fallback
fail, narrowing the window this gate's escape valve exists for.

## Escape valve summary

| Class    | Mechanism                                                      | Reachable mid-session by an agent?      |
| -------- | -------------------------------------------------------------- | --------------------------------------- |
| Legacy   | `MINSKY_SKIP_REQUIRED_CHECKS=1`                                | No (launch-time env var)                |
| D8 grant | `guard-grant-store.ts`, guard `require-checks-on-bypass-merge` | Yes (`scripts/grant-guard-override.ts`) |

## Cross-references

- Layer 1 is `require-review-before-merge.ts` (`session_pr_merge` surface); it shares
  `evaluateRequiredChecksStatus` as the single source of truth.
- `.minsky/hooks/guard-grant-store.ts` — the D8 grant store this hook consumes;
  `scripts/grant-guard-override.ts` — the issuance script
- `.claude/hooks/require-checks-on-bypass-merge.ts` (source
  `.minsky/hooks/require-checks-on-bypass-merge.ts`) — implementation;
  `.minsky/hooks/require-checks-on-bypass-merge.test.ts` — tests
- `pr-data-fetch-layer.md` — the shared fetch layer + forge-CLI fallback
  this gate's `checkRunsFetch` is wired through
- `block-subagent-bypass-merge.ts` — sibling hook denying subagent
  invocations of the same matched surface unconditionally, before this
  gate's logic ever runs
