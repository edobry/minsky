# Previewing and importing local capacity history

`scripts/preview-capacity-history.ts` reports what a historical capacity import
_would_ take from local files. By default the script only prints a preview. Historical
rows never reach current account advice or the SQLite snapshot cache.

## Usage

```bash
bun scripts/preview-capacity-history.ts \
  [--codex-active <dir|file>]... \
  [--codex-archived <dir|file>]... \
  [--claude-cost <file>]
```

The script reads history only from the paths you pass. Typical inputs include

| Flag               | Typical path                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| `--codex-active`   | `~/.codex/sessions`                                                       |
| `--codex-archived` | `~/.codex/archived_sessions`                                              |
| `--claude-cost`    | `~/Library/Caches/CodexBar/cost-usage/claude-history-v6.report-memo.json` |

Directories are walked for `*.jsonl` in sorted order; symlinks are not followed.
The Claude file must be a regular file.

## Importing into local Postgres

Review the dry run first. Repeat the same command with `--import-local` to
write to the configured Minsky Postgres database. For example, to include
both active and archived copies in the same conflict check, run

```bash
bun scripts/preview-capacity-history.ts --import-local \
  --codex-active "$HOME/.codex/sessions" \
  --codex-archived "$HOME/.codex/archived_sessions" \
  --claude-cost "$HOME/Library/Caches/CodexBar/cost-usage/claude-history-v6.report-memo.json"
```

Omit any inputs you do not have. Use a trusted working directory because
Minsky loads project and user configuration. The target needs migration
`0122_capacity_history` and an explicit Postgres connection string with a
database name and no query parameters or fragment. Accepted hosts are
`127.0.0.1` and `localhost` (pinned to IPv4 loopback).
For disposable integration runs use an isolated home and configuration
pointing to a migrated scratch database. The programmatic
`withLocalHistoryStore(run, connectionString)` accepts a loopback test target.

Codex imports require the existing private Conductor key under
`~/.local/state/minsky/conductor`. The script hashes account and session
references with this key. It never creates a key, invents a receipt time
or treats a scheduled reset as a confirmed epoch. Claude-only imports
require no key. Incomplete consumption slices retain their completeness flags.

The import checks both inputs before writing. Oversized lines and excluded
events cause `partial-preview`. Rejected Claude reports also prevent writes.
Other exclusions match the preview. Fractional reset milliseconds count as
malformed readings because the store requires exact integer milliseconds. On success, `writes.quota` counts
window observations and `writes.consumption` counts slices. Each shows
`accepted`, `inserted` and `duplicates` (accepted minus inserted). One
Codex event can contain several windows. Source copies already excluded by
the preview do not count toward writes.

Each batch of up to 1,000 rows commits independently. If the command exits
with `import-failed`, check the key, local configuration, migration and
database availability. Earlier batches may have committed. Rerun the same
inputs with the same key to resume safely.

## Limits

| Bound                              | Value                          | When exceeded                                          |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------ |
| Codex files, both origins together | 100,000                        | exit 2, `too-many-files`                               |
| Entries examined, both origins     | 1,000,000                      | exit 2, `too-many-entries`                             |
| One Codex log line                 | 4 Mi characters                | line counted as `oversized`, not parsed                |
| Distinct Codex events              | 2,000,000                      | earliest kept, the rest counted in `excludedOverLimit` |
| Claude file                        | 64 MiB, enforced while reading | exit 2, `claude-file-too-large`                        |

Directories are listed one entry at a time. Every root and every entry examined
counts toward the entries limit, whether it matches, is skipped, is a
directory, or is revisited because two roots overlap. Each `*.jsonl` file also
counts toward the file limit before it is kept. Listing stops at the first entry
over either limit. Only one directory is open at a time: each is read to its
end before the next is opened.

The kept events are the earliest by event time, with a fixed tie-break, so the
same inputs give the same report whatever the file order. Exact copies of a
session event are kept or dropped together. Events that share a disputed
window but differ in other windows can fall on opposite sides of the cap.
A partial preview can therefore miss a conflict. `excludedOverLimit` counts
the omitted occurrences. Any nonzero count blocks import.

## Exit status

- Exit 0 prints JSON with `mode: "dry-run"` or `mode: "import-local"`.
- Exit 2 indicates a usage, limit, read or import error. The output is a fixed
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
  one account. Every event containing the disputed window is excluded, even
  if some copies include other windows. Equal readings from independent sessions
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
