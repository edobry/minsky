import { describe, expect, it } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the last block reads the real, committed .claude/settings.json: the hook's time limit there must cover the script's own limits, and only the real file shows that
import { readFileSync } from "fs";
import { join } from "path";
import {
  CHAT_START_COMPILE_LIMIT_MS,
  CHAT_START_HOOK_TIMEOUT_SECONDS,
  FOLLOW_LIMIT_MS,
  GENERATED_FILES,
  GENERATED_FOLDERS,
  compileAndCheck,
  skippedSources,
  cwdOfHookInput,
  describeReports,
  findCheckoutRoot,
  hookOutput,
  missingOutputs,
  repairAtChatStart,
  repairRoot,
  type ChatStartFiles,
  type CheckedCompile,
  type RepairDeps,
} from "./ensure-compiled";

const MAIN = "/made-up/main";
const WORKTREE = "/made-up/main/.claude/worktrees/quiet-fox";
const CODEX_LIST = ".codex/hooks.json";
const NOT_ACTIVE = "NOT active here";
const WAS_GENERATED = "Minsky generated the files";
const SKIPPED_RULE = "made-up-rule: Failed to parse markdown frontmatter";

/** A made-up disk: file paths with their text. A folder exists when a file is below it. */
class Disk implements ChatStartFiles {
  readonly texts = new Map<string, string>();

  exists = (path: string): boolean =>
    this.texts.has(path) || [...this.texts.keys()].some((file) => file.startsWith(`${path}/`));

  list = (path: string): string[] =>
    [...this.texts.keys()]
      .filter((file) => file.startsWith(`${path}/`))
      .map((file) => file.slice(path.length + 1).split("/")[0] ?? "");

  read = (path: string): string | null => this.texts.get(path) ?? null;

  /** Writes every generated output of a checkout, as a compile does. */
  writeOutputs(root: string): void {
    for (const file of GENERATED_FILES) this.texts.set(join(root, file), "generated");
    for (const folder of GENERATED_FOLDERS)
      this.texts.set(join(root, folder, "one.md"), "generated");
  }

  remove(prefix: string): void {
    for (const file of [...this.texts.keys()]) {
      if (file === prefix || file.startsWith(`${prefix}/`)) this.texts.delete(file);
    }
  }
}

interface Setup {
  disk: Disk;
  compiled: string[];
  deps: RepairDeps;
}

/** A disk with the two checkouts complete, and a compile that writes every output. */
function setup(compile?: (root: string, disk: Disk) => CheckedCompile): Setup {
  const disk = new Disk();
  disk.writeOutputs(MAIN);
  disk.writeOutputs(WORKTREE);
  const compiled: string[] = [];
  const deps: RepairDeps = {
    files: disk,
    isCheckout: (root) => root === MAIN || root === WORKTREE,
    compile: (root) => {
      compiled.push(root);
      if (compile) return compile(root, disk);
      disk.writeOutputs(root);
      return { ok: true, detail: "" };
    },
  };
  return { disk, compiled, deps };
}

describe("missingOutputs", () => {
  it("names nothing in a complete checkout", () => {
    const { disk } = setup();
    expect(missingOutputs(MAIN, disk)).toEqual([]);
  });

  it("names an absent file and an absent folder", () => {
    const { disk } = setup();
    disk.remove(join(MAIN, "CLAUDE.md"));
    disk.remove(join(MAIN, ".claude/rules"));
    expect(missingOutputs(MAIN, disk)).toEqual(["CLAUDE.md", ".claude/rules"]);
  });
});

describe("findCheckoutRoot", () => {
  const isCheckout = (root: string) => root === MAIN || root === WORKTREE;

  it("finds the checkout above a subfolder", () => {
    expect(findCheckoutRoot(join(MAIN, "src", "deep"), isCheckout)).toBe(MAIN);
  });

  it("finds a worktree before the checkout that contains it", () => {
    expect(findCheckoutRoot(join(WORKTREE, "src"), isCheckout)).toBe(WORKTREE);
  });

  it("finds nothing outside a checkout", () => {
    expect(findCheckoutRoot("/made-up/elsewhere/project", isCheckout)).toBeNull();
  });
});

