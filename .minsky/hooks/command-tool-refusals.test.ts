/**
 * The command guards refuse through the app's terminal tool and through `Monitor` (mt#6357).
 *
 * Every command here is a string in a made-up hook call. None is run: a hook run gets canned
 * answers in place of every command it would start itself (`canned-commands-preload.ts`).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- a hook run as its own process needs a real scratch folder for its state
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- same scratch folder
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "./block-concurrent-bulk-mutation";
import { run as runSubstitution } from "./detect-cli-mcp-substitution";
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

for (const tool of NEW_TOOLS) {
  describe(tool, () => {
    test("starts the dispatcher and the five separate hooks", () => {
      const started = hooksFor("PreToolUse", tool);

      expect(started).toEqual(expect.arrayContaining([DISPATCHER, ...SEPARATE_HOOKS]));
    });

    test.each([
      ["block-secret-file-read", "cat ~/.config/minsky/config.yaml"],
      ["block-bulk-process-kill", "kill 111 222 333"],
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

describe("the directory a command starts in", () => {
  test(
    "a terminal tab of unknown place is not excused by where the harness stands",
    async () => {
      // A repository that Minsky does not manage, where the rule on `git commit` does not hold.
      const other = join(scratch, "other");
      // eslint-disable-next-line custom/no-real-fs-in-tests -- a made-up repository for the hook to find
      mkdirSync(join(other, ".git"), { recursive: true });
      const command = "git commit -m made-up";
      const ask = (tool: string, input: Record<string, unknown>) =>
        answerOf(GIT_GH, call(tool, input, { cwd: other }), scratch);
      const monitor = await ask(MONITOR, { command });
      const reused = await ask(TERMINAL, { command });
      const opened = await ask(TERMINAL, { command, cwd: other });

      expect(monitor.refusal).toBeNull();
      expect(reused.refusal).not.toBeNull();
      expect(opened.refusal).toBeNull();
    },
    PROCESS_TIMEOUT_MS
  );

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

  test("a relative search path is judged for Monitor and not for an unknown terminal tab", async () => {
    const search = async (tool: string) => {
      const outcome = await runSearchPath(
        hookInput(tool, { command: "grep -r made-up no/such/folder" }, REPO_ROOT),
        {} as DispatchContext
      );
      return (outcome?.calibration as { missingCount?: number } | undefined)?.missingCount;
    };

    expect(await search(MONITOR)).toBe(1);
    expect(await search(TERMINAL)).toBe(0);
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
