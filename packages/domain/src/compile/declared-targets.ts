/**
 * `compile.targets` in `.minsky/config.yaml`: the project's declared list of what a bare compile
 * writes (mt#6290). Without the key, the targets are picked by what is already on disk, so a
 * checkout without the outputs gets fewer of them.
 *
 * A separate module with light imports because the commit hook uses it too
 * (`src/hooks/pre-commit.ts`), and must not load every compile target to do so.
 */

import realFs from "fs/promises";
import path from "path";
import { parse as parseYaml } from "yaml";
import type { MinskyCompileFsDeps } from "./types";
import type { MonolithicOwnership } from "./monolithic-ownership";

export type CompileSource = "skills" | "rules" | "agents" | "hooks";

/** The `.minsky/` folder each target is compiled from, in compile order. */
const TARGET_SOURCES = {
  "claude-skills": "skills",
  "codex-skills": "skills",
  "cursor-rules-ts": "rules",
  // Before `claude-rules`, which writes the always-apply rules as well when there is no CLAUDE.md.
  "claude.md": "rules",
  "agents.md": "rules",
  "claude-rules": "rules",
  "claude-agents": "agents",
  "claude-hooks": "hooks",
  "codex-hooks": "hooks",
  "codex-agents": "agents",
} satisfies Record<string, CompileSource>;

export const COMPILE_TARGET_ORDER = Object.keys(TARGET_SOURCES);

/**
 * The declared list, or `undefined` when the project declares none.
 *
 * Read from the committed `config.yaml` only, so that every checkout gets the same set. A missing
 * or unreadable file means no list; a list that is there and malformed is refused.
 */
export async function readDeclaredCompileTargets(
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile"> = realFs as MinskyCompileFsDeps
): Promise<string[] | undefined> {
  let parsed: unknown;
  try {
    const configPath = path.join(workspacePath, ".minsky", "config.yaml");
    parsed = parseYaml(String(await fsDeps.readFile(configPath, "utf-8")));
  } catch {
    // intentional-swallow: no config file is common, and an unparseable one is reported by the
    // configuration loader. Both leave the selection as it is without the key.
    return undefined;
  }

  const targets = (parsed as { compile?: { targets?: unknown } } | null)?.compile?.targets;
  if (targets === undefined) return undefined;
  if (
    !Array.isArray(targets) ||
    targets.length === 0 ||
    !targets.every((target): target is string => typeof target === "string")
  ) {
    throw new Error(
      "compile.targets in .minsky/config.yaml must be a non-empty list of compile target names."
    );
  }
  return targets;
}

/**
 * Which of the declared targets to compile. The list wins over the checks for an existing output
 * and for the recorded harness. It does not win over file ownership: a `CLAUDE.md` or `AGENTS.md`
 * that Minsky did not generate is left alone and listed under `foreign`.
 */
export function selectDeclaredTargets(
  declared: readonly string[],
  sources: Record<CompileSource, boolean>,
  ownership?: { claudeMd: MonolithicOwnership; agentsMd: MonolithicOwnership }
): { targets: string[]; foreign: { target: string; output: string }[] } {
  const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(", ");

  const unknown = declared.filter((name) => !COMPILE_TARGET_ORDER.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `compile.targets in .minsky/config.yaml names ${quoted(unknown)}, which is not a compile ` +
        `target. The targets are: ${COMPILE_TARGET_ORDER.join(", ")}.`
    );
  }

  const wanted = Object.entries(TARGET_SOURCES).filter(([target]) => declared.includes(target));

  const sourceless = wanted.filter(([, source]) => !sources[source]);
  if (sourceless.length > 0) {
    const detail = sourceless.map(([target, source]) => `${target} (no .minsky/${source})`);
    throw new Error(
      `compile.targets in .minsky/config.yaml names targets with nothing to compile from: ` +
        `${detail.join(", ")}.`
    );
  }

  const monolithic: Record<string, { output: string; owner: MonolithicOwnership | undefined }> = {
    "claude.md": { output: "CLAUDE.md", owner: ownership?.claudeMd },
    "agents.md": { output: "AGENTS.md", owner: ownership?.agentsMd },
  };
  const targets: string[] = [];
  const foreign: { target: string; output: string }[] = [];
  for (const [target] of wanted) {
    const file = monolithic[target];
    if (file?.owner === "foreign" || file?.owner === "unreadable") {
      foreign.push({ target, output: file.output });
    } else {
      targets.push(target);
    }
  }
  return { targets, foreign };
}
