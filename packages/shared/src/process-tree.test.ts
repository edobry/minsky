import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { CLOCK_SHIFT_ENV_VAR, parseShiftMs } from "../../../tests/clock-shift";
import { executeCommand } from "./exec";
import {
  CommandStoppedError,
  isSameProcess,
  parseElapsedSeconds,
  parseProcessRows,
  readProcesses,
  runStoppableCommand,
  selectCommandProcesses,
  sendSignal,
  stopCommand,
  type ProcessRow,
  type StartedCommand,
  type StopCommandDeps,
} from "./process-tree";

// A child does not load the test preload, and it judges times that this process judges too, so a
// shifted run writes its shift into the source each child runs first. Empty in a normal run.
const SHIFT_CLOCK =
  parseShiftMs(process.env) === null
    ? ""
    : `const { installClockShift } = await import("${import.meta.dir}/../../../tests/clock-shift");
installClockShift(${JSON.stringify({ [CLOCK_SHIFT_ENV_VAR]: process.env[CLOCK_SHIFT_ENV_VAR] })});`;

const NOW = 1_000_000_000_000;
const COMMAND: StartedCommand = { pid: 100, startedAtMs: NOW, ownGroup: true };
const row = (pid: number, ppid: number, pgid: number, startedAtMs = NOW): ProcessRow => ({
  pid,
  ppid,
  pgid,
  startedAtMs,
});
const pids = (rows: ProcessRow[]) => rows.map((entry) => entry.pid).sort((a, b) => a - b);

describe("reading the process list", () => {
  test.each([
    ["00:07", 7],
    ["12:07", 727],
    ["01:00:00", 3600],
    ["2-01:00:01", 176_401],
    ["?", null],
  ] as const)("reads an elapsed time of %s", (text, seconds) => {
    expect(parseElapsedSeconds(text)).toBe(seconds);
  });

  test("leaves out ended processes and lines it cannot read", () => {
    const output = "  100   1  100 Ss   00:10\n  101 100  100 Z+   00:05\nps: something else\n";
    expect(parseProcessRows(output, NOW)).toEqual([row(100, 1, 100, NOW - 10_000)]);
  });

  test("finds this process, with its parent", () => {
    const own = readProcesses()?.find((entry) => entry.pid === process.pid);
    expect(own?.ppid).toBe(process.ppid);
  });
});

describe("which processes belong to a command", () => {
  const rows = [
    row(1, 0, 1),
    row(50, 1, 50),
    row(100, 50, 100),
    row(101, 100, 100),
    row(102, 1, 100), // its parent ended, the group remains
    row(103, 101, 103), // left the group, still a child
    row(104, 103, 103),
    row(200, 50, 200),
  ];

  test("the group and everything below it", () => {
    expect(pids(selectCommandProcesses(rows, COMMAND, 50))).toEqual([100, 101, 102, 103, 104]);
  });

  test("without a group of its own, only what is below the command", () => {
    const shared = rows.map((entry) => ({ ...entry, pgid: 50 }));
    const command = { ...COMMAND, ownGroup: false };
    expect(pids(selectCommandProcesses(shared, command, 50))).toEqual([100, 101, 103, 104]);
  });

  test("never the process that asks", () => {
    expect(pids(selectCommandProcesses(rows, COMMAND, 101))).toEqual([100, 102]);
  });

  test("nothing once the command's pid names another program", () => {
    const later = { ...COMMAND, startedAtMs: NOW - 600_000 };
    expect(selectCommandProcesses(rows, later, 50)).toEqual([]);
  });

  test("a pid that was given to another process is not the same process", () => {
    expect(isSameProcess(row(103, 101, 103), rows)).toBe(true);
    expect(isSameProcess(row(103, 101, 103, NOW - 60_000), rows)).toBe(false);
    expect(isSameProcess(row(999, 1, 999), rows)).toBe(false);
  });
});

