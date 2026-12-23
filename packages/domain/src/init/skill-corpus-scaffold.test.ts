import { describe, expect, test } from "bun:test";

import { createMockFs } from "../interfaces/mock-fs";
import { COMPILE_GENERATED_BANNER } from "../rules/compile/banner-constants";
import type { CorpusSkill } from "../skills/corpus";
import type { ShippedSkill } from "../skills/shipped-skills";
import {
  SHIPPED_SKILLS_MANIFEST,
  describeSkillScaffoldResult,
  readSkillSelectionConfig,
  scaffoldSkillsFromCorpus,
} from "./skill-corpus-scaffold";

const REPO = "/repo";
const md = (name: string, body: string): string =>
  `---\nname: ${name}\ndescription: d\n---\n\n${body}\n`;

const required: ShippedSkill = { name: "plan-work", tier: "base", pack: "core" };
const optional: ShippedSkill = { name: "safe-git", tier: "opinionated", pack: "core" };
const shipped = [required, optional];
const GATES = "references/gates.md";

function corpus(version = "v1"): CorpusSkill[] {
  return [
    {
      name: "plan-work",
      files: [
        { path: "SKILL.md", content: md("plan-work", `plan ${version}`) },
        { path: GATES, content: `gates ${version}\n` },
      ],
    },
    { name: "safe-git", files: [{ path: "SKILL.md", content: md("safe-git", `git ${version}`) }] },
  ];
}

const run = (
  fs: ReturnType<typeof createMockFs>,
  options: { overwrite?: boolean; disabled?: string[]; version?: string } = {}
) =>
  scaffoldSkillsFromCorpus(REPO, options.overwrite ?? false, fs, {
    corpus: corpus(options.version),
    shipped,
    disabled: options.disabled ?? [],
  });

