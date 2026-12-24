/**
 * Three hooks in a checkout whose generated folders are not there, or not whole (mt#6337).
 * Each reads the hand-written sources, says that it does not know, or names the compile that
 * writes the folder. None starts a compile: the functions under test take reads only.
 * Every path and file here is made up and held in memory.
 */
import { describe, expect, test } from "bun:test";
import {
  buildCalibrationRecord,
  skillDescriptionAt,
  skillKeywordsFrom,
  type SkillFileReads,
} from "./knowledge-acquisition-detector";
import { rerunInstruction } from "./post-merge-pull";
import {
  decideAndUpdate,
  rebaseSwitchedFolders,
  snapshotMtimes,
  type FsDeps,
} from "./skill-staleness-detector";

const ROOT = "/made-up/checkout";
const BASELINE_FILE = "/made-up/home/baseline.json";

interface HeldFile {
  mtimeMs: number;
  content?: string;
}

/** Files by absolute path; a folder is there when a file is under it. Counts writes. */
function heldFs(files: Record<string, HeldFile>): FsDeps & { writes: number } {
  const isDir = (dir: string): boolean => Object.keys(files).some((f) => f.startsWith(`${dir}/`));
  const held = {
    writes: 0,
    existsSync: (p: string) => p in files || isDir(p),
    readFileSync: (p: string) => {
      const file = files[p];
      if (!file) throw new Error(`ENOENT: ${p}`);
      return file.content ?? "";
    },
    writeFileSync: (p: string, data: string) => {
      held.writes += 1;
      files[p] = { mtimeMs: 1, content: data };
    },
    readdirSync: (dir: string) => {
      if (!isDir(dir)) throw new Error(`ENOENT: ${dir}`);
      const names = new Set(
        Object.keys(files)
          .filter((f) => f.startsWith(`${dir}/`))
          .map((f) => f.slice(dir.length + 1).split("/")[0] ?? "")
      );
      return [...names].map((name) => ({
        name,
        isDirectory: () => isDir(`${dir}/${name}`),
        isFile: () => `${dir}/${name}` in files,
        isSymbolicLink: () => false,
      }));
    },
    statSync: (p: string) => {
      const file = files[p];
      if (!file) throw new Error(`ENOENT: ${p}`);
      return { mtimeMs: file.mtimeMs, size: (file.content ?? "").length };
    },
    mkdirSync: () => {},
    appendFileSync: () => {},
    renameSync: (from: string, to: string) => {
      const file = files[from];
      if (!file) throw new Error(`ENOENT: ${from}`);
      files[to] = file;
      delete files[from];
    },
    unlinkSync: (p: string) => {
      delete files[p];
    },
  };
  return held;
}

const at = (relative: string): string => `${ROOT}/${relative}`;

const SOURCE_SKILL = ".minsky/skills/alpha/SKILL.md";
const SOURCE_SKILL_TS = ".minsky/skills/beta/skill.ts";
const SOURCE_AGENT = ".minsky/agents/one/agent.ts";
const SOURCE_AGENT_PROMPT = ".minsky/agents/one/prompt.md";
const RULE = ".minsky/rules/a.mdc";
const COMPILED_SKILL = ".claude/skills/alpha/SKILL.md";
const COMPILED_SKILL_BETA = ".claude/skills/beta/SKILL.md";
const COMPILED_AGENT = ".claude/agents/one.md";

const sources = (): Record<string, HeldFile> => ({
  [at(SOURCE_SKILL)]: { mtimeMs: 10 },
  [at(SOURCE_SKILL_TS)]: { mtimeMs: 20 },
  [at(".minsky/skills/beta/skill.test.ts")]: { mtimeMs: 25 },
  [at(SOURCE_AGENT)]: { mtimeMs: 30 },
  [at(SOURCE_AGENT_PROMPT)]: { mtimeMs: 40 },
  [at(RULE)]: { mtimeMs: 50 },
});

const compiled = (): Record<string, HeldFile> => ({
  [at(COMPILED_SKILL)]: { mtimeMs: 100 },
  [at(COMPILED_SKILL_BETA)]: { mtimeMs: 200 },
  [at(COMPILED_AGENT)]: { mtimeMs: 300 },
});

