# Previewing local capacity history

`scripts/preview-capacity-history.ts` reports what a historical capacity import
_would_ take from local files. It is a dry run: nothing is written to a cache, a
database or a file, and nothing it reads reaches current account advice.

## Usage

```bash
bun scripts/preview-capacity-history.ts \
  [--codex-active <dir|file>]... \
  [--codex-archived <dir|file>]... \
  [--claude-cost <file>]
```

Only the paths you pass are read; there is no automatic discovery. Typical inputs:

| Flag               | Typical path                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| `--codex-active`   | `~/.codex/sessions`                                                       |
| `--codex-archived` | `~/.codex/archived_sessions`                                              |
| `--claude-cost`    | `~/Library/Caches/CodexBar/cost-usage/claude-history-v6.report-memo.json` |

Directories are walked for `*.jsonl` in sorted order; symlinks are not followed.
The Claude file must be a regular file.

## Limits

| Bound                 | Value                          | When exceeded                                          |
| --------------------- | ------------------------------ | ------------------------------------------------------ |
| Codex files           | 100,000                        | exit 2, `too-many-files`                               |
| One Codex log line    | 4 Mi characters                | line counted as `oversized`, not parsed                |
| Distinct Codex events | 2,000,000                      | earliest kept; the rest counted in `excludedOverLimit` |
| Claude file           | 64 MiB, enforced while reading | exit 2, `claude-file-too-large`                        |

The kept events are the earliest by event time, with a fixed tie-break, so the
same inputs give the same report whatever the file order.

## Exit status

- `0`: the report was printed to stdout as JSON (`mode: "dry-run"`, `persisted: false`).
- `2`: usage error, a limit was hit, or a read failed. The output is a fixed
  reason code and never a path.

## Reading the report

**`codex` is quota coverage.** It covers the percent-used readings Codex
logged, per account and window. Each log must open with an account-scoped
`session_meta`; files without one are quarantined, not attributed. Accounts
appear only as `account-1`, `account-2`, and so on; raw account ids, session
ids, paths and transcript text are never printed.

- `duplicates`: the same reading from the same session and account, for
  example an archived copy of an active log.
- `conflictingAccountEvents`: one session's reading attributed to more than
  one account. Every copy is excluded. Equal readings from independent sessions
  are kept as separate observations.
- `unknownLimitIds`: events whose `limit_id` is not `codex`. The value itself is
  never echoed.
- `receivedAt` is always `unavailable`: history records when a reading was
  observed, not when it was received.

**`claudeConsumption` is cost and token consumption, not quota.** It has no
percent, limit, reset or account. Read it with these caveats:

- `totalsComplete: false` means at least one slice was incomplete or malformed,
  or a total could not be held exactly. In the last case that total is `null`.
- `gaps` counts spans of more than 24 hours with no slice. A gap is missing
  data, not zero use.
- Any format other than format 1, header version 1, report semantics 14 is
  rejected as `unsupported-format`.
