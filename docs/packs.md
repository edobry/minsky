# Packs

> **Provisional.** The word "pack" and the names `core`, `typescript`, `bun`, `data` and `writing`
> are working names and may change. Nothing is applied yet: a project gets the same files with or
> without a `packs` setting.

Minsky ships rules, skills and hooks into the projects it manages. A pack says one thing about a
shipped item: whether it is relevant to a project. It does not say how strict the item is (that is
its `tier`), how much of Minsky the project has taken up (`minimumRung`), or which client can carry
it.

## What exists

| Thing                                                                        | Where                                                |
| ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| The pack names, how each turns on, and the project files setup would look at | `packages/domain/src/packs/pack-names.ts`            |
| The table of shipped items with the pack of each                             | `packages/domain/src/packs/shipped-items.ts`         |
| The rule "a core item points only at core items"                             | `packages/domain/src/packs/pack-pointers.ts`         |
| A ceiling on the shipped rule text that loads at every start                 | `packages/domain/src/packs/always-loaded-ceiling.ts` |
| The `packs` key of `.minsky/config.yaml`                                     | `packages/domain/src/configuration/schemas/packs.ts` |
| The line `config doctor` prints about it                                     | `packages/domain/src/doctor/packs-check.ts`          |

## The packs

| Pack         | Turns on                               | An item belongs when                                                              |
| ------------ | -------------------------------------- | --------------------------------------------------------------------------------- |
| `core`       | always                                 | a project in any language that uses Minsky for tasks and workspaces would want it |
| `typescript` | setup finds a TypeScript settings file | its text needs TypeScript to make sense                                           |
| `bun`        | setup finds a Bun lockfile             | it names Bun commands or Bun's test runner                                        |
| `data`       | offered, off                           | it is about code that reads or writes a database, or about a data pipeline        |
| `writing`    | offered, off                           | it produces a kind of document                                                    |

"Turns on" describes the intended behaviour. No code evaluates it yet.

Every item that ships today is in `core`: 18 rules, 10 skills and 2 hooks. The other four packs
are names without a shipped item.

## The table

The table is the only place that says which pack an item belongs to. It is kept by hand, and tests
keep it honest against the three real sources of what ships: the folder of shipped rules, the list
of shipped skills and the list of shipped hooks.

- An item that ships without a row fails a test. So does a row for an item that does not ship.
- A row with a pack name that the names file does not have fails a test.
- A `core` item that points at an item of another pack fails a test. Three kinds of pointer are
  read: a rule that names a skill, a skill that names a skill, and a hook that backs a rule. A hook
  may sit in a narrower pack than the rule it backs; the reverse is not allowed. A mention that is
  optional can be allowed by name, with its reason, in `ALLOWED_OPTIONAL_MENTIONS`.

Each hook in the table also says what it can do to an action of the agent:

| Value         | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| `observes`    | it records or reports; the action runs as it would without the hook  |
| `may-refuse`  | it can stop the action                                               |
| `can-approve` | it can let the action run without the client's own permission prompt |

Both hooks that ship today observe.

To ship a new rule, skill or hook, add its row to the table in the same change.

## The setting

```yaml
# .minsky/config.yaml
packs: [core, data]
```

What `minsky config doctor` prints depends on whether the key is set:

| The `packs` key                                    | Plain `config doctor`                                                                                                                  | With `--verbose`                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| not set                                            | nothing about packs: the row is a pass, and the plain output leaves out passing rows                                                   | the `Packs` row, with the number of shipped items in every pack and the sentence that the setting is not applied yet |
| a list of pack names                               | a `Packs` warning that names the listed packs, gives the number of shipped items in each, and says that the setting is not applied yet | the same row, among all the others                                                                                   |
| a list with a name that is not a pack              | the same warning; it names that name and lists the packs there are                                                                     | the same row                                                                                                         |
| not a list (`packs:` left empty, or `packs: core`) | a `Packs` warning that the value is not a list of pack names                                                                           | the same row                                                                                                         |

`--json` prints every row as data, also the passing ones: `check`, `status`, `message`,
`suggestion`.

A set key is a warning because that is the only kind of row the plain output prints without
failing the command. The doctor exits with a failure only when a row is an error, and the `Packs`
row never is. A wrong value does not stop the configuration from loading either: the key accepts
any value, and the doctor is what reports it.

The doctor reads the merged configuration, not the project's file alone. A `packs` key in your
user configuration replaces the project's list on that machine.

## Not built

- Filtering: setup does not install, leave out or remove anything because of a pack.
- Detection: setup does not look at the project files named in the names file.
- Removal of a pack's items from a project.
- Items for `typescript`, `bun`, `data` and `writing`.

The compiler does not read the pack code, and a test keeps it that way: packs are meant to act
when setup writes files into a project, never when the compiler runs.

## The ceiling

The shipped rules that load at every start must stay under 28,000 bytes in total, counted as the
text below each rule's header (25,787 bytes today). One client reads 32,768 bytes of `AGENTS.md`
unless its limit is raised, and a project's own text shares that space with Minsky's, so the
ceiling sits near today's size and not at the limit.
