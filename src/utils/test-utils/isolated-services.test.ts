import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { dirname } from "node:path";
import { createIsolatedServices, stopIsolatedChildren } from "./isolated-services";

const KILL = "SIGKILL";
const EXIT = "exit";

/** An exit is delivered only once. Fail immediately if cleanup waits for a past one. */
class ControlledChild {
  readonly signals: string[] = [];
  readonly signaled = Promise.withResolvers<void>();
  private listener?: () => void;

  constructor(private readonly live: Set<ControlledChild>) {
    live.add(this);
  }

  on(event: "exit", listener: () => void): void {
    if (!this.live.has(this)) throw new Error(`Subscribed to ${event} after the child exited`);
    this.listener = listener;
  }

  kill(signal: string): boolean {
    this.signals.push(signal);
    this.signaled.resolve();
    return this.live.has(this);
  }

  exit(): void {
    this.live.delete(this);
    this.listener?.();
  }
}

function fixture() {
  const live = new Set<ControlledChild>();
  const remainingAtRemoval: number[] = [];
  return {
    start: () => new ControlledChild(live),
    stop: () => stopIsolatedChildren(live, () => remainingAtRemoval.push(live.size)),
    remainingAtRemoval,
  };
}

describe("stopping isolated services", () => {
  // mt#6671: the second child can exit while stop is still waiting on the first.
  test("does not wait for or signal a child that left during another child's shutdown", async () => {
    const services = fixture();
    const first = services.start();
    const second = services.start();

    const stopped = services.stop();
    await first.signaled.promise;
    second.exit();
    expect(services.remainingAtRemoval).toEqual([]);
    first.exit();
    await stopped;

    expect(first.signals).toEqual([KILL]);
    expect(second.signals).toEqual([]);
    expect(services.remainingAtRemoval).toEqual([0]);
  });

  test("waits for each live child to exit before removing its home", async () => {
    const services = fixture();
    const first = services.start();
    const second = services.start();

    const stopped = services.stop();
    await first.signaled.promise;
    expect(second.signals).toEqual([]);
    first.exit();
    await second.signaled.promise;
    expect(services.remainingAtRemoval).toEqual([]);
    second.exit();
    await stopped;

    expect(first.signals).toEqual([KILL]);
    expect(second.signals).toEqual([KILL]);
    expect(services.remainingAtRemoval).toEqual([0]);
  });

  test("leaves an already exited child alone, including on repeated cleanup", async () => {
    const services = fixture();
    const gone = services.start();
    gone.exit();

    await services.stop();
    await services.stop();

    expect(gone.signals).toEqual([]);
    expect(services.remainingAtRemoval).toEqual([0, 0]);
  });
});

/** Only acknowledge a private home. Keep the child alive on its input pipe until stopped. */
const CHILD = `
  const { HOME, XDG_CONFIG_HOME, EXPECTED_HOME, MINSKY_POSTGRES_URL } = process.env;
  const here = process.cwd();
  if (HOME !== EXPECTED_HOME || XDG_CONFIG_HOME !== HOME + "/.config" || MINSKY_POSTGRES_URL ||
      !(here === HOME || (process.platform === "darwin" && here === "/private" + HOME))) {
    throw new Error("Child did not start in its isolated home");
  }
  process.stdout.write("ready");
  await Bun.stdin.text();
`;

test("a real isolated process exits before its private folder is removed", async () => {
  const services = createIsolatedServices();
  const { cwd, env } = services.place();

  // Check whether the exact private root can still host a process. Use the same absolute
  // executable and environment at both points so an error starting Bun cannot count as cleanup.
  const startInRoot = () => {
    try {
      return Bun.spawnSync([process.execPath, "--version"], {
        cwd: dirname(cwd),
        env,
        stdout: "ignore",
        stderr: "ignore",
        timeout: 15_000,
      }).exitCode;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "ENOENT";
      throw error;
    }
  };

  try {
    const child = services.start([CHILD], { entry: "-e", env: { EXPECTED_HOME: cwd } });
    let atExit: { signal: string | null; status: ReturnType<typeof startInRoot> } | undefined;
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      const earlyExit = () => reject(new Error("Child did not confirm its private home"));
      child.once(EXIT, earlyExit);
      child.once(EXIT, (_code, signal) => {
        atExit = { signal, status: startInRoot() };
      });
      child.stdout?.once("data", () => {
        child.off(EXIT, earlyExit);
        resolve();
      });
    });
    expect(services.live.has(child)).toBe(true);

    await services.stop();

    expect(atExit).toEqual({ signal: KILL, status: 0 });
    expect(services.live.size).toBe(0);
    expect(startInRoot()).toBe("ENOENT");
  } finally {
    // A failed assertion before stop must not leave a child blocked on input.
    for (const child of services.live) {
      if (child.pid === undefined) continue;
      const exited = once(child, EXIT);
      child.stdin?.end();
      await exited;
    }
    services.removeFolder();
  }
});
