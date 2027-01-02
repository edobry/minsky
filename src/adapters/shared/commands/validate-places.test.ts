/**
 * Validation commands and the places that the whole machine shares.
 */
/* eslint-disable custom/no-real-fs-in-tests -- a place is a lock of the operating system on a real file. Each test has its own mkdtemp folder, so no fixed path is shared. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { CommandDefinition, CommandParameterMap } from "../command-registry";
import { POLL_MS, takeMachineSlot, type SlotClock } from "../../../utils/machine-slots";
import {
  registerValidateCommands,
  liveValidateCommandDeps,
  runChecksInPlaces,
  VALIDATE_PLACE_WAIT_MS,
  type TypecheckError,
} from "./validate";

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function onePlace(): { dir: string; defaultLimit: number } {
  const dir = mkdtempSync(join(tmpdir(), "validate-places-"));
  folders.push(dir);
  return { dir, defaultLimit: 1 };
}

/** A clock that only sleeping moves. */
function fakeClock(onSleep?: (now: number) => void): SlotClock {
  let at = 0;
  return {
    now: () => at,
    sleep: async (ms) => {
      at += ms;
      onSleep?.(at);
    },
  };
}

const error = (workspace: string): TypecheckError => ({
  workspace,
  file: "a.ts",
  line: 1,
  column: 1,
  code: "TS1",
  message: "no",
});

describe("runChecksInPlaces", () => {
  test("each check holds a place while it runs and gives it back", async () => {
    const places = onePlace();
    const heldDuring: boolean[] = [];
    const check = (label: string) => ({
      label,
      check: async () => {
        const second = await takeMachineSlot({ ...places, waitUntil: 0, clock: fakeClock() });
        heldDuring.push(second.held);
        second.release();
        return [error(label)];
      },
    });

    const result = await runChecksInPlaces([check("a"), check("b")], {
      places,
      clock: fakeClock(),
    });

    // Nobody else got the one place during a check, and the second check got it after the first.
    expect(heldDuring).toEqual([false, false]);
    expect(result).toEqual({
      errors: [error("a"), error("b")],
      waitedForPlaceMs: 0,
      ranWithoutPlace: [],
    });
    const after = await takeMachineSlot({ ...places, waitUntil: 0 });
    expect(after.held).toBe(true);
    after.release();
  });

  test("says how long the checks waited", async () => {
    const places = onePlace();
    const other = await takeMachineSlot({ ...places, waitUntil: 0 });
    const clock = fakeClock((now) => {
      if (now === 40_000) other.release();
    });

    const result = await runChecksInPlaces([{ label: "a", check: async () => [] }], {
      places,
      clock,
    });

    expect(result).toEqual({ errors: [], waitedForPlaceMs: 40_000, ranWithoutPlace: [] });
  });

  test("after the time limit for waiting every project left runs without a place, and is named", async () => {
    const places = onePlace();
    const other = await takeMachineSlot({ ...places, waitUntil: 0 });
    const ran: string[] = [];
    const check = (label: string) => ({
      label,
      check: async () => {
        ran.push(label);
        return [];
      },
    });

    try {
      const result = await runChecksInPlaces([check("a"), check("b")], {
        places,
        clock: fakeClock(),
      });

      expect(ran).toEqual(["a", "b"]);
      // One wait for the whole call: the second project does not wait again.
      expect(result).toEqual({
        errors: [],
        waitedForPlaceMs: VALIDATE_PLACE_WAIT_MS,
        ranWithoutPlace: ["a", "b"],
      });
    } finally {
      other.release();
    }
  });

  test("checks and reports projects when the machine folder is unavailable", async () => {
    const result = await runChecksInPlaces([{ label: "a", check: async () => [error("a")] }], {
      places: { dir: undefined, defaultLimit: 2 },
      clock: fakeClock(),
    });

    expect(result).toEqual({ errors: [error("a")], waitedForPlaceMs: 0, ranWithoutPlace: ["a"] });
  });

  test("without places nothing is limited, as on CI", async () => {
    const result = await runChecksInPlaces([{ label: "a", check: async () => [error("a")] }], {});

    expect(result).toEqual({ errors: [error("a")], waitedForPlaceMs: 0, ranWithoutPlace: [] });
  });
});

test("validate.lint waits for a place and returns the runner's findings with the wait", async () => {
  const places = onePlace();
  const first = await takeMachineSlot({ ...places, waitUntil: 0 });
  const calls: string[] = [];
  const registered = new Map<string, CommandDefinition<CommandParameterMap>>();
  registerValidateCommands(
    undefined,
    {
      ...liveValidateCommandDeps,
      cwd: () => places.dir,
      lintPlaces: () => places,
      lintClock: fakeClock(() => {
        expect(calls).toEqual([]);
        first.release();
      }),
      runEslint: async (cwd) => {
        calls.push(cwd);
        return {
          stdout: JSON.stringify([
            {
              filePath: "consumer.ts",
              errorCount: 1,
              warningCount: 0,
              messages: [{ ruleId: "no-alert", severity: 2, message: "unexpected alert" }],
            },
          ]),
          stderr: "",
          exitCode: 1,
        };
      },
    },
    {
      registerCommand(command) {
        registered.set(command.id, command as unknown as CommandDefinition<CommandParameterMap>);
      },
    }
  );
  try {
    const command = registered.get("validate.lint");
    if (!command) throw new Error("missing validate.lint");
    const result = await command.execute({}, { interface: "test" } as never);
    expect(calls).toEqual([places.dir]);
    expect(result).toMatchObject({
      waitedForPlaceMs: POLL_MS,
      status: "fail",
      errorCount: 1,
      ruleBreakdown: { "no-alert": 1 },
    });
  } finally {
    first.release();
  }
});
