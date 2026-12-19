/**
 * Codex Agents Compile Target (mt#3854)
 *
 * Reads the same `.minsky/agents/<name>/agent.ts` definitions the
 * `claude-agents` target reads and emits `.codex/agents/<name>.toml`, the shape
 * the hand-made `.codex/` port used: a `name`, a `description`, and the prompt
 * body as `developer_instructions`.
 *
 * Discovery, import and validation are shared via `./agent-target`; this module
 * owns only the TOML serializer.
 *
 * ## Why hand-rolled TOML
 *
 * The repo has no TOML stringifier: no `@iarna/toml` / `smol-toml` dependency,
 * and `Bun.TOML` exposes `parse` only (verified 2026-08-22 —
 * `Object.keys(Bun.TOML)` is `["parse"]`). Rather than take a dependency for
 * three scalar keys, this emits them directly. The escaping below is therefore
 * the load-bearing part, and it is written against the TOML v1.0.0 string
 * rules rather than against the three values that happen to exist today.
 *
 * @see mt#3854 — this target
 * @see mt#4431 — the hooks manifest and the reachability question
 * @see ADR-016 — compile pipeline convergence
 */

import { COMPILE_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import { makeAgentTarget, realDynamicImport } from "./agent-target";
import type { DynamicImportFn } from "./agent-target";
import type { AgentDefinition } from "../../definitions/types";
import type { MinskyCompileTarget } from "../types";

// ---------------------------------------------------------------------------
// TOML string emission
// ---------------------------------------------------------------------------

/**
 * C0 control characters (minus the ones with a shorthand escape below) plus
 * DEL, which TOML requires be written as `\uXXXX` inside a basic string.
 *
 * Built from escape sequences rather than literal characters on purpose: a
 * literal control byte in the source makes the file read as binary to `grep`
 * and trips `no-control-regex` / `no-irregular-whitespace`. The set excludes
 * 	 (tab),
 * shorthand replacements that run before it: tab (0x09), LF (0x0A) and CR (0x0D).
 * shorthand replacements that run before it.
 */
// eslint-disable-next-line no-control-regex -- emitting valid TOML requires escaping exactly this set
const TOML_CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]", "g");

/**
 * Escape a value for a TOML **basic string** (the `"..."` form).
 *
 * Per TOML v1.0.0, a basic string may not contain a literal backslash, an
 * unescaped double quote, or a raw control character. Backslash is escaped
 * FIRST — escaping it after the quote rule would double-escape the backslashes
 * that rule just introduced.
 */
export function escapeTomlBasicString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(
      TOML_CONTROL_CHARS,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`
    );
}

/**
 * Control characters TOML forbids raw inside a MULTI-LINE basic string: the
 * basic-string set above plus CR. Tab and LF stay raw — LF is the point of the
 * multi-line form. A raw CR is rejected outright and a raw CRLF reads back as
 * LF, so either way the value would not survive a round trip.
 */
// eslint-disable-next-line no-control-regex -- emitting valid TOML requires escaping exactly this set
const TOML_MULTILINE_CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B-\\u001F\\u007F]", "g");

/** The whitespace the opening line-continuation would trim, mapped to its escape. */
const LEADING_WHITESPACE_ESCAPES: Record<string, string> = {
  " ": "\\u0020",
  "\t": "\\t",
  "\n": "\\n",
};

function escapeMultilineControl(ch: string): string {
  if (ch === "\r") return "\\r";
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`;
}

/**
 * Escape a value for a TOML **multi-line basic string**, as `buildAgentToml`
 * emits it: after an opening `"""` plus line-continuation, before a closing
 * line-continuation plus `"""`.
 *
 * Newlines and quotes stay raw where TOML allows, which is the whole point — an
 * agent prompt is thousands of lines of Markdown, and escaping every newline
 * would make the output unreviewable. What must be escaped:
 *
 * 1. **Backslashes** — an escape introducer here too. Agent prompts in this
 *    repo contain regexes.
 * 2. **Every quote in a run of three or more.** Escaping only the first quote
 *    of a four-quote run leaves three raw quotes, which close the string.
 * 3. **A trailing run of quotes**, so the body cannot fuse with the closing
 *    delimiter. Split off BEFORE the other rules, so a quote that rule 2
 *    already escaped is never escaped twice.
 * 4. **Control characters other than tab and LF**, CR included.
 * 5. **A leading whitespace character.** The opening line-continuation trims
 *    every space, tab and newline after it, so an indented first line or
 *    leading blank lines would vanish. Escaping the first one is enough: an
 *    escape sequence is not whitespace, so trimming stops there and the rest is
 *    kept verbatim.
 */
