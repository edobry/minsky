/** Disposable evaluator targets only. No package loading, user configuration, or executable installation. */
import { join } from "path";
import { parseFrontMatter } from "@minsky/domain/text/front-matter";
import { readTextFileSync } from "@minsky/shared/fs";
import {
  buildContent,
  DEFAULT_AGENTS_MD_SECTIONS,
} from "../../packages/domain/src/compile/targets/agents-md";
import { buildClaudeMdContent } from "../../packages/domain/src/compile/targets/claude-md";
import { buildClaudeRulesContent } from "../../packages/domain/src/compile/targets/claude-rules";
import { buildSkillMd } from "../../packages/domain/src/compile/targets/claude-skills";
import type { Rule } from "../../packages/domain/src/rules/types";
import { getEnforcement } from "../../packages/domain/src/rules/enforcement-mapping";
import { RULE_BUNDLES, type RuleBundle } from "../../packages/domain/src/rules/rule-bundles";
import { BEHAVIOR_BUNDLES } from "./behavior-scenarios";

export type PilotTarget = "codex" | "claude";
const SCOPED = ".claude/rules";
const VERSION = 1;

interface Sidecar {
  version: number;
  id: string;
  rules: readonly string[];
  skill?: string;
  mechanisms: readonly string[];
  effective?: string;
  targetOnly?: PilotTarget;
}

// Which rules, skill and check each pilot covers is defined once, in product code. The
// evaluator adds only what it needs on top. Paths never come from a project manifest.
const [PRESERVE, CANONICAL, BATCH] = RULE_BUNDLES;
const checkFiles = (bundle: RuleBundle): string[] =>
  bundle.checks.flatMap(({ entry }) =>
    (getEnforcement(entry)?.mechanisms ?? []).flatMap((check) => check.configPath ?? [])
  );

export const PILOTS = [
  {
    id: PRESERVE.id,
    version: VERSION,
    rules: PRESERVE.rules,
    skill: PRESERVE.skill,
    effective: "effective:eslint",
    mechanisms: [...checkFiles(PRESERVE), "eslint.config.js"],
  },
  {
    id: CANONICAL.id,
    version: VERSION,
    rules: CANONICAL.rules,
    effective: "effective:pre-tool-use",
    targetOnly: "claude",
    mechanisms: [
      ".minsky/hooks/check-generated-file-edit.ts",
      ...checkFiles(CANONICAL),
      ".claude/settings.json",
    ],
  },
  {
    id: BATCH.id,
    version: VERSION,
    rules: BATCH.rules,
    effective: "effective:eslint",
    // Both rules import their detection from db-call-detection.js.
    mechanisms: [...checkFiles(BATCH), "eslint-rules/db-call-detection.js", "eslint.config.js"],
  },
] as const satisfies readonly Sidecar[];

const rulePath = (id: string) => `.minsky/rules/${id}.mdc`;
const skillPath = (name: string) => `skills/${name}/SKILL.md`;

/** Only the fixture loader reads the checkout. Executables are opaque text. */
export function pilotSources(): Map<string, string> {
  const files = new Map<string, string>();
  function read(id: string, path: string) {
    files.set(id, readTextFileSync(join(import.meta.dir, "../..", path)));
  }
  for (const pilot of PILOTS) {
    for (const id of pilot.rules) read(id, rulePath(id));
    for (const path of pilot.mechanisms) read(path, path);
  }
  read(PRESERVE.skill, `.minsky/${skillPath(PRESERVE.skill)}`);
  return files;
}

type Signal = "installed" | "disabled" | "verified";
type Status = Signal | "unverified" | "advisory" | "unavailable";

