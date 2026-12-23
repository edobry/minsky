/* eslint-disable custom/no-real-fs-in-tests -- the last tests are about the two local files
   themselves: that they are read without being created or changed. They live in a temporary
   folder. All other tests inject what was read. */
/**
 * Tests for the `capacity.wait` shared command. The clock, the sleep, the exit code and what the
 * two files hold are injected; levels and times are made up.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTool } from "@minsky/shared/tool-effect";
import { WAIT_LOOK_MS, type WaitLook } from "@minsky/domain/capacity/capacity-wait";
import { NOTICE_OUTBOX_FILE_NAME, openNoticeOutbox } from "@minsky/domain/capacity/notice-outbox";
import type { PlanNotice } from "@minsky/domain/capacity/plan-notices";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_WAIT_COMMAND_ID,
  readWaitFiles,
  registerCapacityWaitCommand,
} from "./capacity-wait";

const START = Date.parse("2026-12-22T20:55:00-05:00");
const RENEWAL = Date.parse("2026-12-29T02:00:00-05:00");
const MINUTE = 60_000;
const FULL = { at: START - 6 * MINUTE, renewsAt: RENEWAL, shared: 99.6, fable: 16 };
const BACK = "Claude capacity is back at 9:00 PM.";

type Files = Pick<WaitLook, "outbox" | "ticks">;
interface Ended {
  readonly kind: string;
  readonly end?: string;
  readonly exitCode?: number;
  readonly message: string;
}

/** A wait whose clock moves only when it sleeps, over files that `filesAt` makes up. */
function setup(filesAt: (now: number, look: number) => Files) {
  let now = START;
  let looks = 0;
  const exits: number[] = [];
  const dirs: string[] = [];
  const registry = createSharedCommandRegistry();
  registerCapacityWaitCommand(registry, () => ({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    look: (dir) => {
      dirs.push(dir);
      return filesAt(now, looks++);
    },
    exit: (code) => exits.push(code),
  }));
  const command = registry.getCommand(CAPACITY_WAIT_COMMAND_ID);
  if (command === undefined) throw new Error("capacity.wait not registered");
  const run = async (params: Record<string, unknown> = {}, caller = "cli") =>
    (await command.execute(params, { interface: caller })) as Ended;
  return { command, run, exits, dirs, looks: () => looks, waited: () => now - START };
}

const files = (over: { notices?: { kind: string; text: string; triggeredAt: number }[] } = {}) => ({
  outbox: { levels: FULL, notices: over.notices ?? [] },
  ticks: { last: 1, claude: ["accepted" as const] },
});

describe("capacity.wait", () => {
  test("is a reading observability command that needs no setup", () => {
    const { command } = setup(() => files());
    expect(command.category).toBe(CommandCategory.OBSERVABILITY);
    expect(command.requiresSetup).toBe(false);
    expect(classifyTool(CAPACITY_WAIT_COMMAND_ID)).toBe("reads");
  });

  test("ends at the look after the notice was filed, with exit code 0 and the text", async () => {
    const filed = START + 3 * MINUTE;
    const wait = setup((now) =>
      files(
        now >= filed ? { notices: [{ kind: "capacity-back", text: BACK, triggeredAt: filed }] } : {}
      )
    );
    const ended = await wait.run();
    expect(ended).toMatchObject({ kind: "ended", end: "capacity-back", exitCode: 0 });
    expect(ended.message.split("\n")).toEqual([
      "capacity-back",
      BACK,
      "Next: ask capacity recommend before you start work. " +
        "Each waiting chat is woken by its own command; tell nobody.",
    ]);
    expect(wait.exits).toEqual([0]);
    expect(wait.waited()).toBe(3 * MINUTE);
    expect(wait.looks()).toBe((3 * MINUTE) / WAIT_LOOK_MS + 1);
  });

  test("ends at once, without sleeping, when there is room", async () => {
    const wait = setup(() => ({
      ...files(),
      outbox: { levels: { ...FULL, shared: 30, fable: 20 }, notices: [] },
    }));
    expect(await wait.run()).toMatchObject({ end: "not-short", exitCode: 0 });
    expect(wait.waited()).toBe(0);
  });

  test.each([
    [
      "readings-stopped",
      3,
      () => ({ ...files(), ticks: { last: 1, claude: Array(180).fill("stale") } }),
    ],
    ["jobs-not-running", 4, () => ({ outbox: "missing" as const, ticks: null })],
  ] as const)("%s ends with exit code %i and never says back", async (end, code, filesAt) => {
    const wait = setup(filesAt);
    const ended = await wait.run();
    expect(ended).toMatchObject({ end, exitCode: code });
    expect(ended.message).toContain("Capacity is unknown, not back.");
    expect(wait.exits).toEqual([code]);
  });

  test("--max-minutes ends a wait that sees nothing with exit code 5", async () => {
    let tick = 0;
    const wait = setup((_now, look) => ({
      ...files(),
      ticks: { last: look % 3 === 0 ? ++tick : tick, claude: ["accepted"] },
    }));
    expect(await wait.run({ maxMinutes: 30 })).toMatchObject({ end: "time-over", exitCode: 5 });
    expect(wait.waited()).toBe(45 * MINUTE);
  });

  test("reads the folder it is given, and the Conductor state folder otherwise", async () => {
    const wait = setup(() => ({ outbox: "missing", ticks: null }));
    await wait.run({ stateDir: "/copies" });
    await wait.run();
    expect(wait.dirs[0]).toBe("/copies");
    expect(wait.dirs[1]).toEndWith(join(".local", "state", "minsky", "conductor"));
  });

  test("refuses over MCP without a single look: a tool call would hold the turn", async () => {
    const wait = setup(() => files());
    for (const caller of ["mcp", "http", ""]) {
      const refused = await wait.run({}, caller);
      expect(refused).toMatchObject({ kind: "refused", reason: "command-line-only" });
      expect(refused.message).toContain("with Bash and run_in_background: true");
    }
    expect(wait.looks()).toBe(0);
    expect(wait.exits).toEqual([]);
  });
});