const SOURCES_SNAPSHOT = {
  [SOURCE_SKILL]: 10,
  [SOURCE_SKILL_TS]: 20,
  [SOURCE_AGENT]: 30,
  [SOURCE_AGENT_PROMPT]: 40,
  [RULE]: 50,
};
const COMPILED_SNAPSHOT = {
  [COMPILED_SKILL]: 100,
  [COMPILED_SKILL_BETA]: 200,
  [COMPILED_AGENT]: 300,
  [RULE]: 50,
};

describe("skill staleness: the folders it watches", () => {
  test("no generated folder: the sources are watched in its place, and nothing is written", () => {
    const fs = heldFs(sources());
    expect(snapshotMtimes(ROOT, fs)).toEqual(SOURCES_SNAPSHOT);
    expect(fs.writes).toBe(0);
  });

  test("generated folders there: only they are watched, as before", () => {
    expect(snapshotMtimes(ROOT, heldFs({ ...sources(), ...compiled() }))).toEqual(
      COMPILED_SNAPSHOT
    );
  });

  test("a generated folder that holds no watched file yet is not read as complete", () => {
    const fs = heldFs({
      ...sources(),
      [at(".claude/skills/alpha/SKILL.md.partial")]: { mtimeMs: 1 },
      [at(COMPILED_AGENT)]: { mtimeMs: 300 },
    });
    expect(snapshotMtimes(ROOT, fs)).toEqual({
      [SOURCE_SKILL]: 10,
      [SOURCE_SKILL_TS]: 20,
      [COMPILED_AGENT]: 300,
      [RULE]: 50,
    });
  });

  test("neither folder: nothing for that root", () => {
    expect(snapshotMtimes(ROOT, heldFs({ [at(RULE)]: { mtimeMs: 50 } }))).toEqual({ [RULE]: 50 });
  });
});

describe("skill staleness: a turn without the generated folders", () => {
  const turn = (files: Record<string, HeldFile>) => {
    const result = decideAndUpdate({
      projectDir: ROOT,
      sessionId: "made-up-session",
      env: {},
      fs: heldFs(files),
      baselinePathOverride: BASELINE_FILE,
    });
    if (result.newBaseline) {
      files[BASELINE_FILE] = { mtimeMs: 1, content: JSON.stringify(result.newBaseline) };
    }
    return result;
  };

  test("a source edited after the first turn is reported", () => {
    const files = sources();
    expect(turn(files).injection).toBeNull();
    files[at(SOURCE_SKILL)] = { mtimeMs: 11 };
    const second = turn(files);
    expect(second.injection).toContain(SOURCE_SKILL);
    expect(second.injection).not.toContain(SOURCE_SKILL_TS);
  });

  test("a compile that runs between turns is not a deletion of every source", () => {
    const files = sources();
    turn(files);
    Object.assign(files, compiled());
    const second = turn(files);
    expect(second.injection).toBeNull();
    expect(second.newBaseline?.baseline).toEqual(COMPILED_SNAPSHOT);
    // From then on the generated files are what is compared.
    files[at(COMPILED_SKILL)] = { mtimeMs: 101 };
    expect(turn(files).injection).toContain(COMPILED_SKILL);
  });

  test("generated files cleaned away between turns: the sources become the baseline", () => {
    const files = { ...sources(), ...compiled() };
    turn(files);
    for (const file of Object.keys(compiled())) delete files[file];
    const second = turn(files);
    expect(second.injection).toBeNull();
    expect(second.newBaseline?.baseline).toEqual(SOURCES_SNAPSHOT);
  });

  test("one generated file deleted while the folder stays is still reported, as before", () => {
    const files = { ...sources(), ...compiled() };
    turn(files);
    delete files[at(COMPILED_SKILL_BETA)];
    expect(turn(files).injection).toContain(COMPILED_SKILL_BETA);
  });

  test("a compile and a rule edit in the same turn: the rule is reported, the switch is not", () => {
    const files = sources();
    turn(files);
    Object.assign(files, compiled());
    files[at(RULE)] = { mtimeMs: 51 };
    const second = turn(files);
    expect(second.injection).toContain(RULE);
    expect(second.injection).not.toContain(SOURCE_SKILL);
    expect(second.injection).not.toContain(COMPILED_SKILL);
    expect(second.injection).not.toContain(SOURCE_AGENT);
    // The rule keeps the baseline it had; the switched folders start again.
    expect(second.newBaseline?.baseline).toEqual(COMPILED_SNAPSHOT);
    expect(second.newBaseline?.lastReported).toEqual({ [RULE]: 51 });
    // Reported once: the next turn, with nothing changed, says nothing.
    expect(turn(files).injection).toBeNull();
  });

  test("only the skills folder is generated, and an agent source is edited: the agent is reported", () => {
    const files = sources();
    turn(files);
    files[at(COMPILED_SKILL)] = { mtimeMs: 100 };
    files[at(SOURCE_AGENT)] = { mtimeMs: 31 };
    const second = turn(files);
    expect(second.injection).toContain(SOURCE_AGENT);
    expect(second.injection).not.toContain(SOURCE_SKILL);
    expect(second.injection).not.toContain(COMPILED_SKILL);
  });

  test("generated files cleaned away and a rule deleted in the same turn: the rule is reported", () => {
    const files = { ...sources(), ...compiled() };
    turn(files);
    for (const file of Object.keys(compiled())) delete files[file];
    delete files[at(RULE)];
    const second = turn(files);
    expect(second.injection).toContain(RULE);
    expect(second.injection).not.toContain(COMPILED_AGENT);
  });
});

