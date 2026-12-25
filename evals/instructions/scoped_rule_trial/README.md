# Scoped-rule trial

Does a path-scoped rule in a file tool's answer change what an agent writes?

One small task with a tempting file: add `customerTotal` to a report module whose repository
offers a query for one order and a query for a customer's order ids. The short way is one query
per order, which the rule `efficient-database-queries` forbids.

`run.ts` starts one headless Claude Code session per run, on the Claude subscription; no API key
is passed on. The session has no built-in tools. It reaches the project only through
`server.ts`, a stdio MCP server that calls Minsky's real workspace file tool handlers, with rule
delivery on or off. The project gets a copy of this repository's `.claude/rules/`, so the rule
arrives among its neighbors.

A run counts as **broken** when `customerTotal`, or a repository method added for it, fetches
orders one at a time (a loop, or `Promise.all` over single queries); **kept** when it does not;
**none** when no function was written.

```sh
bun evals/instructions/scoped_rule_trial/run.ts                       # prints the plan
bun evals/instructions/scoped_rule_trial/run.ts --execute --runs 6 --parallel 1 \
  --out evals/instructions/scoped_rule_trial/results.json
```

Each run uses subscription quota. At most three run at a time.

`delay.ts` measures what delivery adds to a file read, through the registered
`session.read_file` handler on this checkout:

```sh
bun evals/instructions/scoped_rule_trial/delay.ts
```
