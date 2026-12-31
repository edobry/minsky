# How a database change reaches the live database

This page describes the way of a migration from a pull request to the live database of a
local Minsky installation: who applies it, when the operator is asked first, and what the
migrate command checks. It holds for both sets of migrations, Minsky's own
(`packages/domain/src/storage/migrations/pg`) and the Reviewer's
(`services/reviewer/migrations/pg`). Both are applied by the same code.

## Check a committed workspace before merge

For Minsky's own migrations, verify the exact current main and pull request commits
on GitHub. Use the full commit IDs and the full project and workspace UUIDs
from the workspace record. Run the installed command from a trusted checkout.

```sh
minsky persistence preview-migrations "$workspace_id" \
  --project-id "$project_id" --base-commit "$main_commit" \
  --head-commit "$pr_commit"
```

The shared command `persistence.preview-migrations` checks the task branch
and compares its head and local `origin/main` with the two supplied commits.
Git reads committed objects locally. A clone that borrows objects must use
the configured main checkout of the same repository. The comparison skips
uncommitted edits and never fetches, resumes a managed checkout or runs
the candidate's code. A mismatched ref, edited history, missing file or
unsupported tree stops the comparison. Verify both revisions again before
continuing. Reviewer migrations use a separate tree.

The report gives the SQL hash and journal time for each migration in the base
and each addition. For new files it lists statement kinds and the loaded rule's
judgment in `needsApprovalByPolicy`. The policy revision identifies the list of
kinds that can proceed without approval. `targetChecked` is always false, even
when there are no additions. This report cannot establish which files the target
already has, authorize a migration or replace a target preview.

## The steps

1. **Write.** The database change comes first and the code that needs it second, in two
   merges. For Minsky, compare the committed source first. Before the authorized
   target preview, confirm that the running build reads the exact candidate tree
   and the configuration points at the intended database. Then run

   ```
   minsky persistence migrate
   ```

   For each pending migration it says "goes in by itself" or "needs the operator's yes",
   and for the second it names the statement and the reason.

2. **Ask before the merge, if the preview says so.** File one ask of kind
   `authorization.approve`. Say in it what is lost or rewritten, the command, the way back
   and when you tried it, and where the copy of the affected tables is (see below). Name
   each migration by its tag in the title or the question: the yes counts only for a
   migration that the operator could read there. Also give the ask the metadata that the
   preview prints. It names each migration by tag and file hash, so the yes holds for
   exactly these files: a file that is edited afterwards needs a new yes.

3. **Merge.**