describe("repairRoot", () => {
  it("does not compile a complete checkout", () => {
    const { compiled, deps } = setup();
    expect(repairRoot(MAIN, deps).status).toBe("present");
    expect(compiled).toEqual([]);
  });

  it("generates a missing rules folder once, and is silent the second time", () => {
    const { disk, compiled, deps } = setup();
    disk.remove(join(MAIN, ".claude/rules"));

    const first = repairAtChatStart({ hooksRoot: MAIN, cwd: MAIN }, deps);
    expect(first).toEqual([
      { root: MAIN, missing: [".claude/rules"], status: "generated", codexHookListChanged: false },
    ]);
    expect(describeReports(first)).toContain(WAS_GENERATED);
    expect(describeReports(first)).toContain("may not be loaded in this chat");

    const second = repairAtChatStart({ hooksRoot: MAIN, cwd: MAIN }, deps);
    expect(describeReports(second)).toBeNull();
    expect(compiled).toEqual([MAIN]);
  });

  it("reports a failed compile with its reason and the commands", () => {
    const { disk, deps } = setup(() => ({ ok: false, detail: "exit code 1\nbroken rule source" }));
    disk.remove(join(MAIN, ".claude/hooks"));

    const reports = repairAtChatStart({ hooksRoot: MAIN }, deps);
    const message = describeReports(reports) ?? "";
    expect(reports[0]?.status).toBe("failed");
    expect(message).toContain(NOT_ACTIVE);
    expect(message).toContain("broken rule source");
    expect(message).toContain("bun install");
    expect(message).toContain("bun run src/cli.ts compile");
    expect(message).not.toContain(WAS_GENERATED);
  });

  it("reports a compile that ended without an error and wrote nothing", () => {
    const { disk, deps } = setup(() => ({ ok: true, detail: "" }));
    disk.remove(join(MAIN, "CLAUDE.md"));

    const report = repairRoot(MAIN, deps);
    expect(report.status).toBe("failed");
    expect(report.reason).toContain("still missing: CLAUDE.md");
  });

  it("reports a compile that throws instead of throwing itself", () => {
    const { disk, deps } = setup(() => {
      throw new Error("could not start");
    });
    disk.remove(join(MAIN, "AGENTS.md"));
    expect(repairRoot(MAIN, deps)).toMatchObject({ status: "failed", reason: "could not start" });
  });
});

describe("repairAtChatStart with a second folder", () => {
  it("repairs the worktree the chat works in, not only the checkout the hooks come from", () => {
    const { disk, compiled, deps } = setup();
    disk.remove(join(WORKTREE, "CLAUDE.md"));
    disk.remove(join(WORKTREE, ".claude/rules"));

    const reports = repairAtChatStart({ hooksRoot: MAIN, cwd: join(WORKTREE, "src") }, deps);
    expect(compiled).toEqual([WORKTREE]);
    expect(reports.map((report) => [report.root, report.status])).toEqual([
      [MAIN, "present"],
      [WORKTREE, "generated"],
    ]);
    expect(describeReports(reports)).toContain(WORKTREE);
  });

  it("looks at one folder when the chat works in the hooks checkout", () => {
    const { deps } = setup();
    expect(repairAtChatStart({ hooksRoot: MAIN, cwd: join(MAIN, "docs") }, deps)).toHaveLength(1);
  });

  it("leaves a folder outside any checkout alone", () => {
    const { compiled, deps } = setup();
    const reports = repairAtChatStart({ hooksRoot: MAIN, cwd: "/made-up/other" }, deps);
    expect(reports).toHaveLength(1);
    expect(compiled).toEqual([]);
  });

  it("says both when one folder was generated and the other failed", () => {
    const { disk, deps } = setup((root, files) => {
      if (root === WORKTREE) return { ok: false, detail: "exit code 1" };
      files.writeOutputs(root);
      return { ok: true, detail: "" };
    });
    disk.remove(join(MAIN, ".claude/skills"));
    disk.remove(join(WORKTREE, "CLAUDE.md"));

    const message = describeReports(repairAtChatStart({ hooksRoot: MAIN, cwd: WORKTREE }, deps));
    expect(message).toContain(NOT_ACTIVE);
    expect(message).toContain(WAS_GENERATED);
  });
});

describe("the Codex hook list", () => {
  it("is reported when the compile changed it", () => {
    const { disk, deps } = setup((root, files) => {
      files.writeOutputs(root);
      files.texts.set(join(root, CODEX_LIST), '{"entries":2}');
      return { ok: true, detail: "" };
    });
    disk.texts.set(join(MAIN, CODEX_LIST), '{"entries":1}');
    disk.remove(join(MAIN, ".claude/agents"));

    const reports = repairAtChatStart({ hooksRoot: MAIN }, deps);
    expect(reports[0]?.codexHookListChanged).toBe(true);
    expect(describeReports(reports)).toContain("approved again");
  });

  it("is not reported when the compile left it as it was", () => {
    const { disk, deps } = setup();
    disk.texts.set(join(MAIN, CODEX_LIST), '{"entries":1}');
    disk.remove(join(MAIN, ".claude/agents"));

    const reports = repairAtChatStart({ hooksRoot: MAIN }, deps);
    expect(reports[0]?.codexHookListChanged).toBe(false);
    expect(describeReports(reports)).not.toContain("approved again");
  });
});

