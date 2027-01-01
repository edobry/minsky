# Behavior files

A behavior file names one thing an agent should do and points to what stands behind it: the rule sentence the agent reads, the check that refuses or reports the opposite, and the tests of that check. It holds none of them. The rule stays in its rule file, the check stays where it is registered, the tests stay beside the check.

The file is written in the open Agent Behavior format, so other tools can find and read it. The specification this page follows was read at one commit:
<https://github.com/braintrustdata/agentbehavior/blob/1866cffb530c93412719b7d3e243612a11bedf97/docs/specification.mdx>

## Where the files are

| Path                                   | What it is                                                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.minsky/behaviors/<name>/BEHAVIOR.md` | The source. Written by hand.                                                                                                                                                       |
| `.agents/behaviors/<name>/BEHAVIOR.md` | The folder the format requires. Git ignores `.agents/` in this repository, so nothing is committed there. A test writes a copy into a temporary folder of that name and checks it. |

A source file fails exactly one of the format's structural checks, the one about its folder. It is valid once exported; the export is the same text under the other folder.

There are 23 behavior files today. Eight were originally written for blocking checks: three of those are the units that `packages/domain/src/rules/rule-bundles.ts` defines (and a test fails when a file and its unit disagree; `rule-bundles.ts` does not read the files), and five have no unit there and are tied to the rule-to-check list only. The other fifteen are named after behaviors of the guide benchmark (see below); four of those now also point to checks — including `limits-on-a-temporary-mechanism`, which is backed by a warn-only pre-commit step (`temporary-mechanism-check`) that warns and records without refusing commits.

| Behavior                          | Kind of check                             |
| --------------------------------- | ----------------------------------------- |
| `preserve-active-tests`           | lint rule                                 |
| `edit-canonical-source`           | Claude Code hook                          |
| `batch-owner-lookups`             | two lint rules                            |
| `edit-only-in-workspace`          | Claude Code hook                          |
| `never-print-secrets`             | guard of the guard dispatcher             |
| `never-guess-workspace-paths`     | guard of the guard dispatcher             |
| `log-errors-with-cause`           | lint rule                                 |
| `no-task-ids-in-docs`             | step of the pre-commit pipeline           |
| `limits-on-a-temporary-mechanism` | warn-only step of the pre-commit pipeline |

Each checked behavior covers less than its sentence asks, and says so in its `coverage` line. Of the five later original-cohort files, `edit-only-in-workspace` has results from the benchmark; for the other four nobody has measured how often agents follow the guidance. Each file says what was measured under "How we know".

## Behaviors from the guide benchmark

The benchmark lists its behaviors in `evals/agent/comparison/behaviours.json`, each with its situation, its scorer and the rule sentences it quotes. A behavior file named after one points to it under `scenarios` and writes down results under `measured`. The list is read as data, by that path under the project root. A project without the file gets "not found" for a scenario.

A behavior may have no check. Its file then holds `checks: []` and `tests: []`, and by convention its `coverage` line starts with `none:`; the loader does not require that. It is advice, and a scenario is its only test. Where a check covers part of a sentence — whether blocking or warn-only — the file names it and `coverage` says which part (and notes when the check only warns).

## Shape of a file

```markdown
---
name: edit-canonical-source
description: "What the behavior is and when it applies."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: hook-files
        file: .minsky/rules/hook-files.mdc
        quote: "one sentence of that rule, word for word"
    checks:
      - kind: claude-hook
        entry: generated-file-edit-guard
        file: .minsky/hooks/check-generated-file-edit.ts
        run: "How the check is run, in plain words."
    tests:
      - .minsky/hooks/check-generated-file-edit.test.ts
    coverage: "partial: what the check sees; what it does not see."
    scenarios:
      - a-behavior-of-the-benchmark
    measured:
      - date: "2026-12-30"
        client: Claude Code
        model: Sonnet
        guide: v4
        passed: 3
        total: 3
        counted: "sessions passed of all counted"
---

# Edit canonical source

