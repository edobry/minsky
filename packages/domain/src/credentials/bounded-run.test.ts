/** Real, short-lived shell processes: what is tested is how a process ends. */
import { expect, test } from "bun:test";
import { runBounded } from "./bounded-run";

const ENV = { PATH: "/usr/bin:/bin" };
const sh = (script: string, limits = { timeoutMs: 5_000, graceMs: 100 }) =>
  runBounded(["/bin/sh", "-c", script], ENV, limits);

/** Whether a process with this command line text still runs, asked until it is gone or 3 s passed. */
async function outlives(marker: string): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    const found = Bun.spawnSync(["/usr/bin/pgrep", "-f", marker], { timeout: 2_000 });
    if (found.exitCode === 1) return false;
    await Bun.sleep(50);
  }
  return true;
}

test("returns the output and the exit code of a program that ends", async () => {
  expect(await sh("echo out; echo err >&2; exit 3")).toEqual({
    exitCode: 3,
    stdout: "out\n",
    stderr: "err\n",
  });
});

test("a program that ignores SIGTERM is answered for at the deadline and then killed", async () => {
  const marker = `bounded-run-${crypto.randomUUID()}`;
  const started = performance.now();
  const stubborn = sh(`trap "" TERM; : ${marker}; while :; do :; done`, {
    timeoutMs: 200,
    graceMs: 200,
  });
  await expect(stubborn).rejects.toThrow("did not finish in time");
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(await outlives(marker)).toBe(false);
});

test("a program left behind with the output open does not hold up the answer", async () => {
  const started = performance.now();
  const parent = sh("sleep 3 & wait", { timeoutMs: 200, graceMs: 50 });
  await expect(parent).rejects.toThrow("did not finish in time");
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("the caller goes on working while the program hangs", async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  await expect(sh("sleep 3", { timeoutMs: 300, graceMs: 50 })).rejects.toThrow();
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(5);
});

test("a program that does not exist rejects", async () => {
  const limits = { timeoutMs: 1_000, graceMs: 50 };
  await expect(runBounded(["/nonexistent/program"], ENV, limits)).rejects.toThrow();
});
