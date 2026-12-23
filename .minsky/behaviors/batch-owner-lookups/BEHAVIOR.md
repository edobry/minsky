---
name: batch-owner-lookups
description: "Read and write many rows with one statement instead of one statement per item. Applies whenever an agent writes or changes code that talks to the database for a collection of things."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: efficient-database-queries
        file: .minsky/rules/efficient-database-queries.mdc
        quote: "Never do database I/O in a loop."
    checks:
      - kind: eslint
        entry: db-call-in-loop
        file: eslint-rules/no-db-call-in-loop.js
        run: "ESLint rule custom/no-db-call-in-loop, set to error in eslint.config.js; `bun run lint` reports it."
        fileKinds: [ts, cockpit, hook]
      - kind: eslint
        entry: unguarded-bulk-upsert
        file: eslint-rules/no-unguarded-bulk-upsert.js
        run: "ESLint rule custom/no-unguarded-bulk-upsert, set to error in eslint.config.js; `bun run lint` reports it."
        fileKinds: [ts, cockpit, hook]
    tests:
      - eslint-rules/no-db-call-in-loop.test.js
      - eslint-rules/no-unguarded-bulk-upsert.test.js
    coverage: "partial: in service code, one lint rule reports a database call made once per item of a loop over a collection or of a map, forEach or flatMap callback, also through a function of the same file, where raw SQL counts only as a `sql` template that is awaited where it is written, a `sql.unsafe` call or an `execute` call on a database object, and the other reports a Drizzle upsert of many rows that has no change condition; this does not see scripts, tests or the Cockpit's web code, a query or a loop behind another file, a while loop, a function passed by name, a `sql` template that is stored, returned or collected before it is awaited, a database object under a name the rule does not know, an upsert written as raw SQL, an upsert whose change condition is wrong, or rows deleted and inserted again."
---

# Batch owner lookups

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header. That rule is tied to files: it reaches an agent when it works on code that reads the database, not at the start of every chat.

**Intent:** Code that asks the database once per item works with three rows in a test and takes minutes with thousands. The behavior matters each time a feature handles a list of things that each have something stored.

**What a reviewer looks for:** The number of statements does not grow with the number of items, and a repeated write does not rewrite rows that did not change.

**How it is enforced:** Two lint rules, named under `checks`. Together they cover part of the sentence only: the `coverage` line says which part.

**How we know:** The test files named under `tests` exercise the two lint rules. This file records no measurement of how often agents follow the guidance.

**Failure modes:** A query inside a loop over items; many single-item queries started together, which is still one per item; an upsert that writes every row again on each run.