Free text for a person who reviews what an agent did.
```

### The pointers under `metadata.minsky`

| Key                               | Holds                                                                                                             | Resolves when                                                                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guidance`, kind `rule`           | Rule name, rule file, one quoted sentence                                                                         | The file exists and holds the sentence exactly once. Any run of white space counts as one space, so a sentence wrapped over two lines is found.                      |
| `guidance`, kind `skill`          | Skill name, skill file                                                                                            | The file exists.                                                                                                                                                     |
| `checks`, kind `eslint`           | Entry id in the rule-to-check list, the lint rule's file, how it is run, optionally `fileKinds`                   | The file exists.                                                                                                                                                     |
| `checks`, kind `claude-hook`      | Entry id in the rule-to-check list, the hook's source file, how it is run                                         | The file exists.                                                                                                                                                     |
| `checks`, kind `dispatched-guard` | Entry id in the rule-to-check list, the guard's source file, how it is run                                        | The file exists.                                                                                                                                                     |
| `checks`, kind `pre-commit-step`  | Entry id in the rule-to-check list, the file that holds the step, how it is run                                   | The file exists.                                                                                                                                                     |
| `tests`                           | Test files                                                                                                        | Each file exists.                                                                                                                                                    |
| `coverage`                        | One line, present where a check covers less than its sentence, or there is none                                   | Not resolved; read by people.                                                                                                                                        |
| `scenarios`, optional             | Names of benchmark behaviors                                                                                      | The benchmark's list has the name, and one of the file's rule sentences is one the entry quotes. A final full stop, bold marks and runs of white space do not count. |
| `measured`, optional              | Results: `date`, `client`, `model`, `guide` (the name of the guide text), `passed`, `total`, `counted` (one line) | Not resolved. A result records a run and never decides whether a part is found.                                                                                      |

The quoted sentence is the only rule text in a behavior file. A rule is named by a sentence and not by a line number, because a reworded rule should be noticed: the pointer test then fails and its message names the behavior file to edit.

Whether a hook is registered for a client is computed from the generated files and the rule-to-check list, never written into the behavior file.

### Four kinds of check

A check pointer names an entry of the rule-to-check list (`packages/domain/src/rules/enforcement-mapping.ts`). The kind says where the check is registered, and so where "registered" is looked up.