describe("scaffoldSkillsFromCorpus", () => {
  test("writes every shipped skill as a source the project owns", async () => {
    const fs = createMockFs();
    const result = await run(fs);

    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(
      md("plan-work", "plan v1")
    );
    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe("gates v1\n");
    expect(fs.files.has(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(true);
    expect(result.outcomes).toEqual([
      { name: "plan-work", action: "written" },
      { name: "safe-git", action: "written" },
    ]);
    expect(result.declinable).toEqual(["safe-git"]);
  });

  test("a second run changes nothing", async () => {
    const fs = createMockFs();
    await run(fs);
    const before = new Map(fs.files);
    const result = await run(fs);

    expect(new Map(fs.files)).toEqual(before);
    expect(result.outcomes.map((o) => o.action)).toEqual(["kept-existing", "kept-existing"]);
  });

  test("an untouched copy of an older version is replaced, but only with overwrite", async () => {
    const fs = createMockFs();
    await run(fs, { version: "v1" });

    await run(fs, { version: "v2" });
    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(md("safe-git", "git v1"));

    const result = await run(fs, { version: "v2", overwrite: true });
    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(md("safe-git", "git v2"));
    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe("gates v2\n");
    expect(result.outcomes.map((o) => o.action)).toEqual(["refreshed", "refreshed"]);
  });

  test("an edited skill is left alone and reported", async () => {
    const fs = createMockFs();
    await run(fs, { version: "v1" });
    const edited = md("safe-git", "my own wording");
    fs.files.set(`${REPO}/.minsky/skills/safe-git/SKILL.md`, edited);

    const result = await run(fs, { version: "v2", overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(edited);
    expect(result.diverged).toEqual(["safe-git"]);
    expect(describeSkillScaffoldResult(result).warnings.join("\n")).toContain("safe-git");
  });

  test("a skill the project wrote before Minsky shipped one of that name is not touched", async () => {
    const own = md("safe-git", "written here");
    const fs = createMockFs({ [`${REPO}/.minsky/skills/safe-git/SKILL.md`]: own });

    const result = await run(fs, { overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(own);
    expect(result.diverged).toEqual(["safe-git"]);
  });

  test("a project's own skill.ts of the same name wins", async () => {
    const fs = createMockFs({ [`${REPO}/.minsky/skills/safe-git/skill.ts`]: "export default {}" });

    const result = await run(fs);

    expect(fs.files.has(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(false);
    expect(result.diverged).toEqual(["safe-git"]);
  });

  test("a disabled skill is not written", async () => {
    const fs = createMockFs();
    const result = await run(fs, { disabled: ["safe-git"] });

    expect(fs.files.has(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(false);
    expect(result.outcomes).toEqual([{ name: "plan-work", action: "written" }]);
  });

  test("disabling an installed skill removes its source and its compiled copies", async () => {
    const fs = createMockFs();
    await run(fs);
    const compiled = `---\n${COMPILE_GENERATED_BANNER}\nname: safe-git\n---\n\nbody\n`;
    fs.files.set(`${REPO}/.claude/skills/safe-git/SKILL.md`, compiled);
    fs.files.set(`${REPO}/.agents/skills/safe-git/SKILL.md`, compiled);
    fs.files.set(`${REPO}/.claude/skills/plan-work/SKILL.md`, compiled);

    const result = await run(fs, { disabled: ["safe-git"] });

    expect(fs.files.has(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.claude/skills/safe-git/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.agents/skills/safe-git/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.claude/skills/plan-work/SKILL.md`)).toBe(true);
    expect(result.removed).toEqual(["safe-git"]);

    const again = await run(fs, { disabled: ["safe-git"], overwrite: true });
    expect(fs.files.has(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(false);
    expect(again.removed).toEqual([]);
  });

  test("disabling an edited skill keeps the user's file", async () => {
    const fs = createMockFs();
    await run(fs);
    const edited = md("safe-git", "my own wording");
    fs.files.set(`${REPO}/.minsky/skills/safe-git/SKILL.md`, edited);

    const result = await run(fs, { disabled: ["safe-git"] });

    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(edited);
    expect(result.keptEdited).toEqual(["safe-git"]);
  });

  test("a disabled skill with edits stays on record until its files are gone, then goes completely", async () => {
    const fs = createMockFs();
    await run(fs);
    const compiled = `---\n${COMPILE_GENERATED_BANNER}\nname: safe-git\n---\n\nbody\n`;
    fs.files.set(`${REPO}/.claude/skills/safe-git/SKILL.md`, compiled);
    fs.files.set(`${REPO}/.agents/skills/safe-git/SKILL.md`, compiled);
    fs.files.set(`${REPO}/.minsky/skills/safe-git/SKILL.md`, md("safe-git", "my own wording"));

    const first = await run(fs, { disabled: ["safe-git"], overwrite: true });
    expect(first.keptEdited).toEqual(["safe-git"]);
    const firstWarning = describeSkillScaffoldResult(first).warnings.join("\n");
    expect(firstWarning).toContain("still active");
    expect(firstWarning).toContain("minsky init --overwrite");

    // The warning is not a one-off: the record stays, so every run repeats it.
    const second = await run(fs, { disabled: ["safe-git"], overwrite: true });
    expect(second.keptEdited).toEqual(["safe-git"]);

    // The user follows the advice and deletes the edited source.
    fs.files.delete(`${REPO}/.minsky/skills/safe-git/SKILL.md`);
    const third = await run(fs, { disabled: ["safe-git"], overwrite: true });

    expect(third.removed).toEqual(["safe-git"]);
    expect(fs.files.has(`${REPO}/.claude/skills/safe-git/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.agents/skills/safe-git/SKILL.md`)).toBe(false);
    const manifest = JSON.parse(fs.files.get(`${REPO}/${SHIPPED_SKILLS_MANIFEST}`) ?? "{}");
    expect(Object.keys(manifest.skills)).toEqual(["plan-work"]);
  });

  test("a disabled skill with no record and no source loses a compiled copy that is ours", async () => {
    const compiled = `---\n${COMPILE_GENERATED_BANNER}\nname: safe-git\n---\n\nbody\n`;
    const fs = createMockFs({ [`${REPO}/.claude/skills/safe-git/SKILL.md`]: compiled });

    await run(fs, { disabled: ["safe-git"] });

    expect(fs.files.has(`${REPO}/.claude/skills/safe-git/SKILL.md`)).toBe(false);
  });

  test("a disabled skill the project wrote itself keeps its source and its compiled copy", async () => {
    const compiled = `---\n${COMPILE_GENERATED_BANNER}\nname: safe-git\n---\n\nbody\n`;
    const own = md("safe-git", "written here");
    const fs = createMockFs({
      [`${REPO}/.minsky/skills/safe-git/SKILL.md`]: own,
      [`${REPO}/.claude/skills/safe-git/SKILL.md`]: compiled,
    });

    const result = await run(fs, { disabled: ["safe-git"], overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/safe-git/SKILL.md`)).toBe(own);
    expect(fs.files.has(`${REPO}/.claude/skills/safe-git/SKILL.md`)).toBe(true);
    expect(result.removed).toEqual([]);
  });

  test("disabling a skill of several files with one edited deletes none of them", async () => {
    const bothOptional: ShippedSkill[] = [{ ...required, tier: "opinionated" }, optional];
    const options = { corpus: corpus(), shipped: bothOptional };
    const fs = createMockFs();
    await scaffoldSkillsFromCorpus(REPO, false, fs, options);
    fs.files.set(`${REPO}/.minsky/skills/plan-work/${GATES}`, "my gates\n");

    const result = await scaffoldSkillsFromCorpus(REPO, true, fs, {
      ...options,
      disabled: ["plan-work"],
    });

    expect(result.keptEdited).toEqual(["plan-work"]);
    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(
      md("plan-work", "plan v1")
    );
    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe("my gates\n");
    expect(describeSkillScaffoldResult(result).warnings.join("\n")).toContain(GATES);
  });

  test("a skill of several files that the project wrote itself gets no file added", async () => {
    const own = md("plan-work", "written here");
    const fs = createMockFs({ [`${REPO}/.minsky/skills/plan-work/SKILL.md`]: own });

    const result = await run(fs, { overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(own);
    expect(fs.files.has(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe(false);
    expect(result.diverged).toEqual(["plan-work"]);
    const manifest = JSON.parse(fs.files.get(`${REPO}/${SHIPPED_SKILLS_MANIFEST}`) ?? "{}");
    expect(Object.keys(manifest.skills)).toEqual(["safe-git"]);
  });

  test("an edited skill whose reference file the user deleted does not get it back", async () => {
    const fs = createMockFs();
    await run(fs);
    const edited = md("plan-work", "my own wording");
    fs.files.set(`${REPO}/.minsky/skills/plan-work/SKILL.md`, edited);
    fs.files.delete(`${REPO}/.minsky/skills/plan-work/${GATES}`);

    const result = await run(fs, { version: "v2", overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(edited);
    expect(fs.files.has(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe(false);
    expect(result.diverged).toEqual(["plan-work"]);
  });

  test("an installed skill with only a reference file edited keeps the edit and refreshes the rest", async () => {
    const fs = createMockFs();
    await run(fs, { version: "v1" });
    fs.files.set(`${REPO}/.minsky/skills/plan-work/${GATES}`, "my gates\n");

    const result = await run(fs, { version: "v2", overwrite: true });

    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/${GATES}`)).toBe("my gates\n");
    expect(fs.files.get(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(
      md("plan-work", "plan v2")
    );
    expect(result.diverged).toEqual(["plan-work"]);
  });

  test("a compiled copy without Minsky's banner is somebody else's and stays", async () => {
    const fs = createMockFs();
    await run(fs);
    fs.files.set(
      `${REPO}/.agents/skills/safe-git/SKILL.md`,
      "---\nname: safe-git\n---\n\ntheirs\n"
    );

    await run(fs, { disabled: ["safe-git"] });

    expect(fs.files.has(`${REPO}/.agents/skills/safe-git/SKILL.md`)).toBe(true);
  });

  test("a skill that a required rule names cannot be disabled", async () => {
    const fs = createMockFs();
    const result = await run(fs, { disabled: ["plan-work", "no-such-skill"] });

    expect(fs.files.has(`${REPO}/.minsky/skills/plan-work/SKILL.md`)).toBe(true);
    expect(result.refusedDisables).toEqual(["plan-work"]);
    expect(result.unknownDisables).toEqual(["no-such-skill"]);
    const warnings = describeSkillScaffoldResult(result).warnings.join("\n");
    expect(warnings).toContain("plan-work");
    expect(warnings).toContain("no-such-skill");
  });

  test("records what it installed, so a later run can tell an edit from an old version", async () => {
    const fs = createMockFs();
    await run(fs);
    const manifest = JSON.parse(fs.files.get(`${REPO}/${SHIPPED_SKILLS_MANIFEST}`) ?? "{}");

    expect(Object.keys(manifest.skills)).toEqual(["plan-work", "safe-git"]);
    expect(Object.keys(manifest.skills["plan-work"])).toEqual(["SKILL.md", GATES]);
  });
});

describe("readSkillSelectionConfig", () => {
  test("reads skills.disabled from the project config", async () => {
    const fs = createMockFs({
      [`${REPO}/.minsky/config.yaml`]: "skills:\n  disabled:\n    - safe-git\n",
    });
    expect(await readSkillSelectionConfig(REPO, fs)).toEqual({ disabled: ["safe-git"] });
  });

  test("a project without config, or without the key, disables nothing", async () => {
    expect(await readSkillSelectionConfig(REPO, createMockFs())).toEqual({ disabled: [] });
    const fs = createMockFs({ [`${REPO}/.minsky/config.yaml`]: "tasks:\n  backend: minsky\n" });
    expect(await readSkillSelectionConfig(REPO, fs)).toEqual({ disabled: [] });
  });

  test("a config that does not parse is reported, not read as empty", async () => {
    const fs = createMockFs({ [`${REPO}/.minsky/config.yaml`]: "skills: [unclosed\n" });
    const config = await readSkillSelectionConfig(REPO, fs);
    expect(config.disabled).toEqual([]);
    expect(config.parseError).toContain("config.yaml");
  });
});