export function resolvePilot(
  target: PilotTarget,
  sources: ReadonlyMap<string, string>,
  // The caller supplies evidence for this target and revision. File presence alone is insufficient.
  evidence: Partial<Record<string, { status: Signal; target: PilotTarget; digest: string }>>,
  selected: readonly Pick<Sidecar, "id" | "version">[] = PILOTS
) {
  const seen = new Set<string>();
  const pilots: Sidecar[] = selected.map(({ id, version }) => {
    const entry = PILOTS.find((p) => p.id === id);
    if (!entry || version !== entry.version)
      throw new Error(`Unsupported pilot version: ${id}@${version}`);
    if (seen.has(id)) throw new Error(`duplicate pilot: ${id}`);
    seen.add(id);
    return entry;
  });

  const guidance: Record<string, string> = {};
  const gaps: string[] = [];
  const rules: Rule[] = [];
  for (const pilot of pilots) {
    for (const id of pilot.rules) {
      const { content, data } = parseFrontMatter(sources.get(id) ?? "", id);
      if (!content.trim()) {
        gaps.push(`missing:${id}`);
        continue;
      }
      rules.push({
        id,
        format: "minsky",
        path: rulePath(id),
        content,
        name: data.name,
        globs: data.globs,
        alwaysApply: data.alwaysApply,
        description: data.description,
      });
    }
    if (pilot.skill) {
      const { content, data } = parseFrontMatter(sources.get(pilot.skill) ?? "", pilot.skill);
      if (data.name !== pilot.skill || !content.trim() || !data.description) {
        gaps.push(`missing:${pilot.skill}`);
      } else {
        const folder = target === "codex" ? ".agents" : ".claude";
        guidance[`${folder}/${skillPath(pilot.skill)}`] = buildSkillMd({
          name: pilot.skill,
          description: data.description,
          content,
          userInvocable: data["user-invocable"],
        });
      }
    }
  }
  const root =
    target === "codex"
      ? buildContent(rules, DEFAULT_AGENTS_MD_SECTIONS)
      : buildClaudeMdContent(rules);
  if (root.rulesIncluded.length)
    guidance[target === "codex" ? "AGENTS.md" : "CLAUDE.md"] = root.content;
  const routed = new Set(root.rulesIncluded);
  if (target === "claude") {
    const scoped = buildClaudeRulesContent(rules, SCOPED);
    for (const file of scoped.files) guidance[file.path] = file.content;
    for (const id of scoped.rulesIncluded) routed.add(id);
  }
  for (const rule of rules) if (!routed.has(rule.id)) gaps.push(`unrouted:${rule.id}`);

  const controls = pilots.map(({ id, mechanisms, effective, targetOnly }) => {
    // The evaluator supplies a snapshot of resolved settings for the exercised target.
    // A repository checkout by itself has no effective settings or proof of execution.
    const required = effective ? [...mechanisms, effective] : mechanisms;
    const unsupported = targetOnly !== undefined && targetOnly !== target;
    if (unsupported) gaps.push(`unsupported:${id}`);
    const missing = required.filter((path) => !sources.get(path)?.trim());
    const digest = Bun.SHA256.hash(
      JSON.stringify([target, id, required.map((path) => [path, sources.get(path)])]),
      "hex"
    );
    const receipt = evidence[id];
    const status: Status = !mechanisms.length
      ? "advisory"
      : missing.length
        ? "unavailable"
        : !unsupported && receipt?.target === target && receipt.digest === digest
          ? receipt.status
          : "unverified";
    if (status !== "advisory" && status !== "verified") gaps.push(`${status}:${id}`);
    return { id, mechanisms, missing, digest, status };
  });
  const evaluation = pilots.map(({ id }) => {
    const controls = BEHAVIOR_BUNDLES[id]?.controls;
    if (!controls?.length) throw new Error(`Missing evaluator: ${id}`);
    return { id, controls };
  });
  return { guidance, controls, evaluation, gaps };
}

interface TargetSnapshot {
  files: Record<string, string>;
  owned: Record<string, { content: string; version: number }>;
}

/** Apply only guidance previously resolved for a disposable target. Ownership receipts
 * are exact contents from the previous install, never inferred from a path or banner. */
export function applyPilot(
  before: TargetSnapshot,
  desired: Record<string, string>,
  version: number = VERSION
) {
  const incompatible = Object.keys(before.owned).filter(
    (path) => before.owned[path]?.version !== version
  );
  if (incompatible.length)
    return { files: before.files, owned: before.owned, conflicts: incompatible };
  const files = { ...before.files };
  const owned: Record<string, { content: string; version: number }> = {};
  const conflicts: string[] = [];
  for (const path of new Set([...Object.keys(before.owned), ...Object.keys(desired)])) {
    if (
      Object.hasOwn(files, path) &&
      (!Object.hasOwn(before.owned, path) || files[path] !== before.owned[path]?.content)
    ) {
      conflicts.push(path);
      continue;
    }
    const content = desired[path];
    if (Object.hasOwn(desired, path) && content !== undefined) {
      files[path] = content;
      owned[path] = { content, version };
    } else {
      delete files[path];
    }
  }
  return { files, owned, conflicts };
}
