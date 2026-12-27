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
  cwdOfHookInput,
  describeReports,
  findCheckoutRoot,
  hookOutput,
  missingOutputs,
  repairAtChatStart,
  repairRoot,
  type ChatStartFiles,
  type RepairDeps,
} from "./ensure-compiled";
import type { CompileResult } from "../packages/domain/src/compile/run-checkout-compile";

const MAIN = "/made-up/main";
const WORKTREE = "/made-up/main/.claude/worktrees/quiet-fox";
const CODEX_LIST = ".codex/hooks.json";
const NOT_ACTIVE = "NOT active here";
const WAS_GENERATED = "Minsky generated the files";
// Was "made-up-rule: …": a line now says the kind of source too (a skill and a rule may share a name).
const SKIPPED_RULE = "rule made-up-rule: Failed to parse markdown frontmatter";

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
function setup(compile?: (root: string, disk: Disk) => CompileResult): Setup {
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
  // The list comes in the compile call's result (mt#6315). Before, the script read the compile's
  // printed output for `skipping "<name>":` lines and counted such a compile as failed.
  const SKIPPED = [
    { kind: "rule" as const, name: "made-up-rule", reason: "Failed to parse markdown frontmatter" },
  ];

  it("is reported as generated but not complete, without the wording of a failed compile", () => {
    const { disk, deps } = setup((root, files) => {
      files.writeOutputs(root);
      return { ok: true, detail: "", skipped: SKIPPED };
    });
    disk.remove(join(MAIN, ".claude/rules"));

    const reports = repairAtChatStart({ hooksRoot: MAIN }, deps);
    const message = describeReports(reports) ?? "";
    expect(reports[0]).toMatchObject({ status: "incomplete", skipped: [SKIPPED_RULE] });
    expect(message).toContain("NOT all of them");
    expect(message).toContain(SKIPPED_RULE);
    // Was "the other rules and guards are in place", after "Their outputs are missing here":
    // what happens to the generated files differs by kind and is now said per kind.
    // and since mt#6318 a rule that is left out stops every rule file, so "The rules and guards
    // from the other sources are in place" is no longer said for it.
    expect(message).not.toContain("The rules and guards from the other sources are in place");
    expect(message).toContain("No file generated from rules was updated");
    // Was "Chats do not get that rule until its source is repaired": since mt#6318 a rule
    // source that cannot be read keeps every rule file as it was, instead of removing the rule.
    expect(message).toContain("no file generated from rules is written or removed");
    expect(message).toContain("Chats get the earlier text until the source is repaired");
    expect(message).not.toContain(NOT_ACTIVE);
  });

  it("is a failed compile when it also left a whole output missing", () => {
    const { disk, deps } = setup(() => ({ ok: true, detail: "", skipped: SKIPPED }));
    disk.remove(join(MAIN, ".claude/rules"));

    const report = repairRoot(MAIN, deps);
    expect(report.status).toBe("failed");
    // The source that was left out is named in the reason, and so in the message.
    expect(report.reason).toContain(SKIPPED_RULE);
    expect(describeReports([report])).toContain(SKIPPED_RULE);
  });

  it("is a failed compile, with the call's own reason, when the compile itself failed", () => {
    const { disk, deps } = setup(() => ({ ok: false, detail: "exit code 1\nCompile failed" }));
    disk.remove(join(MAIN, ".claude/rules"));

    const report = repairRoot(MAIN, deps);
    expect(report).toMatchObject({ status: "failed", reason: "exit code 1\nCompile failed" });
    expect(report.skipped).toBeUndefined();
  });

  it("is reported as generated when the list is empty", () => {
    const { disk, deps } = setup();
    disk.remove(join(MAIN, ".claude/rules"));
    expect(repairRoot(MAIN, deps).status).toBe("generated");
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