describe("a compile that leaves out a broken source", () => {
  const SKIP_LINES = [
    '[compile] [compile:cursor-rules-ts] skipping "made-up-rule": Failed to parse markdown frontmatter',
    '[compile] [compile:rule-loader] skipping "made-up-rule": Invalid rule markdown source',
    '[compile] [compile:claude-skills] skipping "made-up-skill": failed to import',
    '[compile] Target "claude-rules": 17 file(s) written',
  ].join("\n");
  const ended = (status: number, stdout: string) => () => ({
    status,
    signal: null,
    stdout,
    stderr: "",
  });

  it("names each skipped source once, with the first reason", () => {
    expect(skippedSources(SKIP_LINES)).toEqual([SKIPPED_RULE, "made-up-skill: failed to import"]);
    expect(skippedSources('[compile] Target "claude-rules": 18 file(s) written')).toEqual([]);
  });

  it("counts as failed although the compile exited 0", () => {
    const result = compileAndCheck(MAIN, 1000, ended(0, SKIP_LINES));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("left out 2 source(s)");
    expect(result.detail).toContain("made-up-rule");
  });

  it("is reported as generated but not complete, without the wording of a failed compile", () => {
    const skipped = [SKIPPED_RULE];
    const { disk, deps } = setup((root, files) => {
      files.writeOutputs(root);
      return { ok: false, detail: "left out", skipped };
    });
    disk.remove(join(MAIN, ".claude/rules"));

    const reports = repairAtChatStart({ hooksRoot: MAIN }, deps);
    const message = describeReports(reports) ?? "";
    expect(reports[0]).toMatchObject({ status: "incomplete", skipped });
    expect(message).toContain("NOT all of them");
    expect(message).toContain(SKIPPED_RULE);
    expect(message).toContain("the other rules and guards are in place");
    expect(message).not.toContain(NOT_ACTIVE);
  });

  it("is a failed compile when it also left a whole output missing", () => {
    const { disk, deps } = setup(() => ({ ok: false, detail: "left out", skipped: ["made-up"] }));
    disk.remove(join(MAIN, ".claude/rules"));
    expect(repairRoot(MAIN, deps).status).toBe("failed");
  });

  it("passes a compile that skipped nothing", () => {
    expect(compileAndCheck(MAIN, 1000, ended(0, "[compile] done"))).toEqual({
      ok: true,
      detail: "",
    });
  });

  it("keeps the compile call's own report of a failed compile", () => {
    const result = compileAndCheck(MAIN, 1000, ended(1, "Compile failed"));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("exit code 1");
    expect(result.detail).toContain("Compile failed");
  });

  it("runs the one compile command in the folder it was given", () => {
    const calls: string[] = [];
    compileAndCheck(MAIN, 1000, (command, args, options) => {
      calls.push(`${command} ${args.join(" ")} in ${options.cwd}`);
      return { status: 0, signal: null, stdout: "", stderr: "" };
    });
    expect(calls).toEqual([`bun run src/cli.ts compile in ${MAIN}`]);
  });
});

describe("the hook's input and output", () => {
  it("reads cwd from the hook input", () => {
    expect(cwdOfHookInput(JSON.stringify({ cwd: WORKTREE, source: "startup" }))).toBe(WORKTREE);
  });

  it("has no cwd for an input that is not JSON, or has none", () => {
    expect(cwdOfHookInput("")).toBeUndefined();
    expect(cwdOfHookInput("{}")).toBeUndefined();
    expect(cwdOfHookInput('{"cwd":7}')).toBeUndefined();
  });

  it("gives the message to the model and to the person", () => {
    expect(JSON.parse(hookOutput("text"))).toEqual({
      systemMessage: "text",
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "text" },
    });
  });
});

describe("the time limit in .claude/settings.json", () => {
  interface Handler {
    command?: string;
    timeout?: number;
  }
  const settings = JSON.parse(
    // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import: the real settings file is what is checked
    readFileSync(join(import.meta.dir, "..", ".claude", "settings.json"), "utf-8")
  ) as { hooks: { SessionStart: { hooks: Handler[] }[] } };
  const handlers = settings.hooks.SessionStart.flatMap((group) => group.hooks);
  const own = handlers.filter((handler) =>
    handler.command?.endsWith("/scripts/ensure-compiled.ts")
  );

  it("names this script once at chat start, outside the generated trees", () => {
    expect(own).toHaveLength(1);
    expect(own[0]?.command).toBe("$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts");
  });

  it("covers two compiles and the follow run", () => {
    const inner = (2 * CHAT_START_COMPILE_LIMIT_MS + FOLLOW_LIMIT_MS) / 1000;
    expect(own[0]?.timeout).toBe(CHAT_START_HOOK_TIMEOUT_SECONDS);
    expect(CHAT_START_HOOK_TIMEOUT_SECONDS).toBeGreaterThan(inner);
  });
});
