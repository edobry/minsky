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

| Bound                              | Value                          | When exceeded                                          |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------ |
| Codex files, both origins together | 100,000                        | exit 2, `too-many-files`                               |
| Entries examined, both origins     | 1,000,000                      | exit 2, `too-many-entries`                             |
| One Codex log line                 | 4 Mi characters                | line counted as `oversized`, not parsed                |
| Distinct Codex events              | 2,000,000                      | earliest kept; the rest counted in `excludedOverLimit` |
| Claude file                        | 64 MiB, enforced while reading | exit 2, `claude-file-too-large`                        |

Directories are listed one entry at a time. Every root and every entry examined
counts toward the entries limit, whether it matches, is skipped, is a
directory, or is revisited because two roots overlap. Each `*.jsonl` file also
counts toward the file limit before it is kept. Listing stops at the first entry
over either limit. Only one directory is open at a time: each is read to its
end before the next is opened.

The kept events are the earliest by event time, with a fixed tie-break, so the
same inputs give the same report whatever the file order. Copies of one
session's reading are kept or dropped together, so the event limit never hides
a conflict between them. Past the limit, coverage is truncated to the earliest
events; `excludedOverLimit` says how many occurrences were left out.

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

- `duplicates`: repeat occurrences of an accepted reading from the same session
  and account, for example an archived copy of an active log.
- `conflictingAccountEvents`: one session's reading attributed to more than
  one account. Every copy is excluded. Equal readings from independent sessions
  are kept as separate observations. A log with no session id cannot be matched
  as a copy, so it never counts as a conflict.
- `distinctAccounts`: accounts of verified files, including any whose events
  were all excluded.
- `unknownLimitIds`: events whose `limit_id` is not `codex`. The value itself is
  never echoed.
- `receivedAt` is always `unavailable`: history records when a reading was
  observed, not when it was received.

**`claudeConsumption` is cost and token consumption, not quota.** It has no
percent, limit, reset or account. Read it with these caveats:

- `costUSD` sums each slice's cost rounded to whole microdollars.
- `totalsComplete: false` means at least one slice was incomplete or malformed,
  a total could not be held exactly (that total is then `null`), or a slice's
  cost had precision below a microdollar that the rounding dropped.
- Duplicate slices are matched on their source values, so costs that differ
  below a microdollar stay distinct.
- `gaps` counts spans of more than 24 hours with no slice. A gap is missing
  data, not zero use.
- Any format other than format 1, header version 1, report semantics 14 is
  rejected as `unsupported-format`.
