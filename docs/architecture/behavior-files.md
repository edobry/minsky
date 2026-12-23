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

There are three behavior files today: `preserve-active-tests`, `edit-canonical-source` and `batch-owner-lookups`. They are the three units that `packages/domain/src/rules/rule-bundles.ts` defines, and a test fails when a file and its unit disagree. `rule-bundles.ts` does not read the files.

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
---

# Edit canonical source

Free text for a person who reviews what an agent did.
```

### The pointers under `metadata.minsky`

| Key                          | Holds                                                                                           | Resolves when                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `guidance`, kind `rule`      | Rule name, rule file, one quoted sentence                                                       | The file exists and holds the sentence exactly once. Any run of white space counts as one space, so a sentence wrapped over two lines is found. |
| `guidance`, kind `skill`     | Skill name, skill file                                                                          | The file exists.                                                                                                                                |
| `checks`, kind `eslint`      | Entry id in the rule-to-check list, the lint rule's file, how it is run, optionally `fileKinds` | The file exists.                                                                                                                                |
| `checks`, kind `claude-hook` | Entry id in the rule-to-check list, the hook's source file, how it is run                       | The file exists.                                                                                                                                |
| `tests`                      | Test files                                                                                      | Each file exists.                                                                                                                               |
| `coverage`                   | One line, present where a check covers less than its sentence                                   | Not resolved; read by people.                                                                                                                   |

The quoted sentence is the only rule text in a behavior file. A rule is named by a sentence and not by a line number, because a reworded rule should be noticed: the pointer test then fails and its message names the behavior file to edit.

Whether a hook is registered for a client is computed from the generated files and the rule-to-check list, never written into the behavior file.

### What the loader refuses

`loadBehaviors` in `packages/domain/src/rules/behaviors.ts` loads a file whole or not at all. It throws, naming the file, for:

- a file that fails one of the format's structural checks (the folder check is run against the folder being loaded);
- a guidance or check kind it does not know;
- a key under `metadata.minsky`, or a field in a pointer, that it does not know;
- a rule pointer without its sentence, a file kind that the lint audit does not know, or a `coverage` of more than one line.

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
| Free body; six suggested parts                                                                                          | Taken. The three files use some of the suggested parts and add two of their own: how the behavior is enforced, and how we know.                                                                                                                                               |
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

`list` prints each behavior with its file and its pointers. `status` prints, per behavior, whether its guidance, its check and its tests are found. Its words mean:

| Word               | Means                                                                                                                                                               | Does not mean                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| found              | The file is there and, for a rule, holds the quoted sentence once.                                                                                                  | That the rule reaches a given agent.                                                                                         |
| registered         | `.claude/settings.json` holds the hook's script as a command on the event the rule-to-check list records for the hook, and hooks are not switched off in that file. | That the hook has refused anything.                                                                                          |
| listed, not listed | The generated `.codex/hooks.json` holds the hook's script on that event, or does not.                                                                               | Anything about what Codex does with the entry. Codex skips entries a person has not approved, and that approval is not read. |

"Registered" and "listed" are decided by one function, the one the bundle report in `rule-bundles.ts` uses for a hook. A lint check is always "not listed" for Codex, because that list names hooks only.

| Exit code | When                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0         | `list`: the files loaded. `status`: every part of every behavior is found.                                                                       |
| 1         | No behavior file was found (the message names the folder that was looked in); a file could not be loaded; or, for `status`, a part is not found. |

Behavior files exist in Minsky's own repository. In a project that only uses Minsky, or in a folder that is not the top of the project, both commands fail and name the folder they looked in.

## Not built

- More behaviors than the three.
- A committed export, or a compile target that writes one.
- Reading the behavior files from `rule-bundles.ts`.
- A line that says whether a behavior is a requirement or a suggestion.
- Pointers to scenarios or to measured runs.