describe("rebaseSwitchedFolders", () => {
  const from = (baseline: Record<string, number>, lastReported: Record<string, number> = {}) => ({
    baseline,
    lastReported,
  });

  test("a pair that moved from one folder to the other starts again; the rest is kept", () => {
    const stale = { ...SOURCES_SNAPSHOT, [RULE]: 40 };
    expect(rebaseSwitchedFolders(from(stale, { [SOURCE_SKILL]: 9 }), COMPILED_SNAPSHOT)).toEqual({
      baseline: { ...COMPILED_SNAPSHOT, [RULE]: 40 },
      lastReported: {},
    });
    expect(rebaseSwitchedFolders(from(COMPILED_SNAPSHOT), SOURCES_SNAPSHOT)?.baseline).toEqual(
      SOURCES_SNAPSHOT
    );
  });

  test("what was reported for a folder that did not switch stays reported", () => {
    const rebased = rebaseSwitchedFolders(
      from(SOURCES_SNAPSHOT, { [RULE]: 45 }),
      COMPILED_SNAPSHOT
    );
    expect(rebased?.lastReported).toEqual({ [RULE]: 45 });
  });

  test("null when no pair switched", () => {
    expect(rebaseSwitchedFolders(from(COMPILED_SNAPSHOT), COMPILED_SNAPSHOT)).toBeNull();
    expect(rebaseSwitchedFolders(from(SOURCES_SNAPSHOT), SOURCES_SNAPSHOT)).toBeNull();
    // The generated folder went away and there are no sources: the files are deleted.
    expect(rebaseSwitchedFolders(from(COMPILED_SNAPSHOT), { [RULE]: 50 })).toBeNull();
  });
});

