import { describe, expect, test } from "bun:test";
import { join } from "path";
import {
  ANTIGRAVITY_PRIME_MAX_BYTES,
  CLAUDE_PRIME_MAX_CHARS,
  PRIME_CHECKPOINT_LOCK_FILE,
  PRIME_CHECKPOINT_STATE_FILE,
  buildPrimePayload,
  countCheckpoints,
  parsePartSpec,
  primeNeedsStdin,
  splitPrimeSections,
  type PrimeFsDeps,
} from "./prime";
import { SHORT_TEXT_SOURCE } from "./short-text";

const WORKSPACE = "/workspace";
const SCRATCH_ROOT = "/tmp/agy-artifact";
const TRANSCRIPT_PATH = "/tmp/agy-artifact/.system_generated/logs/transcript.jsonl";
const STATE_PATH = join(SCRATCH_ROOT, "scratch", PRIME_CHECKPOINT_STATE_FILE);
const LOCK_PATH = join(SCRATCH_ROOT, "scratch", PRIME_CHECKPOINT_LOCK_FILE);
const CLAUDE_HEADING = "## On Claude Code";
const CODEX_HEADING = "## On Codex";
const ANTIGRAVITY_HEADING = "## On Antigravity";
const CHECKPOINT_EVENT_1 = JSON.stringify({
  type: "CHECKPOINT",
  created_at: "2027-01-01T00:01:00Z",
});
const CHECKPOINT_EVENT_2 = JSON.stringify({
  type: "CHECKPOINT",
  created_at: "2027-01-01T00:05:00Z",
});

const SAMPLE_SHORT_MD = [
  "<!-- BASE START -->",
  "# How Minsky agents work",
  "",
  "Intro paragraph.",
  "",
  "## 1. First section",
  "",
  "- Rule one.",
  "",
  "## 2. Second section",
  "",
  "- Rule two.",
  "",
  "## 3. Third section",
  "",
  "- Rule three.",
  "<!-- BASE END -->",
  "",
  "<!-- CLAUDE START -->",
  CLAUDE_HEADING,
  "",
  "- Claude-specific rule.",
  "<!-- CLAUDE END -->",
  "",
  "<!-- CODEX START -->",
  CODEX_HEADING,
  "",
  "- Codex-specific rule.",
  "<!-- CODEX END -->",
  "",
  "<!-- ANTIGRAVITY START -->",
  ANTIGRAVITY_HEADING,
  "",
  "- Antigravity-specific rule.",
  "<!-- ANTIGRAVITY END -->",
  "",
].join("\n");