describe("stopping a command", () => {
  /** A process table in memory. `stubborn` ignores SIGTERM. */
  function makeDeps(table: ProcessRow[], stubborn: number[] = [], immortal: number[] = []) {
    let clock = 0;
    let rows = table;
    const sent: Array<[number, string]> = [];
    const deps: StopCommandDeps = {
      readProcesses: () => rows,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      sendSignal: (id, signal) => {
        const reached = rows.filter((entry) => (id < 0 ? entry.pgid === -id : entry.pid === id));
        if (signal !== 0) {
          sent.push([id, signal]);
          const lives = signal === "SIGKILL" ? immortal : [...stubborn, ...immortal];
          rows = rows.filter((entry) => !reached.includes(entry) || lives.includes(entry.pid));
        }
        return reached.length > 0;
      },
    };
    return { deps, sent, left: () => pids(rows) };
  }

  test("signals the group once and an outsider by its own pid", async () => {
    const { deps, sent, left } = makeDeps([
      row(100, 50, 100),
      row(101, 100, 100),
      row(103, 101, 103),
      row(200, 50, 200),
    ]);

    expect(await stopCommand(COMMAND, {}, deps)).toEqual([]);

    expect(sent).toEqual([
      [-100, "SIGTERM"],
      [103, "SIGTERM"],
    ]);
    expect(left()).toEqual([200]);
  });

  test("kills what ignored SIGTERM", async () => {
    const { deps, sent, left } = makeDeps([row(100, 50, 100), row(101, 100, 100)], [101]);

    expect(await stopCommand(COMMAND, { graceMs: 200 }, deps)).toEqual([]);

    expect(sent).toEqual([
      [-100, "SIGTERM"],
      [-100, "SIGKILL"],
    ]);
    expect(left()).toEqual([]);
  });

  test("names what survived SIGKILL", async () => {
    const { deps } = makeDeps([row(100, 50, 100), row(101, 100, 100)], [], [101]);
    expect(await stopCommand(COMMAND, { graceMs: 100, killWaitMs: 100 }, deps)).toEqual([101]);
  });

  test("without a process list, signals the group and does not claim that it is gone", async () => {
    const { deps, sent } = makeDeps([row(100, 50, 100), row(101, 100, 100)], [], [101]);
    const blind = { ...deps, readProcesses: () => null };

    expect(await stopCommand(COMMAND, { graceMs: 100, killWaitMs: 100 }, blind)).toEqual([100]);

    expect(sent).toEqual([
      [-100, "SIGTERM"],
      [-100, "SIGKILL"],
    ]);
  });

  test("signals nothing once the command's pid names another program", async () => {
    const { deps, sent } = makeDeps([row(100, 50, 100, NOW + 600_000)]);
    expect(await stopCommand(COMMAND, {}, deps)).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("a real command", () => {
  const strangers: number[] = [];
  afterEach(() => {
    for (const pid of strangers.splice(0)) sendSignal(pid, "SIGKILL");
  });

  test("returns its output", async () => {
    const stopSignal = new AbortController().signal;
    const result = await runStoppableCommand("echo out; echo err >&2", { stopSignal });
    expect(result).toEqual({ stdout: "out\n", stderr: "err\n" });
  });

  test("rejects like exec when it fails", async () => {
    const command = "echo why >&2; exit 3";
    const stopSignal = new AbortController().signal;
    const fieldsOf = (error: Record<string, unknown>) => {
      const { message, code, stdout, stderr, cmd, killed } = error;
      return { message, code, stdout, stderr, cmd, killed };
    };

    const plain = await executeCommand(command).catch(fieldsOf);
    const stoppable = await executeCommand(command, { stopSignal }).catch(fieldsOf);

    expect(stoppable).toEqual(plain);
    expect(stoppable).toMatchObject({ code: 3, stderr: "why\n" });
  });

  test("rejects once, and throws nothing later, when it cannot be started", async () => {
    // Bun reports an exception outside a promise as a failure of the test that is running.
    const stopSignal = new AbortController().signal;
    const running = runStoppableCommand("echo hi", { stopSignal, cwd: "/no/such/directory" });
    await expect(running).rejects.toMatchObject({ code: "ENOENT" });
    await Bun.sleep(50);
  });

  test("starts nothing when the signal has fired already", async () => {
    let started = false;
    const running = runStoppableCommand("sleep 30", {
      stopSignal: AbortSignal.abort(),
      onStart: () => (started = true),
    });
    await expect(running).rejects.toBeInstanceOf(CommandStoppedError);
    expect(started).toBe(false);
  });

  // `ownGroup: false` is what a command in a terminal gets.
  test.each([true, false])(
    "ends with everything it started, and nothing else (own group: %p)",
    async (ownGroup) => {
      const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
      strangers.push(stranger.pid ?? 0);
      const stop = new AbortController();
      let command: StartedCommand | undefined;
      const running = runStoppableCommand(
        // The second subshell ignores SIGTERM.
        "(sleep 30; echo a) & (trap '' TERM; while :; do sleep 0.1; done) & wait",
        { stopSignal: stop.signal, ownGroup, graceMs: 300, onStart: (c) => (command = c) }
      );
      if (!command) throw new Error("the command did not report its start");
      let before: ProcessRow[] = [];
      for (let i = 0; i < 100 && before.length < 5; i++) {
        await Bun.sleep(50);
        before = selectCommandProcesses(readProcesses() ?? [], command);
      }
      expect(before.length).toBeGreaterThanOrEqual(5);

      stop.abort();
      const error = await running.catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CommandStoppedError);
      expect((error as CommandStoppedError).survivors).toEqual([]);
      const after = readProcesses() ?? [];
      expect(before.filter((entry) => isSameProcess(entry, after))).toEqual([]);
      expect(sendSignal(stranger.pid ?? 0, 0)).toBe(true);
    },
    20_000
  );
});

describe("a process that ends while its command runs", () => {
  const left: StartedCommand[] = [];
  afterEach(async () => {
    for (const command of left.splice(0)) await stopCommand(command);
  });

  /** Runs a command in another process and returns once that command is running. */
  async function startOwner(extra = "") {
    // The command prints at its end, as our pre-push hook does, under `-e` like that one.
    const script = `
      ${SHIFT_CLOCK}
      const { runStoppableCommand } = await import("${import.meta.dir}/process-tree");
      ${extra}
      runStoppableCommand("set -e; sleep 3; echo done; echo done >&2; sleep 30", {
        stopSignal: new AbortController().signal,
        ownGroup: true,
        onStart: (command) => console.log(JSON.stringify(command)),
      }).then(() => console.log("finished"), () => console.log("failed"));
      process.stdin.on("data", () => process.exit(0));
    `;
    const owner = spawn("bun", ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    const command = await new Promise<StartedCommand>((resolve) =>
      owner.stdout.once("data", (line: Buffer) => resolve(JSON.parse(line.toString())))
    );
    left.push(command);
    const ended = new Promise<string | number | null>((resolve) =>
      owner.once("exit", (code, signal) => resolve(signal ?? code))
    );
    const isRunning = () => selectCommandProcesses(readProcesses() ?? [], command).length > 0;
    expect(isRunning()).toBe(true);
    return { owner, ended, isRunning };
  }

  test("a signal that ends it stops the command, and it still dies from that signal", async () => {
    const { owner, ended, isRunning } = await startOwner();
    owner.kill("SIGTERM");
    expect(await ended).toBe("SIGTERM");
    expect(isRunning()).toBe(false);
  }, 20_000);

  test("its own signal handler decides what happens to the command", async () => {
    const { owner, ended, isRunning } = await startOwner(
      'process.on("SIGTERM", () => setTimeout(() => process.exit(7), 200));'
    );
    owner.kill("SIGTERM");
    expect(await ended).toBe(7);
    expect(isRunning()).toBe(true);
  }, 20_000);

  test.each(["exits by itself", "is killed"])(
    "when it %s, the command goes on and can still print",
    async (how) => {
      const { owner, ended, isRunning } = await startOwner();
      if (how === "is killed") owner.kill("SIGKILL");
      else owner.stdin.write("exit\n");
      expect(await ended).toBe(how === "is killed" ? "SIGKILL" : 0);
      // Past the two lines that it prints three seconds after its start.
      await Bun.sleep(4_000);
      expect(isRunning()).toBe(true);
    },
    20_000
  );
});