describe("knowledge acquisition: a loaded skill's description", () => {
  const skill = (description: string): string =>
    `---\nname: alpha\ndescription: ${description}\n---\n# Alpha\n`;
  const FROM_SOURCE = "From the source.";
  const reads = (files: Record<string, string>): SkillFileReads => ({
    existsSync: (p) => p in files,
    readFileSync: (p) => {
      const text = files[p];
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      return text;
    },
  });

  test("the compiled file is there: read from it, as before", () => {
    const fs = reads({
      [at(COMPILED_SKILL)]: skill("From the compiled file."),
      [at(SOURCE_SKILL)]: skill(FROM_SOURCE),
    });
    expect(skillDescriptionAt(ROOT, "alpha", fs)).toEqual({
      description: "From the compiled file.",
      from: "compiled",
    });
  });

  test("no compiled file: read from the hand-written source", () => {
    const fs = reads({ [at(SOURCE_SKILL)]: skill(FROM_SOURCE) });
    expect(skillDescriptionAt(ROOT, "alpha", fs)).toEqual({
      description: FROM_SOURCE,
      from: "source",
    });
  });

  test("a compiled file written part-way gives no description: the source answers", () => {
    const fs = reads({
      [at(COMPILED_SKILL)]: "---\nname: alpha\n",
      [at(SOURCE_SKILL)]: skill(FROM_SOURCE),
    });
    expect(skillDescriptionAt(ROOT, "alpha", fs).from).toBe("source");
  });

  test("a skill written as skill.ts has no source to read: unknown, not an error", () => {
    const fs = reads({ [at(SOURCE_SKILL_TS)]: "export default {};" });
    expect(skillDescriptionAt(ROOT, "beta", fs)).toEqual({ description: "", from: "unknown" });
  });

  test("a file that cannot be read: unknown, and nothing is thrown", () => {
    const fs: SkillFileReads = {
      existsSync: () => true,
      readFileSync: () => {
        throw new Error("EACCES");
      },
    };
    expect(skillDescriptionAt(ROOT, "alpha", fs)).toEqual({ description: "", from: "unknown" });
  });
});

describe("knowledge acquisition: an unknown description is recorded, not dropped", () => {
  const describeSkill = (name: string) =>
    name === "alpha"
      ? { description: "Made-up widgets and gadgets.", from: "source" as const }
      : { description: "", from: "unknown" as const };
  const detection = {
    result: { loadedSkills: ["alpha", "beta"], researchTools: ["WebSearch"] },
    dedupeKey: "made-up-key",
    suppressionReasons: [],
  } as unknown as Parameters<typeof buildCalibrationRecord>[1];
  const input = { session_id: "made-up-session" } as Parameters<typeof buildCalibrationRecord>[0];

  test("the skills with no description are named beside the keyword map", () => {
    const skills = skillKeywordsFrom(["alpha", "beta"], describeSkill);
    expect(skills.unknownDescriptions).toEqual(["beta"]);
    // Every loaded skill still gets an entry: name tokens when there is no description.
    expect([...skills.keywords.keys()]).toEqual(["alpha", "beta"]);
    expect(skills.keywords.get("alpha")).toContain("widgets");
  });

  test("the calibration record carries them", () => {
    const record = buildCalibrationRecord(input, detection, ["beta"]);
    expect(record.unknownSkillDescriptions).toEqual(["beta"]);
  });

  test("every description read: the record has no such field", () => {
    expect("unknownSkillDescriptions" in buildCalibrationRecord(input, detection, [])).toBe(false);
    expect("unknownSkillDescriptions" in buildCalibrationRecord(input, detection)).toBe(false);
  });
});

describe("post-merge pull: the command to run this hook again", () => {
  const COPY = `${ROOT}/.claude/hooks/post-merge-pull.ts`;
  const AGAIN = `run this hook again: \`CLAUDE_PROJECT_DIR=${ROOT} ${COPY}\``;
  const COMPILE = "bun run src/cli.ts compile";

  test("the generated copy is there: the command it had", () => {
    expect(rerunInstruction(ROOT, () => true)).toBe(AGAIN);
  });

  test("no generated folder: the compile is named first, then the command", () => {
    const said = rerunInstruction(ROOT, () => false);
    expect(said).toContain(".claude/hooks first, which is missing or incomplete");
    expect(said).toContain("not there: post-merge-pull.ts, types.ts");
    expect(said).toContain(`run \`${COMPILE}\` in ${ROOT}`);
    expect(said.endsWith(`Then ${AGAIN}`)).toBe(true);
    expect(said.indexOf(COMPILE)).toBeLessThan(said.indexOf(AGAIN));
  });

  test("a folder that has the copy and lacks a file it imports is not read as complete", () => {
    const said = rerunInstruction(ROOT, (path) => path === COPY);
    expect(said).toContain("not there: types.ts)");
    expect(said).toContain(COMPILE);
  });
});
