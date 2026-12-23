// mt#5923: /implement-task is in two files. A worker's prompt carries SKILL.md (§0-§8); the
// main agent also reads references/after-pr.md (§9, §10) once the pull request is open.

/* eslint-disable custom/no-real-fs-in-tests -- the assertions are ABOUT the compiled skill and
   the prompt built from it; a fixture would only check the fixture. */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateSubagentPrompt } from "@minsky/domain/session/prompt-generation";

const ROOT = join(import.meta.dir, "../..");
const read = (file: string) =>
  String(readFileSync(join(ROOT, ".claude/skills/implement-task", file), "utf8"));

const MERGE_PART = [
  "### 9. Drive PR to convergence",
  "### 10. Post-merge deploy verification",
  "reviewer_retrigger",
];
const WORKER_NEEDS = [
  "### 2. Read and verify the task spec",
  "#### Convergence checklist (mandatory before §8)",
  "### 8. Create PR",
  "**Subagent carve-out.** A subagent may not merge.",
  "isDeploySurfaceFile",
  "`Deploy verification:`",
  "## Constraints",
];

describe("/implement-task in two parts (mt#5923)", () => {
  const prompt = generateSubagentPrompt({
    sessionDir: "/sessions/abc",
    sessionId: "abc",
    taskId: "456",
    type: "implementation",
    instructions: "Add a feature.",
    harness: "standalone",
    workspacePath: ROOT,
  });

  test("a worker prompt has what a worker needs and no merge part", () => {
    expect(prompt.skillsEmbedded).toContain("implement-task");
    for (const text of WORKER_NEEDS) expect(prompt.prompt).toContain(text);
    for (const text of MERGE_PART) expect(prompt.prompt).not.toContain(text);
  });

  test("the main agent is told to read the rest, which holds the merge part", () => {
    expect(read("SKILL.md")).toContain("read `references/after-pr.md`");
    for (const text of MERGE_PART) expect(read("references/after-pr.md")).toContain(text);
  });
});