| Kind               | What it is                                                                                                                      | The list entry carries                                                 | Registered when                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eslint`           | A lint rule.                                                                                                                    | The rule's id.                                                         | Not looked up by this command.                                                                                                                                            |
| `claude-hook`      | A hook whose own script is a command in the client's settings.                                                                  | The script, and the event in its name.                                 | The settings hold the script as a command on that event.                                                                                                                  |
| `dispatched-guard` | A guard that a guard dispatcher starts in its own process. The guard's script is in no settings file; only the dispatcher's is. | The dispatcher's script, the event, and the guard's name in the table. | The settings hold the dispatcher's script as a command on that event, and the dispatcher's table, in the same hook folder, names the guard on that event. Both must hold. |
| `pre-commit-step`  | One step of the git pre-commit pipeline.                                                                                        | The pipeline's file and the step's name in it.                         | The pipeline's file starts a step under that name.                                                                                                                        |

Neither list is copied. The dispatcher's table is read from `registry.ts` beside the dispatcher's script, with the lists that table spreads in; the steps are read from the pipeline's file. `packages/domain/src/rules/guard-tables.ts` reads both as text, as the formatter writes them, and a test compares what it reads from the table with the table itself. A guard added to the table, or a step taken out of the pipeline, is therefore seen without a change to the reader.

What these two lookups do not compare: which tools a guard's matcher names and whether the settings send those tools to the dispatcher; and whether git is set up to start the pipeline.

### What the loader refuses

`loadBehaviors` in `packages/domain/src/rules/behaviors.ts` loads a file whole or not at all. It throws, naming the file, for:

- a file that fails one of the format's structural checks (the folder check is run against the folder being loaded);
- a guidance or check kind it does not know;
- a key under `metadata.minsky`, or a field in a pointer, that it does not know;
- a rule pointer without its sentence, a file kind that the lint audit does not know, or a `coverage` of more than one line;
- a result under `measured` with `passed` above `total`, a `total` below 1, a date that is not `YYYY-MM-DD`, an unknown field or a missing one.

Header fields outside `metadata.minsky` that it does not know are ignored, as the format requires of its readers.

## The format's conventions, one by one

| Convention of the format                                                                                                | Here                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File name `BEHAVIOR.md`, a YAML header, then Markdown                                                                   | Taken.                                                                                                                                                                                                                                                                        |
| `name`: at most 64 characters, lowercase letters, digits and hyphens, no hyphen at either end, equal to the folder name | Taken.                                                                                                                                                                                                                                                                        |
| `description`: not empty, at most 1024 characters                                                                       | Taken.                                                                                                                                                                                                                                                                        |
| `license`                                                                                                               | Not used.                                                                                                                                                                                                                                                                     |
| `metadata`, a key-value mapping for one client's own data                                                               | Taken with one extension: the key `minsky` holds the pointers. The specification says only "key-value mapping"; it neither allows nor forbids nested values. If a later version narrows it, the pointers move into a second file in the same folder, which the format allows. |
| Readers ignore header fields they do not know                                                                           | Taken for the loader. No such fields are written.                                                                                                                                                                                                                             |
| Free body; six suggested parts                                                                                          | Taken. The files use some of the suggested parts and add two of their own: how the behavior is enforced, and how we know.                                                                                                                                                     |
| One file may group several behaviors                                                                                    | Not taken. One behavior per file, so each has one home.                                                                                                                                                                                                                       |
| `references/` folder                                                                                                    | Not used yet.                                                                                                                                                                                                                                                                 |
| The body is for people and tools that review, and is not primarily text for the agent at run time                       | Taken. The compile step does not read `.minsky/behaviors/`, so no behavior file reaches an agent's instructions.                                                                                                                                                              |
| Folder `.agents/behaviors/`                                                                                             | Taken for an exported copy only; see above.                                                                                                                                                                                                                                   |
| Twelve structural checks                                                                                                | Taken. `STRUCTURAL_CHECKS` and `structuralProblems` in `behaviors.ts` carry them in the specification's order.                                                                                                                                                                |

## The command

```
minsky behaviors list
minsky behaviors status
```

Both take `--json` and `--repo <path>`. The command exists on the command line only; it is not an MCP tool. It reads files of the project and nothing else, so it starts without the database.

`list` prints each behavior with its file and its pointers. `status` prints, per behavior, whether its guidance, its check, its tests and its scenario are found, and then the results. A behavior without a check reads `check none, tests none`. Its words mean:

| Word               | Means                                                                                                                                                               | Does not mean                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| found              | The file is there and, for a rule, holds the quoted sentence once. For a scenario: the benchmark's list has the name and quotes one of the file's rule sentences.   | That the rule reaches a given agent.                                                                                         |
| registered         | `.claude/settings.json` holds the hook's script as a command on the event the rule-to-check list records for the hook, and hooks are not switched off in that file. | That the hook has refused anything.                                                                                          |
| listed, not listed | The generated `.codex/hooks.json` holds the hook's script on that event, or does not.                                                                               | Anything about what Codex does with the entry. Codex skips entries a person has not approved, and that approval is not read. |

For a guard of a guard dispatcher, "registered" and "listed" each need two things: the file holds the dispatcher's script on the guard's event, and the dispatcher's table in that client's hook folder names the guard. The Codex pre-tool entrypoint selects [seven checks](hooks/codex-hook-list.md#what-the-pre-tool-entries-can-refuse) from the shared table. The table lookup alone does not verify the selection or the person's trust.

For a step of the pre-commit pipeline the line reads `pre-commit: registered` or `pre-commit: not registered`, and no client is named: a commit starts the pipeline whichever client made it.

"Registered" and "listed" are decided by one function, `hookRegistration` in `rule-bundles.ts`; the status that `config doctor` prints for a hook uses the same function. A lint check is always "not listed" for Codex, because that list names hooks only.

`config doctor` reads the dispatcher's table too, so a guard that the table names is not reported as missing. It does not look up pre-commit steps: it names git checks as not inspected, as before.

| Exit code | When                                                                                                                                                                                                                                                                   |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | `list`: the files loaded. `status`: every part of every behavior is found. A behavior without a check needs a scenario in place of check and tests.                                                                                                                    |
| 1         | No behavior file was found (the message names the folder that was looked in); a file could not be loaded; or, for `status`, a part is not found, which includes tests that a check lacks and a scenario that a behavior without a check lacks; each reads `NOT FOUND`. |

Behavior files exist in Minsky's own repository. In a project that only uses Minsky, or in a folder that is not the top of the project, both commands fail and name the folder they looked in.

## Not built

- Checking the runtime selection of individual dispatcher guards or the trust of each entry in Codex.
- A measurement of four of the five later behaviors.
- A committed export, or a compile target that writes one.
- Reading the behavior files from `rule-bundles.ts`.
- A line that says whether a behavior is a requirement or a suggestion.
