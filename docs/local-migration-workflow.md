# How a database change reaches the live database

This page describes the way of a migration from a pull request to the live database of a
local Minsky installation: who applies it, when the operator is asked first, and what the
migrate command checks. It holds for both sets of migrations, Minsky's own
(`packages/domain/src/storage/migrations/pg`) and the Reviewer's
(`services/reviewer/migrations/pg`). Both are applied by the same code.

## The steps

1. **Write.** The database change comes first and the code that needs it second, in two
   merges. Run the preview on your branch:

   ```
   minsky persistence migrate
   ```

   For each pending migration it says "goes in by itself" or "needs the operator's yes",
   and for the second it names the statement and the reason.

2. **Ask before the merge, if the preview says so.** File one ask of kind
   `authorization.approve`. Say in it what is lost or rewritten, the command, the way back
   and when you tried it, and where the copy of the affected tables is (see below). Give the
   ask the metadata that the preview prints. It names each migration by tag and file hash,
   so the yes holds for exactly these files: a file that is edited afterwards needs a new
   yes.

3. **Merge.**

4. **Apply.** Whoever merges runs the command right after the merge:

   ```
   minsky persistence migrate --execute
   ```

   The Reviewer applies its own migrations when its pod starts
   (`bun services/reviewer/scripts/migrate.ts`).

5. **Check.** The command ends with one line that compares the ledger with the files.
   `/health` of the Minsky server reports the same. If they differ, the deploy check fails.

## When the operator is asked

The command reads every statement of a pending migration with Postgres' own parser and
sorts it into one of these kinds:

| Kind                 | Examples                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| adds                 | a new table, view, type or enum value; a new column that may be empty or has a constant default; an ordinary index                           |
| changes a limit      | a constraint or default added, or replaced under the same name in the same file; `SET NOT NULL`; an ordinary index removed                   |
| weakens a protection | a constraint removed for good; a unique index removed; a foreign key with `ON DELETE CASCADE`                                                |
| slow index           | an index on JSON contents or on vectors (`gin`, `hnsw`, `ivfflat`)                                                                           |
| touches stored data  | `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `UPDATE`, `DELETE`, `INSERT`, a changed column type, a rename, a new column that rewrites the table |
| unknown              | everything else: `DO` blocks, functions, triggers, rights, row security, extensions                                                          |

Which kinds go in without a yes is one list in
`packages/domain/src/persistence/migration-rule.ts`. **Today that list is empty: every
migration needs the operator's yes on a live database.**

The yes is found by the command itself, without a flag: an `authorization.approve` ask
whose metadata names the migration, answered with yes by the operator. An answer that an
agent gave does not count. So the same command works by hand, in a pod and in a job.

All pending migrations go in together, in one transaction. If one of them lacks its yes,
none is applied.

A database counts as live unless its server says that it is a throwaway
(`-c cluster_name=minsky-throwaway`), or the run found it empty and has just filled it.
Test databases and a first installation therefore need no yes.

## What the command guarantees

- **One run at a time.** A run takes a lock in the database. A second run waits for the
  first, then finds nothing to do and ends with success.
- **Limits.** A statement waits at most 5 seconds for a table that another session holds;
  the run is then tried again, up to three times. The whole run may take 60 seconds. At a
  limit nothing stays changed. An approved ask can allow more time with
  `"maxSeconds"` in its metadata.
- **No migration is passed over.** A migration is applied only if its date in
  `meta/_journal.json` is later than every applied one. A file with an older date that is
  not in the ledger is refused with its name.
- **Going back works.** An older version of Minsky that meets a database with newer
  entries has nothing to do and says so.

An index on JSON contents or on vectors takes longer than a run may. Build it with
`CREATE INDEX CONCURRENTLY` outside the usual run, after the operator's yes, and let the
migration file create it with `IF NOT EXISTS`.

## The copy of the affected tables

A change that deletes or rewrites data needs a copy of the tables it touches, made right
before. The command makes no copy. The author of the ask makes it by hand and names it in
the ask:

```
df -h ~                      # the large chat tables are about 5 GB each: look first
pg_dump --format=custom --table=public.<table> --file=<table>-before-<tag>.dump "<address>"
```

Use a `pg_dump` of the server's major version, and the login that may read every table.
To put a table back, restore it under the superuser:

```
pg_restore --clean --if-exists --table=<table> --dbname="<address>" <table>-before-<tag>.dump
```

Remove the copy when the change has proven itself.

## What this does not cover

- A migration that is harmless to data but breaks running code. That is what the two
  merges in step 1 are for.
- A wrong `UPDATE` that was approved. The copy of the tables is the way back.
- Changes made with `psql` as the superuser. They are forbidden, not prevented.
