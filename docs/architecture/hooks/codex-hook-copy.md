# The Codex hook and agent copies

`.minsky/hooks/` is the single source for the hook scripts. Two compile targets copy it:

| Target         | Output            | Banner                |
| -------------- | ----------------- | --------------------- |
| `claude-hooks` | `.claude/hooks/*` | generated-file banner |
| `codex-hooks`  | `.codex/hooks/*`  | generated-file banner |

A third target, `codex-agents`, writes `.codex/agents/<name>.toml` from `.minsky/agents/<name>/agent.ts`.

## When the Codex copies are built

Only in a checkout that already has a `.codex/` directory. That gate applies in two places:

- **Bare `minsky compile`**: the Codex targets are included only when `.codex/` exists, so a clone that
  never adopted Codex gets no Codex config it did not ask for.
- **Pre-commit**: when a commit stages a `.minsky/hooks/` source, the same step that regenerates and
  restages `.claude/hooks/*` also regenerates `.codex/hooks/*`. It restages only the paths the compile
  reports in its `filesWritten` list. Any other file sitting in either output directory, such as an
  untracked scratch file, is logged and left unstaged. A compile that reports no `filesWritten` list
  fails the step without staging anything.

Both trees are typechecked by `tsconfig.hooks.json`.

## What the Codex copy does not do

Generating the scripts does not register or enforce them. Nothing writes a `.codex/hooks.json`
manifest, so Codex runs none of these hooks. Not handled yet: mapping each hook to Codex's hook events
and verifying the contract against Codex's own documentation.

## Agents with a tool allowlist are withheld

An agent definition that declares `tools` is read-only, or otherwise restricted, on the Claude side,
because Claude Code enforces that allowlist. Its prompt usually says so as well ("you cannot modify
code"). The Codex TOML this target emits has no tool restriction. A Codex profile for such an agent
would therefore carry the claim without the enforcement.

So `codex-agents` withholds those agents. The skip is recorded in the compile result's `skipReasons`
and `definitionsSkipped`, and the withheld files are not expected outputs, so `compile --check` does
not report them missing. Today that withholds `auditor`, `fixture` and `reviewer`.

Withholding also retires a profile left by an earlier compile, so an agent that gains an allowlist
does not keep its old, unrestricted profile loadable. The file is removed only if its first two
lines are exactly the header this target writes for that agent: the generation banner, then
`# Source: .minsky/agents/<name>/agent.ts`. Marker-like wording elsewhere in a hand-written profile
never qualifies it, and a file that is not this target's output is left in place, which the skip
reason records. A dry run reports the removal without doing it. A missing file needs no action. Any
other read failure, or a generated profile that cannot be removed, fails the compile and names the
file.

## Escaping in the generated TOML

`developer_instructions` is a TOML multi-line basic string, opened with `"""` plus a line-continuation
so the file stays readable. The emitter escapes every quote in a run of three or more, a trailing run of
quotes, backslashes, control characters other than tab and LF (CR included), and a leading whitespace
character the line-continuation would otherwise trim. Exactly one leading newline is stripped from the
prompt by design. The tests check each rule by parsing the output with `Bun.TOML.parse` and comparing
the value to the source.
