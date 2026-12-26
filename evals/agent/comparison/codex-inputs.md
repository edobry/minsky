# Check the Codex comparison inputs offline

Run these commands from the repository root with Bun, the existing project dependencies
and Python 3.13. The first command verifies the reference inputs and prints JSON.
The tests use synthetic guides, skills and prompt envelopes.

```sh
PYTHONPATH=evals python3.13 -B -m agent.comparison.codex_inputs
PYTHONPATH=evals COMPARISON_TEST_SEED=1 python3.13 -B -m unittest agent.comparison.test_codex_inputs
PYTHONPATH=evals COMPARISON_TEST_SEED=2 python3.13 -B -m unittest agent.comparison.test_codex_inputs
```

The reference checkout is `c55d2198bbf8d08f508401287d0d507400c22597`. If the inputs have
changed, pass `--project /path/to/reference-checkout` to the first command. That selects
only the data. The compiler still comes from the checkout containing the check. A mismatch
fails the check. The command reports a fixed error category without printing the
input path, compiler invocation or exception text. Keep results for different inputs separate.

## What the check reproduces

[The manifest](codex_inputs.json) pins the exact bytes. It replaces five original
one-based lines of `.minsky/rules/always-loaded/short.md`, then inserts text before
five unique anchors. The replacement at line 32 spans two lines. The revised shared
wait instructions change the common text and the Claude section. Only the common
and Codex sections, plus the compiler banner, enter the short Codex guide.

The check passes data over stdin to the project’s Bun compiler functions in an empty
home. It uses the 54 flat Markdown rules with the default AGENTS.md sections and
checks the long result against the actual `AGENTS.md`. It does not run a project
compile, load user settings, change the active guide or select a different counted
Claude text.

| Input | UTF-8 bytes | SHA-256 prefix |
| --- | ---: | --- |
| Original short source | 33,262 | `5e46831d5b02` |
| Revised source | 34,023 | `d07ea0e2e0a4` |
| Long Codex guide | 144,325 | `211e99d2dab9` |
| Short Codex guide | 32,650 | `c691038b35c6` |

For a single root document the minimum project budget equals its byte count. The
32,768-byte default clips the long guide. The evaluation budget of 262,144 bytes
fits both. Use the same full budget for both sides of a comparison.

The runner copies `.claude/skills` to `.agents/skills` in the staged project.
This pins all 77 files, including 62 skill definitions, references and vendoring
notes. For each tree the digest covers a UTF-8 JSON object mapping each relative
path to its file’s SHA-256 hex digest, with sorted keys and no separator whitespace.
A directory of compiled skills alone can omit vendored skills. Symlinks are refused.

## Verify an independent observation

With `PYTHONPATH=evals`, import `load_pair` from `agent.comparison.codex_inputs`.
`pair = load_pair()` repeats the compiler and input checks. `pair.stage("short")`
or `pair.stage("long")` returns the expected instruction files in memory. The
keys are `AGENTS.md` and the paths under `.agents/skills/`, with bytes as values.

Call `pair.verify(arm, staged, messages, cap)` with an **independent** map of the
files actually staged, the decoded native prompt input list and the observed
integer project budget. Supply all instruction files from a clean, isolated project.
A second guide, a missing reference, a changed skill or an insufficient budget
fails the check. The result contains the guide’s byte count and digest.

The supported native input has one user message with two `input_text` parts.
The first contains the complete guide in its instructions envelope. Its body
must match byte for byte. The second contains a single `<environment_context>`
block. Separate developer messages are allowed. A single optional
`additional_tools` entry can appear first, with the developer role, an ID and a
list of tool definitions. The check verifies that structure only. Tool identities
require a separate check. Duplicate or misplaced tools, tools on a user message,
extra user parts and a second guide inside the context fail the check.

For a comparison, collect each observation separately and pass them together.

```python
pair.verify_pair({
    "long": {"staged": long_files, "messages": long_messages, "cap": long_cap},
    "short": {"staged": short_files, "messages": short_messages, "cap": short_cap},
})
```

Both observed caps must equal the runner’s declared expanded budget of
262,144 bytes. Use `verify` separately for default-budget controls. A complete
short guide at the default cap cannot stand in for an expanded-budget observation.

The offline command launches no client or model. It cannot establish what a
particular client received. The verification methods check the supplied project
instructions and staged files. They cannot show which skills an agent opened or how
the agent behaved.
