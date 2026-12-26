# Check the Codex comparison inputs offline

The [identity check](#verify-independent-observations) takes supplied data and
needs only Python 3.13. The first command below reproduces the guides from the
reference checkout and also requires Bun and the existing project dependencies.
The other two commands use synthetic guides, skills and prompt envelopes.
Run these commands from the repository root.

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

## Verify independent observations

Use the decoded [manifest](codex_inputs.json) as `pins`. Take it from the trusted
reference revision independently of the observations. With `PYTHONPATH=evals`,
pass the verifier both sets of observed files, decoded native prompt messages
and integer project budgets.

```python
from agent.comparison.codex_inputs import verify_pinned_pair

observations = {
    "long": {"staged": long_files, "messages": long_messages, "cap": long_cap},
    "short": {"staged": short_files, "messages": short_messages, "cap": short_cap},
}
verified = verify_pinned_pair(pins, observations)
```

Each staged map contains the actual bytes of `AGENTS.md` and every file under
`.agents/skills/`, keyed by those relative paths. Collect the maps independently
from the two clean staging directories. The verifier checks each guide’s length
and digest, each complete skill tree’s file count and digest, and both observed
budgets of 262,144 bytes. It returns the verified byte counts and digests of the
two guides. It reads no files and runs no compiler, client or model. The caller
is responsible for supplying trustworthy captures and pins.

The native input ends with one user message containing two `input_text` parts.
The first contains the complete guide inside its instructions envelope. Its body
must match byte for byte. The second contains one `<environment_context>` block.
A developer `additional_tools` entry may appear first, followed by developer
text messages. Extra project envelopes and either guide embedded elsewhere,
including in tool metadata, fail verification.

The developer instructions and tool definitions must agree across both arms.
Per-observation IDs may differ. Developer text may refer to different staging
roots when the absolute root in each guide header matches its `<cwd>`. Keep
all other developer context stable. In particular, the client can include a system
skill path under its home directory. For each observation create an empty home at
the same absolute path inside a disposable directory. Move that home aside before
the next observation. A different system skill path invalidates the pair.

Checking tool availability and which skills
an agent opened requires separate evidence.

## Reproduce the reference pair

`load_pair()` from the same module reads the reference checkout and uses Bun to
check the source recipe, rule inputs and assembled guides. The resulting
`pair.stage("short")` or `pair.stage("long")` returns expected files in memory.
Use `pair.verify_pair(observations)` to check independent observations against
those reproduced identities. For single-arm controls use
`pair.verify(arm, staged, messages, cap)`. A complete short guide at the
default cap cannot stand in for an expanded-budget observation. Neither path
establishes agent behavior.