describe("the two local files", () => {
  const notice = (key: string, triggeredAt: number): PlanNotice => ({
    key,
    kind: "capacity-back",
    text: BACK,
    ring: false,
    triggeredAt,
    covers: null,
    trueUntil: RENEWAL,
  });

  async function folder() {
    const dir = mkdtempSync(join(tmpdir(), "capacity-wait-"));
    const outbox = await openNoticeOutbox(dir);
    outbox.noteLevels(FULL);
    const ticks = new Database(join(dir, "sampler-health.sqlite"));
    ticks.run("CREATE TABLE ticks (at_ms INTEGER NOT NULL, claude TEXT NOT NULL)");
    const tick = (at: number, claude: string) =>
      ticks.run("INSERT INTO ticks (at_ms, claude) VALUES (?, ?)", [at, claude]);
    tick(START, "accepted");
    const close = () => {
      outbox.close();
      ticks.close(false);
      rmSync(dir, { recursive: true, force: true });
    };
    return { dir, outbox, tick, close };
  }

  test("14 waits over the same files all end on one added row, and change nothing", async () => {
    const state = await folder();
    try {
      const names = readdirSync(state.dir).sort();
      const modified = () => names.map((name) => statSync(join(state.dir, name)).mtimeMs);
      // Reading alone leaves both files as they were.
      const untouched = modified();
      expect(readWaitFiles(state.dir)).toEqual({
        outbox: { levels: FULL, notices: [] },
        ticks: { last: 1, claude: ["accepted"] },
      });
      expect(modified()).toEqual(untouched);

      // One counter for all 14: the notices check files the event once, while they sleep.
      const FILE_AFTER_SLEEPS = 3 * 14;
      let sleeps = 0;
      let filedAtLook: number | null = null;
      const looksOf: number[] = Array(14).fill(0);
      const endedAtLook: number[] = [];
      const waits = looksOf.map((_, chat) => {
        let now = START;
        const registry = createSharedCommandRegistry();
        registerCapacityWaitCommand(registry, () => ({
          now: () => now,
          sleep: async (ms) => {
            now += ms;
            if (++sleeps === FILE_AFTER_SLEEPS) {
              state.tick(START + MINUTE, "accepted");
              state.outbox.record(
                {
                  notices: [notice("back/a", START + MINUTE)],
                  judged: ["capacity-back"],
                  incomplete: false,
                },
                START + MINUTE
              );
              filedAtLook = Math.max(...looksOf);
            }
            // Lets the other waits take their turn, as separate processes would.
            await Promise.resolve();
          },
          look: (dir) => {
            looksOf[chat] = (looksOf[chat] ?? 0) + 1;
            return readWaitFiles(dir);
          },
          exit: () => {
            endedAtLook[chat] = looksOf[chat] ?? 0;
          },
        }));
        return registry.getCommand(CAPACITY_WAIT_COMMAND_ID);
      });
      const ends = await Promise.all(
        waits.map(
          (w) => w?.execute({ stateDir: state.dir }, { interface: "cli" }) as Promise<Ended>
        )
      );
      // Stored as the baseline and never sent, and still the event every wait ends on.
      expect(ends.map((e) => e.end)).toEqual(Array(14).fill("capacity-back"));
      expect(sleeps).toBeGreaterThanOrEqual(FILE_AFTER_SLEEPS);
      // Filed once, and each wait ended at its next look after that.
      expect(readWaitFiles(state.dir).outbox).toMatchObject({ notices: [{ key: "back/a" }] });
      expect(filedAtLook).not.toBeNull();
      for (const look of endedAtLook) {
        expect(look - (filedAtLook as unknown as number)).toBeLessThanOrEqual(1);
      }
      expect(endedAtLook).toHaveLength(14);
      expect(readdirSync(state.dir).sort()).toEqual(names);
    } finally {
      state.close();
    }
  });

  test("a folder without the files is read as missing and unreadable, and stays empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "capacity-wait-"));
    try {
      expect(readWaitFiles(dir)).toEqual({ outbox: "missing", ticks: null });
      expect(readdirSync(dir)).toEqual([]);
      expect(readdirSync(dir)).not.toContain(NOTICE_OUTBOX_FILE_NAME);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
