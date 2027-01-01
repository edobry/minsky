/**
 * The two targets for Google's Antigravity, on an in-memory fs. The last group reads this
 * repository's own sources, because it asks whether they still fit.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the last group only reads this repository's real sources; an injected fs would check the mock. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hasGenerationBanner } from "../monolithic-ownership";
import { createMinskyCompileService } from "../compile-service";
import type { MinskyCompileFsDeps } from "../types";
import { MINSKY_OUTPUT_MARKS } from "../../init/minsky-output-marks";
import { ANTIGRAVITY_LEFT_OUT, antigravityChecks } from "./antigravity-hook-policy";
import {
  ANTIGRAVITY_CLAUDE_EVENTS,
  ANTIGRAVITY_HOOK_NAME,
  makeAntigravityHooksTarget,
} from "./antigravity-hooks";
import {
  ANTIGRAVITY_RULES_FILE_BYTES,
  ANTIGRAVITY_RULES_TOTAL_BYTES,
  makeAntigravityRulesTarget,
  splitForAntigravity,
} from "./antigravity-rules";
import { ANTIGRAVITY_OWN_CHECKS } from "./antigravity-own-checks";
import { claudeHookEntries, type ClaudeHooksBlock } from "./codex-hook-manifest";
import { CODEX_TURNED_ON } from "./codex-hook-policy";

const ROOT = "/workspace";
const REPO = join(import.meta.dir, "..", "..", "..", "..", "..");
const RULES = `${ROOT}/.agents/rules`;
const SHORT = `${ROOT}/.minsky/rules/always-loaded/short.md`;
const SETTINGS = ".claude/settings.json";
const STARTER = ".minsky/hooks/antigravity-hook.sh";
const HOOKS = "antigravity-hooks";
const HOOKS_JSON = `${ROOT}/.agents/hooks.json`;

const short = (base: string, own = "") =>
  [
    `<!-- BASE START -->\n${base}<!-- BASE END -->`,
    "<!-- CLAUDE START -->\nClaude only.\n<!-- CLAUDE END -->",
    "<!-- CODEX START -->\nCodex only.\n<!-- CODEX END -->\n",
    own,
  ].join("\n");
const section = (title: string, size: number) => `## ${title}\n${"x".repeat(size)}\n`;

function memoryFs(start: Record<string, string>) {
  const files = new Map(Object.entries(start));
  const modes = new Map<string, number>();
  const read = (path: string) => {
    const content = files.get(path);
    if (content === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return content;
  };
  const fs: MinskyCompileFsDeps = {
    readFile: async (path) => read(path),
    writeFile: async (path, data) => void files.set(path, data),
    mkdir: async () => undefined,
    async readdir(path) {
      const names = [...files.keys()]
        .filter((file) => file.startsWith(`${path}/`))
        .map((file) => file.slice(path.length + 1).split("/")[0] as string);
      if (names.length === 0) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return [...new Set(names)];
    },
    access: async (path) => void read(path),
    chmod: async (path, mode) => void modes.set(path, mode),
    unlink: async (path) => void files.delete(path),
  };
  return { fs, files, modes };
}

describe("the short text as rules files", () => {
  test("cuts only between sections and keeps every byte", () => {
    const text = `# Title\n\nIntro.\n\n${section("1", 15_000)}${section("2", 15_000)}`;
    const files = splitForAntigravity(text);
    expect(files).toHaveLength(2);
    const bodies = files.map((file) => file.replace(/^---\n[\s\S]*?\n---\n\n/, ""));
    expect(bodies.join("")).toBe(text);
    expect(bodies[1]?.startsWith("## 2\n")).toBe(true);
    for (const file of files) {
      expect(Buffer.byteLength(file)).toBeLessThan(ANTIGRAVITY_RULES_FILE_BYTES);
      expect(file).toContain("\ntrigger: always_on\n");
      expect(hasGenerationBanner(file)).toBe(true);
    }
  });

  test("counts bytes, not characters", () => {
    const text = `${section("1", 0)}${"é".repeat(11_000)}\n${section("2", 5_000)}`;
    expect(splitForAntigravity(text)).toHaveLength(2);
  });

  test("refuses a section larger than one file, and names it", () => {
    expect(() => splitForAntigravity(section("Too long", 24_000))).toThrow('"## Too long"');
  });

  test("refuses a text over the budget that AGENTS.md leaves", () => {
    const text = [1, 2, 3, 4].map((n) => section(String(n), 9_500)).join("");
    expect(() => splitForAntigravity(text)).toThrow(String(ANTIGRAVITY_RULES_TOTAL_BYTES));
  });

  test("writes the part for Antigravity after the common one", async () => {
    const own = "<!-- ANTIGRAVITY START -->\nAntigravity only.\n<!-- ANTIGRAVITY END -->\n";
    const { fs, files } = memoryFs({ [SHORT]: short("For all.\n", own) });
    await makeAntigravityRulesTarget().compile({}, ROOT, fs);
    expect(files.get(`${RULES}/minsky-1.md`)).toEndWith("\nFor all.\nAntigravity only.\n");
  });

  test("writes the common part only when there is no other", async () => {
    const { fs, files } = memoryFs({ [SHORT]: short("# Title\n\nFor all.\n") });
    const result = await makeAntigravityRulesTarget().compile({}, ROOT, fs);
    expect(result.filesWritten).toEqual([`${RULES}/minsky-1.md`]);
    expect(files.get(`${RULES}/minsky-1.md`)).toContain("For all.");
    expect(files.get(`${RULES}/minsky-1.md`)).not.toMatch(/Claude only|Codex only/);
  });

  test("removes its own file of an earlier, longer text and leaves a person's files", async () => {
    const { fs, files } = memoryFs({
      [SHORT]: short(`${section("1", 15_000)}${section("2", 15_000)}`),
    });
    const target = makeAntigravityRulesTarget();
    await target.compile({}, ROOT, fs);
    files.set(SHORT, short(section("1", 10)));
    files.set(`${RULES}/minsky-3.md`, "---\ntrigger: always_on\n---\nMine.\n");
    files.set(`${RULES}/house.md`, "Mine.\n");

    const expected = await target.listOutputFiles({}, ROOT, fs);
    expect(await target.listLeftoverFiles?.(expected, {}, ROOT, fs)).toEqual([
      `${RULES}/minsky-2.md`,
    ]);
    await target.compile({}, ROOT, fs);
    expect([...files.keys()].filter((path) => path.startsWith(RULES)).sort()).toEqual([
      `${RULES}/house.md`,
      `${RULES}/minsky-1.md`,
      `${RULES}/minsky-3.md`,
    ]);
  });
});

describe("the list of checks", () => {
  const entry = (event: string, script: string, claudeMatcher?: string, timeout?: number) => ({
    event,
    script,
    claudeMatcher,
    timeout,
  });
  const PRE = "PreToolUse";
  const claude = [
    entry(PRE, "a", "Bash", 90),
    entry(PRE, "a", "Monitor", 5),
    entry(PRE, "b", "Read", 10),
    entry("Stop", "c"),
    entry("Notification", "d"),
  ];
  const EVENTS = [PRE, "Stop"];
  const on = [
    { event: PRE, script: "a" },
    { event: "Stop", script: "c" },
  ];

  test("a script runs for all of its entries, with Claude's matchers and limits", () => {
    const { checks, undecided } = antigravityChecks(claude, EVENTS, { on, leftOut: [] });
    expect(checks).toEqual([
      { event: PRE, matcher: "Bash", script: "a", timeout: 90 },
      { event: PRE, matcher: "Monitor", script: "a", timeout: 5 },
      { event: "Stop", script: "c", timeout: 60 },
    ]);
    expect(undecided.map((item) => item.script)).toEqual(["b"]);
  });

  test("one entry of a script can be left out", () => {
    const leftOut = [{ event: PRE, script: "a", claudeMatcher: "Monitor", reason: "r" }];
    const { checks } = antigravityChecks(claude, EVENTS, { on, leftOut });
    expect(checks.map((item) => item.matcher)).toEqual(["Bash", undefined]);
  });

  test("refuses a choice for a script that is no longer in Claude's list", () => {
    const gone = { event: PRE, script: "gone" };
    expect(() => antigravityChecks(claude, EVENTS, { on: [gone], leftOut: [] })).toThrow("gone");
    const leftOut = [{ ...gone, reason: "r" }];
    expect(() => antigravityChecks(claude, EVENTS, { on, leftOut })).toThrow("gone");
  });
});

describe("the files Antigravity reads", () => {
  const repoFile = (path: string) => String(readFileSync(join(REPO, path)));
  const start = () =>
    memoryFs({
      [`${ROOT}/${SETTINGS}`]: repoFile(SETTINGS),
      [`${ROOT}/${STARTER}`]: repoFile(STARTER),
    });
  type Handler = { command: string; timeout: number };
  const CLAUDE_NAMES: Record<string, string> = { PreInvocation: "UserPromptSubmit" };

  test("each event starts the starter, whose alarm ends before Antigravity's limit", async () => {
    const { fs, files, modes } = start();
    await makeAntigravityHooksTarget().compile({}, ROOT, fs);
    const hook = JSON.parse(files.get(HOOKS_JSON) ?? "")[ANTIGRAVITY_HOOK_NAME];
    expect(Object.keys(hook)).toEqual([
      "SessionStart",
      "PreInvocation",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ]);
    const handlers: Record<string, Handler> = {
      SessionStart: hook.SessionStart[0],
      PreInvocation: hook.PreInvocation[0],
      PreToolUse: hook.PreToolUse[0].hooks[0],
      PostToolUse: hook.PostToolUse[0].hooks[0],
      Stop: hook.Stop[0],
    };
    const { checks } = JSON.parse(files.get(`${ROOT}/.agents/minsky-hooks.json`) ?? "");
    for (const [event, { command, timeout }] of Object.entries(handlers)) {
      const alarm = Number(/^sh \.\/minsky-hook\.sh (\w+) (\d+)$/.exec(command)?.[2]);
      const slowest = Math.max(
        ...checks
          .filter((c: { event: string }) => c.event === (CLAUDE_NAMES[event] ?? event))
          .map((c: { timeout: number }) => c.timeout)
      );
      expect(command).toContain(` ${event} `);
      expect(alarm).toBeGreaterThan(slowest);
      expect(timeout).toBeGreaterThan(alarm);
    }
    // The chat waits for this one before every model call.
    expect(handlers.PreInvocation?.timeout).toBeLessThan(10);
    expect(modes.get(`${ROOT}/.agents/minsky-hook.sh`)).toBe(0o755);
    expect(files.get(`${ROOT}/.agents/minsky-hook.sh`)).toStartWith("#!/bin/sh\n# Generated by");
  });

  test("a check finds them up to date, and out of date after the list has changed", async () => {
    const { fs, files } = start();
    const service = createMinskyCompileService();
    const options = { workspacePath: ROOT };
    await service.compile(HOOKS, options, fs);
    const check = () => service.compile(HOOKS, { ...options, check: true }, fs);
    expect((await check()).stale).toBe(false);
    files.set(`${ROOT}/${SETTINGS}`, repoFile(SETTINGS).replace('"timeout": 90', '"timeout": 91'));
    expect((await check()).stale).toBe(true);
  });

  test("a hooks.json of the person's own is left alone and named", async () => {
    const { fs, files } = start();
    const own = '{ "mine": { "Stop": [] } }\n';
    files.set(HOOKS_JSON, own);
    const result = await createMinskyCompileService().compile(HOOKS, { workspacePath: ROOT }, fs);
    expect(files.get(HOOKS_JSON)).toBe(own);
    expect(result.skippedForeignOutputs?.map((skip) => skip.path)).toEqual([HOOKS_JSON]);
  });

  test("asked to write there, it adds its hook and keeps the person's, also the next time", async () => {
    const { fs, files } = start();
    const mine = { Stop: [{ command: "./mine.sh" }] };
    files.set(HOOKS_JSON, JSON.stringify({ mine }));
    const service = createMinskyCompileService();
    const options = { workspacePath: ROOT };
    await service.compile(HOOKS, { ...options, overwrite: true }, fs);
    await service.compile(HOOKS, options, fs);
    const written = JSON.parse(files.get(HOOKS_JSON) ?? "");
    expect(Object.keys(written)).toEqual([ANTIGRAVITY_HOOK_NAME, "mine"]);
    expect(written.mine).toEqual(mine);
    expect((await service.compile(HOOKS, { ...options, check: true }, fs)).stale).toBe(false);

    // Such a file is the person's when it comes to what git ignores, also right after the compile.
    const isOurs = MINSKY_OUTPUT_MARKS[".agents/hooks.json"];
    expect(isOurs?.(files.get(HOOKS_JSON) ?? "")).toBe(false);
  });

  test("each file is known as Minsky's by its own mark, and a person's is not", async () => {
    const { fs, files } = start();
    files.set(SHORT, short("# Title\n"));
    await makeAntigravityHooksTarget().compile({}, ROOT, fs);
    await makeAntigravityRulesTarget().compile({}, ROOT, fs);
    for (const [place, name] of [
      [".agents/hooks.json", "hooks.json"],
      [".agents/minsky-hooks.json", "minsky-hooks.json"],
      [".agents/minsky-hook.sh", "minsky-hook.sh"],
      [".agents/rules/", "rules/minsky-1.md"],
    ] as const) {
      const isOurs = MINSKY_OUTPUT_MARKS[place];
      expect([name, isOurs?.(files.get(`${ROOT}/.agents/${name}`) ?? "")]).toEqual([name, true]);
      expect([name, isOurs?.('{ "mine": {} }')]).toEqual([name, false]);
    }
  });
});

describe("this repository", () => {
  const settings = JSON.parse(String(readFileSync(join(REPO, SETTINGS)))) as {
    hooks: ClaudeHooksBlock;
  };
  const claude = claudeHookEntries(settings.hooks);
  const { checks, undecided } = antigravityChecks(claude, ANTIGRAVITY_CLAUDE_EVENTS);

  test("its short text fits", async () => {
    const files = await makeAntigravityRulesTarget().compile({ dryRun: true }, REPO);
    expect(files.filesWritten.length).toBeGreaterThan(1);
  });

  // When this fails for a new entry: add the script to ANTIGRAVITY_ADDED if its work makes sense
  // with what Antigravity sends, or to ANTIGRAVITY_LEFT_OUT with the reason.
  test("every check before a call runs or is left out with a reason", () => {
    const open = undecided.filter((entry) => entry.event === "PreToolUse");
    expect(open.map((entry) => `${entry.script} on ${entry.claudeMatcher}`)).toEqual([]);
    expect(ANTIGRAVITY_LEFT_OUT.filter((choice) => choice.reason.length < 20)).toEqual([]);
  });

  test("every script turned on for Codex runs, unless it is left out", () => {
    const running = new Set(checks.map((check) => `${check.event} ${check.script}`));
    const leftOut = new Set(ANTIGRAVITY_LEFT_OUT.map((c) => `${c.event} ${c.script}`));
    const lost = CODEX_TURNED_ON.map((c) => `${c.event} ${c.script}`).filter(
      (name) => !running.has(name) && !leftOut.has(name)
    );
    expect(lost).toEqual([]);
  });

  test("Antigravity's own tools for files and helpers reach the checks that refuse", () => {
    const on = (tool: string) =>
      checks
        .filter((c) => c.event === "PreToolUse" && new RegExp(`^(?:${c.matcher})$`).test(tool))
        .map((check) => check.script);
    expect(on("Read")).toContain("dispatch-pretooluse");
    expect(on("Agent")).toContain("check-prompt-watermark");
    expect(on("mcp__minsky__session_commit")).toContain("dispatch-intent-write-gate");
  });

  test("Antigravity's own scripts are in the list, for the calls they are about", async () => {
    const { fs, files } = memoryFs({
      [`${ROOT}/${SETTINGS}`]: String(readFileSync(join(REPO, SETTINGS))),
      [`${ROOT}/${STARTER}`]: String(readFileSync(join(REPO, STARTER))),
    });
    await makeAntigravityHooksTarget().compile({}, ROOT, fs);
    const list = JSON.parse(files.get(`${ROOT}/.agents/minsky-hooks.json`) ?? "").checks;
    expect(list).toEqual([...checks, ...ANTIGRAVITY_OWN_CHECKS]);
  });

  // The rest of what Claude Code runs on a message is a separate decision.
  test("on a message only the memory lookup runs", () => {
    const names = (list: readonly { event: string; script: string }[]) =>
      list.filter((c) => c.event === "UserPromptSubmit").map((c) => c.script);
    expect(names(checks)).toEqual([]);
    expect(names(undecided)).toEqual([]);
    expect(names(ANTIGRAVITY_OWN_CHECKS)).toEqual(["antigravity-memory"]);
  });

  // Without the mark a check that reads the chat finds nothing and lets everything pass.
  test("every check that reads the chat is given it", () => {
    const doNotOpenIt = [
      "post-session-start", // tells a worker by the path, and here `agent_id` says it
      "session-start", // names the field and does not use it
    ];
    const names = (some: typeof checks) => [...new Set(some.map((c) => c.script))].sort();
    const readers = checks.filter(({ script }) => {
      const source = String(readFileSync(join(REPO, ".minsky/hooks", `${script}.ts`)));
      const code = source.replace(/^\s*(\/\/|\*).*$/gm, "");
      return /\btranscript_path\b|\brunDispatcher\(/.test(code) && !doNotOpenIt.includes(script);
    });
    expect(names(readers)).toEqual(names(checks.filter((check) => check.chat)));
    expect(names(readers)).toContain("check-task-spec-read");
  });

  test("each check has a script", () => {
    const missing = [...checks, ...ANTIGRAVITY_OWN_CHECKS].filter(
      (check) => !existsSync(join(REPO, ".minsky/hooks", `${check.script}.ts`))
    );
    expect(missing).toEqual([]);
  });
});