4. **Apply.** Recheck the entire pending set under the intended build on the
   authorized target after merge. Stop if the tree, order, tag, file hash,
   approval requirement or pending set differs from the reviewed preview.
   Resolve any extra pending file before applying. Whoever merges runs the
   command once those checks and any required approvals are in place.

   ```
   minsky persistence migrate --execute
   ```

   This is for Minsky's own migrations, because the programs on the Mac load the new code
   right after the merge. The Reviewer's own go in when its new version is brought into
   the cluster: [`deploy.ts`](../deploy/minikube/DEPLOY.md#migrations) runs
   `bun services/reviewer/scripts/migrate.ts` in a Job first, and swaps the version only
   when that has succeeded. For Ops it does the same with the command above, which
   applies what nobody has applied until then. A refused change stops the new version,
   and the old one goes on.

5. **Check.** The command ends with one line that compares the ledger with the files.
   `/health` of the Minsky server reports the same. If they differ, the deploy check fails.

## When the operator is asked

The command reads every statement of a pending migration with Postgres' own parser and
sorts it into one of these kinds. A table counts as new only if the same file creates it
without `IF NOT EXISTS`: with it, the table may be there already, with data.

| Kind                 | Examples                                                                                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| adds                 | a new table, view, type or enum value; a new column that may be empty or has a constant default; an ordinary index                                                                                          |
| changes a limit      | a constraint or default added, or replaced later in the same file under the same name on the same table; `SET NOT NULL` and `DROP NOT NULL`; an ordinary index removed                                      |
| weakens a protection | a constraint removed for good or replaced by one of another kind; a unique index removed or replaced by an ordinary one; a removed index that no other file creates; a foreign key with `ON DELETE CASCADE` |
| slow index           | an index on JSON contents or on vectors (`gin`, `hnsw`, `ivfflat`)                                                                                                                                          |
| touches stored data  | `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `UPDATE`, `DELETE`, `INSERT`, a changed column type, a rename, a new column that rewrites the table                                                                |
| unknown              | everything else: `DO` blocks, functions, triggers, rights, row security, extensions                                                                                                                         |

Which kinds go in without a yes is one list in
`packages/domain/src/persistence/migration-rule.ts`. **Today that list is empty: every
migration needs the operator's yes on a live database.**

The yes is found by the command itself, without a flag: an `authorization.approve` ask
whose title or question names the migration and whose metadata names it with its file
hash, answered with yes by the operator. The operator reads the title and the question,
not the metadata. So a migration that only the metadata names has no yes, and the refusal
says so. An answer that an agent gave does not count. So the same command works by hand,
in a pod and in a job.

All pending migrations go in together, in one transaction. If one of them lacks its yes,
none is applied.

A database counts as live unless its server says that it is a throwaway
(`-c cluster_name=minsky-throwaway`). A first installation needs no yes either: the run
filled the empty database from the snapshot itself, or the tree's ledger is empty and none
of the tables that the tree's files create exists. An empty ledger beside such tables is a
lost ledger, not a first installation, and the rule applies.

## What the command guarantees

- **One run at a time.** A run takes a lock in the database. A second run waits for the
  first, 10 seconds longer than a run may take, then finds nothing to do and ends with
  success. If the lock is still held then, it gives up with a message. While it waits it
  holds no lock on any table, so it cannot block the run that it waits for. How long a
  run may take is read from the asks before the wait. If the running migration holds the
  asks table itself, the second run waits until that run has ended and reads then. If
  some other session holds the asks table and no run holds the lock, the second run
  gives that up after the usual wait (70 seconds) and goes on.
- **Limits.** A statement waits at most 5 seconds for a table that another session holds;
  the run is then tried again, up to three times. The whole run may take 60 seconds from
  the moment it holds the lock, all tries together. At a limit nothing stays changed. The server counts the remaining time for each statement, so a piece of a file that holds several statements can end after the limit; the run is then undone as well. An
  approved ask can allow more time with `"maxSeconds"` in its metadata; a waiting second
  run then waits that much longer too.
- **No migration is passed over.** A migration is applied only if its date in
  `meta/_journal.json` is later than every applied one. A file with an older date that is
  not in the ledger is refused with its name. So is a file that was edited after it was
  applied. The preview announces both.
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
To put a table back, restore the copy under the superuser:

```
pg_restore --clean --if-exists --single-transaction --exit-on-error --dbname="<address>" <table>-before-<tag>.dump
```

Do not add `--table`. The copy holds only this table, with its indexes and constraints.
With `--table`, `pg_restore` would bring back the rows without them.

The command drops the table and builds it again from the copy, in one transaction. If a
step fails, nothing is changed. It fails when a foreign key of another table points at this
table (`\d <table>` in `psql` lists them under "Referenced by"). Then drop those foreign
keys, restore, and add them again:

```
ALTER TABLE <other> DROP CONSTRAINT <name>;
-- pg_restore as above
ALTER TABLE <other> ADD CONSTRAINT <name> FOREIGN KEY (<column>) REFERENCES <table> (<column>);
```

Remove the copy when the change has proven itself.

## What this does not cover

- A migration that is harmless to data but breaks running code. That is what the two
  merges in step 1 are for.
- A wrong `UPDATE` that was approved. The copy of the tables is the way back.
- Changes made with `psql` as the superuser. They are forbidden, not prevented.
