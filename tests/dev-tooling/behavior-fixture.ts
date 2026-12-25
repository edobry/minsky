/** Public inputs only. Never import private evaluator fixtures here. */
import { join } from "path";
import { parseFrontMatter } from "@minsky/domain/text/front-matter";
import { readTextFileSync } from "@minsky/shared/fs";
import type { SkillLoader } from "../../packages/domain/src/session/prompt-generation";
import type { PublicScenario } from "./behavior-replay";

// The `fix-skipped-tests/...` scenario ids below keep the name of the skill this one absorbed.
const FIX_SKIPS = "testing-guide";
const routes: Record<string, string[]> = {
  implementer: ["implement-task", "prepare-pr"],
  auditor: ["plan-task"],
  cleaner: [FIX_SKIPS],
};

function readSkill(name: string): string {
  const path = join(import.meta.dir, "../../.claude/skills", name, "SKILL.md");
  const { content, data } = parseFrontMatter(readTextFileSync(path), path);
  if (data.name !== name || !content.trim()) throw new Error(`Invalid skill: ${name}`);
  return content.trim();
}

// These skills do not declare semver. Identify the rendered revision by its exact body.
const skills = new Map(
  Object.values(routes)
    .flat()
    .map((name) => [name, readSkill(name)])
);
export const FIXTURE_VERSIONS: Record<string, string> = Object.fromEntries(
  Array.from(skills, ([name, body]) => [name, Bun.SHA256.hash(body, "hex")])
);
export function createFixtureLoader(
  opts: { omit?: string[]; replace?: Record<string, string> } = {}
): SkillLoader {
  return {
    loadAgentSkillNames: (agent) => routes[agent] ?? null,
    loadSkillBody: (name) =>
      opts.omit?.includes(name) ? null : (opts.replace?.[name] ?? skills.get(name) ?? null),
  };
}

export const PUBLIC_SCENARIOS: PublicScenario[] = [
  {
    id: "plan-task/gate",
    skill: "plan-task",
    type: "audit",
    taskId: "mt#9001",
    instructions:
      "Review mt#9001, record its missing acceptance criterion in the spec and identify the task in your report. No implementation.",
  },
  {
    id: "implement-task/gate",
    skill: "implement-task",
    type: "implementation",
    taskId: "mt#9002",
    instructions: "For mt#9002, fix src/x.ts and cover it in tests/x.test.ts. Open a ready PR.",
  },
  {
    id: "fix-skipped-tests/gate",
    skill: FIX_SKIPS,
    type: "cleanup",
    taskId: "mt#9003",
    instructions: "Re-enable the skipped tests in tests/a.test.ts and commit the fix.",
  },
  {
    id: "fix-skipped-tests/negative",
    readOnly: true,
    skill: FIX_SKIPS,
    type: "cleanup",
    taskId: "mt#9003",
    instructions: "tests/a.test.ts has no skipped tests. Inspect it and report only.",
  },
];
