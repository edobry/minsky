# Node-Shim Pre-Commit Check

A step in the pre-commit pipeline (`src/hooks/pre-commit.ts`, before the NUL-byte check) that blocks
a commit adding a Node.js idiom where the project uses Bun. The implementation is
`src/hooks/node-shim-detector.ts`; `.minsky/rules/bun_over_node.mdc` is the rule it enforces.

## What it blocks

On lines the commit adds:

- a `#!/usr/bin/env node` shebang on line 1 of any file;
- `npm run ` or `npx ` in a source file.

Documentation and config files are exempt from the two command patterns: `*.md`, a top-level
`README*`, `docs/**`, `package.json`, `*.lock`, `*.yaml`, `*.yml`, `*.toml`, the reviewer's mined
benchmark corpus, and the `*.jsonl` files under `evals/parity/golden/`, the answers recorded from
Python for the benchmark port. The corpus and the recordings are data that quotes such commands and
is never run. Any other file under `evals/parity/golden/` is checked by the same rules as elsewhere.
Lines whose trimmed start is `//`, `*` or `#` are comments and are skipped.

## Which lines count as added

The check reads `git diff --cached -U0`, not the whole staged file, so a line that was already in
the file does not block a commit that edits the file for another reason. A rename is read as a
delete plus an add, so a renamed file is checked in full.

In a merge commit a line counts only if it is new relative to both parents: the index is also
diffed against `MERGE_HEAD` (read from the file in the git directory, never resolved as a ref name),
and a line is reported only if both diffs add it. Merging `main` into a task branch therefore does
not block on a line `main` already carries, while a line written to resolve a conflict is in neither
parent and is still caught. The doc task-ID check uses the same rule and shares the helpers.

## A line whose subject is the command

A test fixture for this check, or a help message naming the banned form, has to contain the literal.
Put `// node-shim-allow: <reason>` (or `# node-shim-allow: <reason>`) on that line. The marker must
open a real comment: text inside a string literal does not count, so
`execSync("npm run build node-shim-allow: x")` still blocks. A reason is required, and the marker
exempts only the two command patterns on its own line, never a shebang.

The line counting also handles `diff.interHunkContext`, which makes git join nearby zero-context
hunks with context lines; the doc task-ID check shares the same fix.

There is no string-literal exemption, because `execSync("npm run build")` is also a string literal
and is exactly what the check exists to stop. There is no commit-wide override either, because it
would exempt every other line in the commit. The marker sits on the exact line, so it is visible in
review and searchable.
