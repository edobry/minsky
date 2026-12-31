/**
 * The command guards refuse through the app's terminal tool and through `Monitor` (mt#6357).
 *
 * Every command here is a string in a made-up hook call. None is run: a hook run gets canned
 * answers in place of every command it would start itself (`canned-commands-preload.ts`).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- a hook run as its own process needs a real scratch folder for its state
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- same scratch folder
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "./block-concurrent-bulk-mutation";
// A namespace import, so that a tree without `gitRunnerFor` fails one test and loads the rest.
import * as gitGh from "./block-git-gh-cli";
import { run as runSubstitution } from "./detect-cli-mcp-substitution";
import { resolveMergeGateTaskId } from "./merge-gate-task-resolution";
import { run as runSearchPath } from "./nonexistent-search-path-detector";
import { getGuardsForEvent, GUARD_REGISTRY, type DispatchContext } from "./registry";
import { answerOf, hooksFor, type MadeUpCall } from "./test-support/registered-hooks";
import type { ToolHookInput } from "./types";

const TERMINAL = "mcp__terminal__run_in_terminal";
const MONITOR = "Monitor";
const NEW_TOOLS = [TERMINAL, MONITOR] as const;

const DISPATCHER = "dispatch-pretooluse.ts";
const GIT_GH = "block-git-gh-cli.ts";
const SUBAGENT_BYPASS = "block-subagent-bypass-merge.ts";
const REQUIRED_CHECKS = "require-checks-on-bypass-merge.ts";
const OUT_OF_BAND = "block-out-of-band-merge.ts";
const GATE_WALK = "gate-walk-provenance.ts";
const SEPARATE_HOOKS = [GIT_GH, SUBAGENT_BYPASS, REQUIRED_CHECKS, OUT_OF_BAND, GATE_WALK];

const BYPASS_MERGE = "gh api -X PUT repos/example/made-up/pulls/4242/merge";
const REPO_ROOT = join(import.meta.dir, "..", "..");
const PROCESS_TIMEOUT_MS = 60_000;

let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "mt6357-"));
  // eslint-disable-next-line custom/no-real-fs-in-tests -- its state folder
  mkdirSync(join(scratch, "state"));
});

afterAll(() => {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the scratch folder
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const call = (
  toolName: string,
  input: Record<string, unknown>,
  extra: Partial<MadeUpCall> = {}
): MadeUpCall => ({ toolName, input, ...extra });

const hookInput = (toolName: string, input: Record<string, unknown>, cwd: string): ToolHookInput =>
  ({ session_id: "made-up", tool_name: toolName, tool_input: input, cwd }) as ToolHookInput;

const registryNames = (toolName: string): string[] =>
  getGuardsForEvent(GUARD_REGISTRY, "PreToolUse", toolName).map((guard) => guard.name);

describe("a Minsky server registered under another name", () => {
  test(
    "its session_exec is refused like the one named minsky",
    async () => {
      const command = "open -g codex://threads/made-up";
      const { refusal } = await answerOf(
        DISPATCHER,
        call("mcp__minsky_local__session_exec", { command }),
        scratch
      );

      expect(refusal).toContain("ChatGPT");
    },
    PROCESS_TIMEOUT_MS
  );
});

for (const tool of NEW_TOOLS) {
  describe(tool, () => {
    test("starts the dispatcher and the five separate hooks", () => {
      const started = hooksFor("PreToolUse", tool);

      expect(started).toEqual(expect.arrayContaining([DISPATCHER, ...SEPARATE_HOOKS]));
    });

    test.each([
      ["block-secret-file-read", "cat ~/.config/minsky/config.yaml"],
      ["block-bulk-process-kill", "kill 111 222 333"],
      ["block-live-cluster-deletion", "minikube delete --all"],
      ["block-codex-app-open", "open -g codex://threads/made-up"],
      ["check-guessed-session-path", "cd /nowhere/state/minsky/sessions/00000000-none && ls"],
    ])(
      "the dispatcher refuses what %s refuses",
      async (guard, command) => {
        const { refusal } = await answerOf(DISPATCHER, call(tool, { command }), scratch);
        const viaBash = await answerOf(DISPATCHER, call("Bash", { command }), scratch);

        expect(registryNames(tool)).toContain(guard);
        expect(viaBash.refusal).not.toBeNull();
        expect(refusal).not.toBeNull();
      },
      PROCESS_TIMEOUT_MS
    );

    // Its refusal depends on the process table, so the probe is given here.
    test("block-concurrent-bulk-mutation runs, and refuses a second copy", () => {
      const { invocation, running } = decide("bun scripts/made-up.ts --execute", () => [
        { pid: 1, elapsed: null, command: "bun scripts/made-up.ts --execute" },
      ]);

      expect(registryNames(tool)).toContain("block-concurrent-bulk-mutation");
      expect(invocation).not.toBeNull();
      expect(running).toHaveLength(1);
    });

    test.each([
      [GIT_GH, "git push origin main", {}],
      [SUBAGENT_BYPASS, BYPASS_MERGE, { agentId: "made-up-agent" }],
      [REQUIRED_CHECKS, BYPASS_MERGE, {}],
      [OUT_OF_BAND, BYPASS_MERGE, {}],
    ])(
      "%s refuses",
      async (hook, command, extra) => {
        const ask = (name: string) =>
          answerOf(hook, call(name, { command }, { cwd: REPO_ROOT, ...extra }), scratch);
        const { refusal } = await ask(tool);
        const viaBash = await ask("Bash");

        expect(hooksFor("PreToolUse", tool)).toContain(hook);
        expect(viaBash.refusal).not.toBeNull();
        expect(refusal).toBe(viaBash.refusal);
      },
      PROCESS_TIMEOUT_MS
    );

    test.each([
      ["no input", {}],
      ["a socket and no command", { ws: { url: "wss://example.invalid" } }],
    ])(
      "%s is refused by nothing, and no hook breaks",
      async (_name, input) => {
        for (const hook of [DISPATCHER, ...SEPARATE_HOOKS]) {
          const { refusal } = await answerOf(hook, call(tool, input), scratch);
          expect(refusal).toBeNull();
        }
      },
      PROCESS_TIMEOUT_MS
    );

    test(
      "a command that is not a text does not break the dispatcher",
      async () => {
        const { refusal } = await answerOf(DISPATCHER, call(tool, { command: 42 }), scratch);

        expect(refusal).toBeNull();
      },
      PROCESS_TIMEOUT_MS
    );

    test("cli-mcp-substitution reads its command", async () => {
      const outcome = await runSubstitution(
        hookInput(tool, { command: "minsky tasks get mt#1" }, REPO_ROOT),
        { transcriptLines: [] } as unknown as DispatchContext
      );

      expect(outcome).not.toBeNull();
    });
  });
}

describe("the harness's folder says nothing about a terminal or Monitor command", () => {
  /** A repository that Minsky does not manage, where the rule on `git commit` does not hold. */
  const otherRepository = (): string => {
    const other = join(scratch, "other");
    // eslint-disable-next-line custom/no-real-fs-in-tests -- a made-up repository for the hook to find
    mkdirSync(join(other, ".git"), { recursive: true });
    return other;
  };

  test(
    "standing in another repository excuses nothing",
    async () => {
      const other = otherRepository();
      const command = "git commit -m made-up";
      const ask = (tool: string, input: Record<string, unknown>) =>
        answerOf(GIT_GH, call(tool, input, { cwd: other }), scratch);

      expect((await ask("Bash", { command })).refusal).toBeNull();
      for (const tool of NEW_TOOLS) {
        expect((await ask(tool, { command })).refusal).not.toBeNull();
      }
      expect((await ask(TERMINAL, { command, cwd: other })).refusal).toBeNull();
    },
    PROCESS_TIMEOUT_MS
  );

  test(
    "a leading `cd` to an absolute path is read as through Bash",
    async () => {
      const other = otherRepository();
      const command = `cd ${other} && git commit -m made-up`;

      for (const tool of ["Bash", ...NEW_TOOLS]) {
        const { refusal } = await answerOf(GIT_GH, call(tool, { command }), scratch);
        expect(refusal).toBeNull();
      }
    },
    PROCESS_TIMEOUT_MS
  );

  test.each([
    ["after a `cd` to the file's folder", (folder: string) => `cd ${folder} && `],
    ["with no `cd`", () => ""],
  ])(
    "a pull request mutation read from a file is refused %s",
    async (_name, prefix) => {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- the guard reads the query file itself
      writeFileSync(join(scratch, "create-pr.graphql"), "mutation { createPullRequest }");
      const command = `${prefix(scratch)}gh api graphql -F query=@create-pr.graphql`;

      for (const tool of ["Bash", ...NEW_TOOLS]) {
        const { refusal } = await answerOf(GIT_GH, call(tool, { command }), scratch);
        expect(refusal).not.toBeNull();
      }
    },
    PROCESS_TIMEOUT_MS
  );

  test(
    "a conflict in the harness's repository does not permit `git add`",
    async () => {
      const conflicted = join(scratch, "conflicted");
      // eslint-disable-next-line custom/no-real-fs-in-tests -- a repository with a real conflict
      mkdirSync(join(conflicted, "state"), { recursive: true });
      const git = (...args: string[]) =>
        Bun.spawnSync(
          ["git", "-c", "user.name=made-up", "-c", "user.email=made@up.invalid", ...args],
          { cwd: conflicted }
        );
      const write = (text: string) => {
        // eslint-disable-next-line custom/no-real-fs-in-tests -- the two sides of the conflict
        writeFileSync(join(conflicted, "made-up.txt"), text);
        git("add", "made-up.txt");
        git("commit", "-m", text);
      };
      git("init", "-b", "main");
      write("base");
      git("checkout", "-b", "side");
      write("side");
      git("checkout", "main");
      write("main");
      git("merge", "side");

      const command = "git add made-up.txt";
      // The third argument is where the hook's process stands.
      const ask = (tool: string, input: Record<string, unknown>) =>
        answerOf(GIT_GH, call(tool, input, { cwd: conflicted }), conflicted);

      expect((await ask("Bash", { command })).refusal).toBeNull();
      for (const tool of NEW_TOOLS) {
        expect((await ask(tool, { command })).refusal).not.toBeNull();
      }
      expect((await ask(TERMINAL, { command, cwd: REPO_ROOT })).refusal).not.toBeNull();
    },
    PROCESS_TIMEOUT_MS
  );

  test("git is asked in the command's own folder, or not at all", () => {
    const ask = "git rev-parse --show-toplevel";

    expect(() => gitGh.gitRunnerFor(MONITOR, null)(ask)).toThrow("not known");
    expect(gitGh.gitRunnerFor(TERMINAL, REPO_ROOT)(ask).trim()).toBe(
      gitGh.gitRunnerFor("Bash", null)(ask).trim()
    );
  });

  test.each([
    "gh api -X PUT repos/{owner}/{repo}/pulls/4242/merge",
    "gh api -X PUT $BASE/pulls/4242/merge",
  ])(
    "a merge that names no repository is refused: %s",
    async (command) => {
      for (const tool of NEW_TOOLS) {
        for (const input of [{ command }, { command, cwd: REPO_ROOT }]) {
          const { refusal } = await answerOf(
            OUT_OF_BAND,
            call(tool, input, { cwd: REPO_ROOT }),
            scratch
          );
          expect(refusal).toContain("names no repository");
        }
      }
    },
    PROCESS_TIMEOUT_MS
  );

  test(
    "a command that only mentions the path is not taken for a merge",
    async () => {
      for (const tool of NEW_TOOLS) {
        const { refusal } = await answerOf(
          OUT_OF_BAND,
          call(tool, { command: "grep -r /pulls/4242/merge docs" }),
          scratch
        );
        expect(refusal).toBeNull();
      }
    },
    PROCESS_TIMEOUT_MS
  );

  test("the merge record takes no task from the harness's branch", () => {
    const branched = join(scratch, "branched");
    // eslint-disable-next-line custom/no-real-fs-in-tests -- a repository on a task branch
    mkdirSync(branched, { recursive: true });
    const git = (...args: string[]) =>
      Bun.spawnSync(
        ["git", "-c", "user.name=made-up", "-c", "user.email=made@up.invalid", ...args],
        { cwd: branched }
      );
    git("init", "-b", "task/mt-1");
    git("commit", "--allow-empty", "-m", "made-up");
    const taskFor = (tool: string) =>
      resolveMergeGateTaskId(hookInput(tool, { command: BYPASS_MERGE }, branched)).taskId;

    expect(taskFor("Bash")).toBe("mt#1");
    for (const tool of NEW_TOOLS) expect(taskFor(tool)).toBeNull();
  });

  test(
    "a key folder given as the terminal's cwd counts",
    async () => {
      const cwd = join(scratch, ".config", "minsky");
      const { refusal } = await answerOf(
        DISPATCHER,
        call(TERMINAL, { command: "cat config.yaml", cwd }),
        scratch
      );

      expect(refusal).not.toBeNull();
    },
    PROCESS_TIMEOUT_MS
  );

  test("a relative search path is judged only where the call says the folder", async () => {
    const search = async (tool: string, extra: Record<string, unknown> = {}) => {
      const outcome = await runSearchPath(
        hookInput(tool, { command: "grep -r made-up no/such/folder", ...extra }, REPO_ROOT),
        {} as DispatchContext
      );
      return (outcome?.calibration as { missingCount?: number } | undefined)?.missingCount;
    };

    expect(await search("Bash")).toBe(1);
    expect(await search(MONITOR)).toBe(0);
    expect(await search(TERMINAL)).toBe(0);
    expect(await search(TERMINAL, { cwd: REPO_ROOT })).toBe(1);
  });
});

// `gate-walk-provenance` refuses nothing, so a wrong name check there shows in no decision.
describe("the separate hooks", () => {
  test.each(SEPARATE_HOOKS)("%s names no command tool by itself", (hook) => {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- the check is about the text of the hook source
    const source = String(readFileSync(join(import.meta.dir, hook)));

    expect(source).not.toMatch(/[=!]== "(Bash|mcp__minsky__session_exec)"/);
  });
});
