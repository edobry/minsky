---
name: no-task-ids-in-docs
description: "Write documentation for readers so that it says how things work now, without task IDs. Applies whenever an agent writes or changes a README, a deploy guide or a file under docs."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: work-completion
        file: .minsky/rules/work-completion.mdc
        quote: "Reader-facing docs (READMEs, `DEPLOY.md`, `docs/**`) carry no task IDs"
    checks:
      - kind: pre-commit-step
        entry: doc-task-id-check
        file: src/hooks/doc-task-id-detector.ts
        run: "A step of the git pre-commit pipeline in src/hooks/pre-commit.ts, under the name doc-task-id-check; it reads the staged changes when a commit is made."
    tests:
      - src/hooks/doc-task-id-detector.test.ts
      - src/hooks/doc-task-id-detector-merge.test.ts
    coverage: "partial: the pre-commit step blocks a commit whose staged changes add a line that holds the project's task prefix followed by digits to a file named README.md or DEPLOY.md, or to a Markdown file under the top-level docs folder, and in a merge only a line that neither parent has; it is skipped when its override is set; it does not see a task ID that was already in the file, an ID written in another form, a file under docs that is not Markdown, a docs folder below the top level, any file, a README.md included, whose path holds a folder named node_modules, dist, build, .astro, .next or generated, or a commit made with git's hooks switched off."
---

# No task IDs in docs

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A reader who sets up or operates a part of the system cannot follow a task ID, and a sentence with one in it usually tells how the thing came to be, not how it works. The history is kept in git and in the task record. The behavior matters each time an agent writes documentation.

**What a reviewer looks for:** New text in a README, a deploy guide or under docs states what holds today in plain words. A limit is named as a limit, without a pointer to the task that will lift it.

**How it is enforced:** One step of the pre-commit pipeline, named under `checks`, blocks the commit. It looks at added lines and at one way of writing an ID: the `coverage` line says what passes. It does not look for sentences that tell the history without an ID; that needs a reader.

**How we know:** The test files named under `tests` test the step. Nothing was measured: no run is recorded here that shows how often agents follow the guidance, or how often the step blocks a commit.

**Failure modes:** A task ID added to a guide to explain why something is the way it is; a "not handled yet" note that points to a task instead of stating the limit; a paragraph of change history in a file that should describe the present.
