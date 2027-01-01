#!/usr/bin/env bun
import { availableParallelism } from "node:os";
import { reportsSeed } from "./test-order-seed";
import { killProcessTree, WATCHDOG_BUDGETS_MS } from "./spawn-with-watchdog";

export interface Child {
  exited: Promise<number>;
  stop(): void;
}

interface Load extends Child {
  ready: Promise<void>;
}

export function suiteCommand(suite: string | undefined, replay: readonly string[] = []) {
  if (suite === "main") return ["scripts/run-tests-main-sharded.ts", ...replay];
  if (suite === "components") return ["scripts/run-tests-components.ts", ...replay];
  throw Error("Choose main or components");
}

export async function runLoaded(
  cores: number,
  signal: AbortSignal,
  startLoad: () => Load,
  startSuite: () => Child
): Promise<number> {
  if (!Number.isInteger(cores) || cores < 1) throw Error("Expected at least one CPU");
  const loads: Load[] = [];
  const errors: unknown[] = [];
  let code = 1;
  let suite: Child | undefined;
  const cancellation = Promise.withResolvers<never>();
  const cancel = () => cancellation.reject(Error("Loaded run cancelled"));
  if (signal.aborted) throw Error("Loaded run cancelled");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (let i = 0; i < cores; i++) loads.push(startLoad());
    const interrupted = Promise.race([
      cancellation.promise,
      ...loads.map(async (worker) => {
        const code = await worker.exited;
        throw Error(`CPU load exited before suite completion (${code})`);
      }),
    ]);
    await Promise.race([Promise.all(loads.map((load) => load.ready)), interrupted]);
    if (signal.aborted) throw Error("Loaded run cancelled");
    suite = startSuite();
    code = await Promise.race([suite.exited, interrupted]);
  } catch (error) {
    errors.push(error);
  } finally {
    signal.removeEventListener("abort", cancel);
    const children = suite ? [...loads, suite] : loads;
    // Attempt every stop even if one handle reports a cleanup failure.
    const stopped = await Promise.allSettled(
      children.map(async (child) => {
        child.stop();
        await child.exited;
      })
    );
    for (const result of stopped) if (result.status === "rejected") errors.push(result.reason);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Loaded run and cleanup failed");
  return code;
}

// The historical control failed only when both the test and all of the
// worker children shared a CPU. Keep the watchdog outside that CPU mask.
const TYPING_CASE = "keeps refreshing for as long as it runs";
const TYPING_SEED = 2644715256;

export function firstCpu(status: string) {
  const cpu = /^Cpus_allowed_list:[ \t]*(\d+)/m.exec(status)?.[1];
  if (!cpu) throw Error("Cannot determine the first allowed CPU");
  return cpu;
}

export function typingCommand() {
  return [
    "nice",
    "-n",
    "10",
    process.execPath,
    "test",
    "--preload",
    "./tests/setup.ts",
    "--timeout=15000",
    `--seed=${TYPING_SEED}`,
    "-t",
    TYPING_CASE,
    "./src/cockpit/principal-channel-poller.test.ts",
  ];
}

export function typingPassed(output: string) {
  return (
    reportsSeed(output, TYPING_SEED) &&
    output
      .split("\n")
      .some((line) => line.startsWith(`(pass) startTypingLoop > ${TYPING_CASE} [`)) &&
    /^Ran 1 test across 1 file\./m.test(output.trim().replace(/^ +/gm, "")) &&
    /^ *1 pass$/m.test(output) &&
    /^ *0 fail$/m.test(output)
  );
}

// exec keeps the owned PID through taskset, verification and the final command.
function pinned(cpu: string, role: string, command: string[]) {
  const check = String.raw`allowed=
while read -r key value; do
  if [[ "$key" == Cpus_allowed_list: ]]; then allowed="$value"; break; fi
done < /proc/self/status
[[ "$allowed" == "$1" ]] || { printf 'Wrong affinity: %s\n' "$allowed" >&2; exit 2; }
printf 'Verified CPU %s for %s\n' "$allowed" "$2" >&2
shift 2
exec "$@"`;
  return [
    "/usr/bin/taskset",
    "-c",
    cpu,
    "/bin/bash",
    "-euc",
    check,
    "verify",
    cpu,
    role,
    ...command,
  ];
}

function startTyping(cpu: string): Child {
  const proc = Bun.spawn(pinned(cpu, "test", typingCommand()), {
    stdout: "inherit",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const exited = Promise.all([proc.exited, new Response(proc.stderr).text()]).then(
    ([code, output]) => {
      process.stderr.write(output);
      if (code === 0 && !typingPassed(output)) {
        console.error("::error::Missing typing test, completion summary or seed");
        return 1;
      }
      return code;
    }
  );
  return {
    exited,
    stop() {
      if (proc.exitCode === null && proc.signalCode === null) killProcessTree(proc);
    },
  };
}

// No shared process name, file or global cleanup. Each child has its own
// deadline and checks that this specific owner still exists if the owner dies
// without running finally. The worker has no descendants.
function startLoad(cpu?: string): Load {
  const body = `
    const end = performance.now() + ${WATCHDOG_BUDGETS_MS.MAIN};
    const parent = ${process.pid};
    await Bun.write(Bun.stdout, "1");
    while (performance.now() < end) {
      process.kill(parent, 0);
      const until = performance.now() + 100;
      while (performance.now() < until) {}
    }
  `;
  const args = [process.execPath, "-e", body];
  const proc = Bun.spawn(cpu ? pinned(cpu, "load", args) : args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    env: {},
  });
  return {
    exited: proc.exited,
    get ready() {
      return proc.stdout
        .getReader()
        .read()
        .then(({ value }) => {
          if (value?.[0] !== 49) throw Error("CPU load failed to start");
        });
    },
    stop() {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    },
  };
}

async function main() {
  const focus = Bun.argv[2] === "typing";
  if (focus && process.platform !== "linux") throw Error("Typing control requires Linux taskset");
  const cpu = focus ? firstCpu(await Bun.file("/proc/self/status").text()) : undefined;
  const args = focus ? [] : suiteCommand(Bun.argv[2], Bun.argv.slice(3));
  const cores = availableParallelism();
  const control = new AbortController();
  const cancel = () => control.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  const timer = setTimeout(cancel, WATCHDOG_BUDGETS_MS.MAIN);
  try {
    return await runLoaded(
      cores,
      control.signal,
      () => startLoad(cpu),
      () => {
        console.log(`Loaded ${Bun.argv[2]}: ${cores} CPU processes ready`);
        if (cpu) return startTyping(cpu);
        const proc = Bun.spawn([process.execPath, ...args], {
          stdout: "inherit",
          stderr: "inherit",
        });
        return {
          exited: proc.exited,
          stop() {
            if (proc.exitCode === null && proc.signalCode === null) killProcessTree(proc);
          },
        };
      }
    );
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}

if (import.meta.main) process.exitCode = await main();