function enoent(path: string): NodeJS.ErrnoException {
  const err = new Error(
    `ENOENT: no such file or directory, open '${path}'`
  ) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

function eexist(path: string): NodeJS.ErrnoException {
  const err = new Error(`EEXIST: file already exists, open '${path}'`) as NodeJS.ErrnoException;
  err.code = "EEXIST";
  return err;
}

function createFakePrimeFs(
  initial: Record<string, string>,
  options?: {
    nowMs?: () => number;
    initialMtimes?: Record<string, number>;
    onReadFile?: (path: string) => Promise<void>;
  }
): {
  fsDeps: PrimeFsDeps;
  files: Map<string, string>;
  mtimes: Map<string, number>;
  renames: Array<{ from: string; to: string }>;
} {
  const nowMs = options?.nowMs ?? (() => 10_000);
  const files = new Map<string, string>(Object.entries(initial));
  const mtimes = new Map<string, number>();
  for (const key of files.keys()) {
    mtimes.set(key, options?.initialMtimes?.[key] ?? nowMs());
  }
  const renames: Array<{ from: string; to: string }> = [];
  const fsDeps: PrimeFsDeps = {
    async readFile(path: string): Promise<string> {
      await options?.onReadFile?.(path);
      const content = files.get(path);
      if (content === undefined) throw enoent(path);
      return content;
    },
    async writeFile(path: string, content: string): Promise<void> {
      files.set(path, content);
      mtimes.set(path, nowMs());
    },
    async writeFileExclusive(path: string, content: string): Promise<void> {
      if (files.has(path)) throw eexist(path);
      files.set(path, content);
      mtimes.set(path, nowMs());
    },
    async mkdir(): Promise<void> {
      return undefined;
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const content = files.get(oldPath);
      if (content === undefined) throw enoent(oldPath);
      const oldMtime = mtimes.get(oldPath) ?? nowMs();
      files.set(newPath, content);
      mtimes.set(newPath, oldMtime);
      files.delete(oldPath);
      mtimes.delete(oldPath);
      renames.push({ from: oldPath, to: newPath });
    },
    async statMtimeMs(path: string): Promise<number | null> {
      if (!files.has(path)) return null;
      return mtimes.get(path) ?? nowMs();
    },
    async unlink(path: string): Promise<void> {
      files.delete(path);
      mtimes.delete(path);
    },
  };
  return { fsDeps, files, mtimes, renames };
}

describe("primeNeedsStdin", () => {
  test("reads stdin only for codex and antigravity pre-invocation", () => {
    expect(primeNeedsStdin("codex")).toBe(true);
    expect(primeNeedsStdin("antigravity", "pre-invocation")).toBe(true);
    expect(primeNeedsStdin("claude")).toBe(false);
    expect(primeNeedsStdin("antigravity", "session-start")).toBe(false);
  });
});

describe("parsePartSpec", () => {
  test("parses valid k/n part specs", () => {
    expect(parsePartSpec("1/4")).toEqual({ part: 1, total: 4 });
    expect(parsePartSpec("4/4")).toEqual({ part: 4, total: 4 });
    expect(parsePartSpec("1/1")).toEqual({ part: 1, total: 1 });
  });

  test("rejects malformed or out-of-range part specs", () => {
    for (const bad of ["0/4", "5/4", "1/0", "-1/4", "1", "a/b", "1.5/4", "1/4/2", ""]) {
      expect(() => parsePartSpec(bad)).toThrow();
    }
  });
});

describe("splitPrimeSections", () => {
  test("packs sections on ## boundaries strictly within maxChars with Part headers", () => {
    const text = [
      "# Title\n\nIntro.\n\n",
      `## 1. Alpha\n\n${"a".repeat(300)}\n\n`,
      `## 2. Beta\n\n${"b".repeat(300)}\n\n`,
      `## 3. Gamma\n\n${"c".repeat(300)}\n`,
    ].join("");

    const parts = splitPrimeSections(text, 450);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    for (const [i, part] of parts.entries()) {
      expect(part.length).toBeLessThanOrEqual(450);
      expect(part).toContain(`Part ${i + 1}/${parts.length}`);
    }
    const joined = parts.join("\n");
    expect(joined).toContain("## 1. Alpha");
    expect(joined).toContain("## 2. Beta");
    expect(joined).toContain("## 3. Gamma");
  });

  test("throws fail-closed when a single section exceeds maxChars", () => {
    const oversized = `# Title\n\n## 1. Huge\n\n${"x".repeat(500)}\n`;
    expect(() => splitPrimeSections(oversized, 200)).toThrow(/exceeds/i);
  });

  test("throws on non-positive maxChars", () => {
    expect(() => splitPrimeSections("# Title\n", 0)).toThrow();
    expect(() => splitPrimeSections("# Title\n", -10)).toThrow();
  });
});

describe("countCheckpoints", () => {
  test("returns zero when transcript has no CHECKPOINT lines", () => {
    const content = [
      JSON.stringify({ type: "USER_INPUT", created_at: "2027-01-01T00:00:00Z" }),
      "not-valid-json",
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2027-01-01T00:00:05Z" }),
    ].join("\n");
    expect(countCheckpoints(content)).toEqual({ count: 0, lastTimestamp: null });
  });

  test("counts CHECKPOINT lines and records the latest timestamp", () => {
    const content = [
      CHECKPOINT_EVENT_1,
      JSON.stringify({ type: "USER_INPUT", created_at: "2027-01-01T00:02:00Z" }),
      JSON.stringify({ type: "CHECKPOINT", timestamp: "2027-01-01T00:03:00Z" }),
    ].join("\n");
    expect(countCheckpoints(content)).toEqual({
      count: 2,
      lastTimestamp: "2027-01-01T00:03:00Z",
    });
  });
});

describe("buildPrimePayload", () => {
  test("claude: emits SessionStart hookSpecificOutput when within maxChars and for --part chunks", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });

    const full = await buildPrimePayload({
      harness: "claude",
      workspacePath: WORKSPACE,
      fsDeps,
    });
    expect(full.format).toBe("json");
    const parsed = JSON.parse(full.output) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toContain(CLAUDE_HEADING);
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain(CODEX_HEADING);
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain(ANTIGRAVITY_HEADING);

    const part1 = await buildPrimePayload({
      harness: "claude",
      workspacePath: WORKSPACE,
      part: "1/1",
      maxChars: CLAUDE_PRIME_MAX_CHARS,
      fsDeps,
    });
    const parsedPart = JSON.parse(part1.output) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(parsedPart.hookSpecificOutput.additionalContext.length).toBeLessThanOrEqual(
      CLAUDE_PRIME_MAX_CHARS
    );
    expect(parsedPart.hookSpecificOutput.additionalContext).toContain("Part 1/1");
  });

  test("claude: fails closed without --part in JSON mode when exceeding maxChars, but allows --format text", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });

    await expect(
      buildPrimePayload({
        harness: "claude",
        workspacePath: WORKSPACE,
        maxChars: 200,
        fsDeps,
      })
    ).rejects.toThrow(/--part 1\/\d+ through \d+\/\d+/);

    const textRes = await buildPrimePayload({
      harness: "claude",
      workspacePath: WORKSPACE,
      maxChars: 200,
      format: "text",
      fsDeps,
    });
    expect(textRes.output).toContain(CLAUDE_HEADING);
  });

  test("claude: rejects part total mismatch", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });

    await expect(
      buildPrimePayload({
        harness: "claude",
        workspacePath: WORKSPACE,
        part: "1/4",
        maxChars: CLAUDE_PRIME_MAX_CHARS,
        fsDeps,
      })
    ).rejects.toThrow(/part count mismatch|1 part/i);
  });

  test("codex: emits hookSpecificOutput on startup and {} no-op on source=resume", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });

    const resume = await buildPrimePayload({
      harness: "codex",
      workspacePath: WORKSPACE,
      stdinInput: { source: "resume" },
      fsDeps,
    });
    expect(resume.output).toBe("{}");

    const startup = await buildPrimePayload({
      harness: "codex",
      workspacePath: WORKSPACE,
      stdinInput: { source: "startup" },
      fsDeps,
    });
    const parsed = JSON.parse(startup.output) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toContain(CODEX_HEADING);
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain(CLAUDE_HEADING);
  });

  test("antigravity session-start: emits injectSteps.systemMessage and fails closed over 48,000 bytes", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });

    const res = await buildPrimePayload({
      harness: "antigravity",
      event: "session-start",
      workspacePath: WORKSPACE,
      fsDeps,
    });
    const parsed = JSON.parse(res.output) as { injectSteps: Array<{ systemMessage: string }> };
    expect(parsed.injectSteps).toHaveLength(1);
    const firstMsg = parsed.injectSteps[0]?.systemMessage ?? "";
    expect(firstMsg).toContain(ANTIGRAVITY_HEADING);
    expect(firstMsg).not.toContain(CODEX_HEADING);

    const hugeShort = SAMPLE_SHORT_MD.replace(
      "- Rule one.",
      `- ${"z".repeat(ANTIGRAVITY_PRIME_MAX_BYTES + 100)}`
    );
    const { fsDeps: hugeFs } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: hugeShort,
    });
    await expect(
      buildPrimePayload({
        harness: "antigravity",
        event: "session-start",
        workspacePath: WORKSPACE,
        fsDeps: hugeFs,
      })
    ).rejects.toThrow(/48,?000|bytes/i);
  });

  test("antigravity pre-invocation: gates on invocationNum===0 and re-injects once per new CHECKPOINT", async () => {
    const checkpoint1 = `${CHECKPOINT_EVENT_1}\n`;
    const checkpoint2 = `${checkpoint1}${CHECKPOINT_EVENT_2}\n`;
    const { fsDeps, files, renames } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
      [TRANSCRIPT_PATH]: `${JSON.stringify({ type: "USER_INPUT" })}\n`,
    });

    const nonZero = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 1,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
    });
    expect(nonZero.output).toBe("{}");

    const zeroCp = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
    });
    expect(zeroCp.output).toBe("{}");

    files.set(TRANSCRIPT_PATH, checkpoint1);
    const firstCompact = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
    });
    const parsed1 = JSON.parse(firstCompact.output) as {
      injectSteps: Array<{ systemMessage: string }>;
    };
    expect(parsed1.injectSteps[0]?.systemMessage).toContain(ANTIGRAVITY_HEADING);
    expect(renames.some((r) => r.to === STATE_PATH)).toBe(true);
    expect(files.has(LOCK_PATH)).toBe(false);
    const state1 = files.get(STATE_PATH) ?? "";
    expect(JSON.parse(state1)).toEqual({
      count: 1,
      lastTimestamp: "2027-01-01T00:01:00Z",
    });

    const sameCompact = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
    });
    expect(sameCompact.output).toBe("{}");

    files.set(TRANSCRIPT_PATH, checkpoint2);
    const secondCompact = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
    });
    const parsed2 = JSON.parse(secondCompact.output) as {
      injectSteps: Array<{ systemMessage: string }>;
    };
    expect(parsed2.injectSteps).toHaveLength(1);
    const state2 = files.get(STATE_PATH) ?? "";
    expect(JSON.parse(state2)).toEqual({
      count: 2,
      lastTimestamp: "2027-01-01T00:05:00Z",
    });
  });

  test("antigravity pre-invocation: serializes concurrent calls on the same scratch dir to emit once", async () => {
    const checkpoint1 = `${CHECKPOINT_EVENT_1}\n`;
    const yieldTick = (): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    const { fsDeps, files } = createFakePrimeFs(
      {
        [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
        [TRANSCRIPT_PATH]: checkpoint1,
      },
      {
        async onReadFile(path) {
          if (path === STATE_PATH) {
            await yieldTick();
          }
        },
      }
    );

    const callOptions = {
      harness: "antigravity" as const,
      event: "pre-invocation" as const,
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps,
      sleep: yieldTick,
    };

    const [first, second] = await Promise.all([
      buildPrimePayload(callOptions),
      buildPrimePayload(callOptions),
    ]);

    const emittedCount = [first, second].filter((r) => r.emitted).length;
    const noOpCount = [first, second].filter((r) => !r.emitted && r.output === "{}").length;
    expect(emittedCount).toBe(1);
    expect(noOpCount).toBe(1);
    expect(files.has(LOCK_PATH)).toBe(false);
    expect(JSON.parse(files.get(STATE_PATH) ?? "")).toEqual({
      count: 1,
      lastTimestamp: "2027-01-01T00:01:00Z",
    });
  });

  test("antigravity pre-invocation: recovers a stale lock and times out on an active lock", async () => {
    const checkpoint1 = `${CHECKPOINT_EVENT_1}\n`;
    let clock = 50_000;
    const instantSleep = async (): Promise<void> => undefined;

    const staleFixture = createFakePrimeFs(
      {
        [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
        [TRANSCRIPT_PATH]: checkpoint1,
        [LOCK_PATH]: "crashed-owner",
      },
      {
        nowMs: () => clock,
        initialMtimes: { [LOCK_PATH]: clock - 5_000 },
      }
    );
    const recovered = await buildPrimePayload({
      harness: "antigravity",
      event: "pre-invocation",
      workspacePath: WORKSPACE,
      stdinInput: {
        invocationNum: 0,
        transcriptPath: TRANSCRIPT_PATH,
        artifactDirectoryPath: SCRATCH_ROOT,
      },
      fsDeps: staleFixture.fsDeps,
      nowMs: () => clock,
      sleep: instantSleep,
    });
    expect(recovered.emitted).toBe(true);
    expect(staleFixture.files.has(LOCK_PATH)).toBe(false);

    const activeFixture = createFakePrimeFs(
      {
        [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
        [TRANSCRIPT_PATH]: checkpoint1,
        [LOCK_PATH]: "live-owner",
      },
      {
        nowMs: () => clock,
        initialMtimes: { [LOCK_PATH]: clock },
      }
    );
    await expect(
      buildPrimePayload({
        harness: "antigravity",
        event: "pre-invocation",
        workspacePath: WORKSPACE,
        stdinInput: {
          invocationNum: 0,
          transcriptPath: TRANSCRIPT_PATH,
          artifactDirectoryPath: SCRATCH_ROOT,
        },
        fsDeps: activeFixture.fsDeps,
        nowMs: () => clock,
        sleep: instantSleep,
      })
    ).rejects.toThrow(/Timed out waiting for Antigravity prime checkpoint lock/);
    expect(activeFixture.files.get(LOCK_PATH)).toBe("live-owner");
    clock += 1;
  });

  test("antigravity pre-invocation: fails closed on non-ENOENT transcript read errors", async () => {
    const { fsDeps } = createFakePrimeFs({
      [join(WORKSPACE, SHORT_TEXT_SOURCE)]: SAMPLE_SHORT_MD,
    });
    const failingFs: PrimeFsDeps = {
      ...fsDeps,
      async readFile(path: string, encoding: "utf-8"): Promise<string> {
        if (path === TRANSCRIPT_PATH) {
          const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        return fsDeps.readFile(path, encoding);
      },
    };
    await expect(
      buildPrimePayload({
        harness: "antigravity",
        event: "pre-invocation",
        workspacePath: WORKSPACE,
        stdinInput: {
          invocationNum: 0,
          transcriptPath: TRANSCRIPT_PATH,
          artifactDirectoryPath: SCRATCH_ROOT,
        },
        fsDeps: failingFs,
      })
    ).rejects.toThrow(/EACCES/);
  });
});