export function escapeTomlMultilineString(value: string): string {
  const trailingQuotes = /"*$/.exec(value)?.[0] ?? "";
  const core = value.slice(0, value.length - trailingQuotes.length);

  let out =
    core
      .replace(/\\/g, "\\\\")
      .replace(/"{3,}/g, (run) => '\\"'.repeat(run.length))
      .replace(TOML_MULTILINE_CONTROL_CHARS, escapeMultilineControl) +
    '\\"'.repeat(trailingQuotes.length);

  const leading = LEADING_WHITESPACE_ESCAPES[out[0] ?? ""];
  if (leading !== undefined) out = leading + out.slice(1);
  return out;
}

/**
 * Build `<name>.toml` content from a validated AgentDefinition.
 *
 * Deliberately narrow: `name`, `description` and `developer_instructions` are
 * the keys the hand-made `.codex/agents/*.toml` files carried, and emitting
 * fields Codex may not read would be inventing a contract rather than matching
 * one. The richer Claude frontmatter (`tools`, `model`, `skills`,
 * `permission-mode`, …) is intentionally NOT emitted — mapping it needs Codex's
 * agent-config documentation, which belongs with the same verification mt#4431
 * does for the hooks manifest, not a guess here.
 */
export function buildAgentToml(agent: AgentDefinition): string {
  const body = agent.prompt.startsWith("\n") ? agent.prompt.slice(1) : agent.prompt;

  // The delimiters sit on their own lines so the file stays readable — a 40KB
  // prompt on one line is unreviewable — and each is followed by a `\`
  // line-continuation, which TOML defines as trimming that newline and any
  // whitespace after it.
  //
  // Without the continuations the parsed value gains a leading and trailing
  // newline the source never had. TOML says a newline immediately after the
  // opening delimiter is trimmed, but `Bun.TOML.parse` does not do so
  // (measured — the round-trip test in codex-targets.test.ts failed on exactly
  // that), and relying on any parser's trimming would make the emitted value
  // depend on which parser reads it. The continuations make the round-trip
  // exact by construction instead, which is why that test asserts equality with
  // the source rather than equality-modulo-newlines.
  return [
    // SC6: `check-generated-file-edit.ts` decides by CONTENT, not path — it
    // scans the first lines for a generation banner. The hooks output inherits
    // one from the shared copy target; a `.toml` has no such convention, so
    // without these two lines a hand-edit of a generated agent file would be
    // permitted. `COMPILE_GENERATED_BANNER` is the shared constant the guard's
    // own pattern list is built against, imported rather than retyped so the
    // emit side and the detect side cannot drift (mt#1798).
    COMPILE_GENERATED_BANNER,
    `# Source: .minsky/agents/${agent.name}/agent.ts`,
    `name = "${escapeTomlBasicString(agent.name)}"`,
    `description = "${escapeTomlBasicString(agent.description)}"`,
    `developer_instructions = """\\`,
    `${escapeTomlMultilineString(body)}\\`,
    `"""`,
    "",
  ].join("\n");
}

/**
 * Why an agent cannot be emitted for Codex, or null when it can.
 *
 * A `tools` allowlist is a structural restriction on the Claude side, and the
 * prompts of those agents say so ("you cannot modify code"). This target emits
 * no tool restriction (see `buildAgentToml`), so a Codex profile for such an
 * agent would carry the claim without the enforcement — an agent told it is
 * read-only while holding every tool. Withholding it is the honest output until
 * a Codex-side restriction is mapped (mt#4431). An agent with no allowlist is
 * unrestricted on both sides and emits unchanged.
 */
export function codexUnsupportedReason(agent: AgentDefinition): string | null {
  if (agent.tools !== undefined) {
    return (
      "declares a tools allowlist, which this target cannot enforce in Codex; " +
      "emitting it would ship the prompt's restriction claim without the restriction"
    );
  }
  return null;
}

/**
 * True when `content` opens with exactly the two header lines `buildAgentToml`
 * writes for `agent`: the shared banner, then this agent's source path. Both
 * must be the file's first two lines, so marker-like prose elsewhere in a
 * hand-written profile can never make it look generated.
 */
export function isCodexAgentProfile(content: string, agent: AgentDefinition): boolean {
  const [first, second] = content.split("\n", 2);
  return (
    first === COMPILE_GENERATED_BANNER &&
    second === `# Source: .minsky/agents/${agent.name}/agent.ts`
  );
}

/** Build the codex-agents target, injecting a dynamic-import function for tests. */
function makeCodexAgentsTarget(
  dynamicImport: DynamicImportFn = realDynamicImport
): MinskyCompileTarget {
  return makeAgentTarget(
    {
      id: "codex-agents",
      displayName: "Codex Agents",
      outputDirSegments: [".codex", "agents"],
      outputExtension: ".toml",
      // Unlike `.claude/agents/`, nothing hand-authored survives here once this
      // target owns the directory — every file is generated, so `--check`
      // SHOULD report orphans. That is what turns a leftover into a build
      // failure instead of the silent fossil mt#3854 was filed about.
      sharedOutputDirectory: false,
      buildContent: buildAgentToml,
      unsupportedReason: codexUnsupportedReason,
      isOwnOutput: isCodexAgentProfile,
    },
    dynamicImport
  );
}

export const codexAgentsTarget = makeCodexAgentsTarget();

/** Export factory for test injection */
export { makeCodexAgentsTarget };
