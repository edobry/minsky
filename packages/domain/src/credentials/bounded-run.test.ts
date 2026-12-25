/** Real, short-lived shell processes: what is tested is how a process ends. */
/* eslint-disable custom/no-real-fs-in-tests -- one program waits for a real file that the caller writes, to show that the caller can still act; the file is in a mkdtemp folder of its own. */
import { afterEach, expect, test } from "bun:test";
import { clock, pass, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBounded } from "./bounded-run";

const ENV = { PATH: "/usr/bin:/bin" };
const sh = (script: string, limits = { timeoutMs: 5_000, graceMs: 100 }) =>
  runBounded(["/bin/sh", "-c", script], ENV, limits);

afterEach(() => clock.useRealTimers());

const DEADLINE_MS = 200;
async function expectDeadline(run: Promise<unknown>): Promise<void> {
  let failure: unknown;
  void run.catch((error: unknown) => {
    failure = error;
  });
  await pass(DEADLINE_MS - 1);
  expect(failure).toBeUndefined();
  await pass(1);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("did not finish in time");
}

function running(marker: string): boolean {
  const found = Bun.spawnSync(["/usr/bin/pgrep", "-f", marker], { timeout: 2_000 });
  if (found.exitCode === 1) return false;
  if (found.exitCode !== 0) throw new Error("Could not check for the child process");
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
  const folder = mkdtempSync(join(tmpdir(), "bounded-run-"));
  const ready = join(folder, "ready");
  clock.useFakeTimers();
  try {
    // The trap is installed before the deadline. Removing the folder also releases the
    // child if the test fails before SIGKILL.
    const stubborn = sh(
      `trap "" TERM; : ${marker}; : > '${ready}'; while [ -d '${folder}' ]; do :; done`,
      {
        timeoutMs: DEADLINE_MS,
        graceMs: DEADLINE_MS,
      }
    );
    await untilTrue(() => existsSync(ready));
    await expectDeadline(stubborn);
    expect(running(marker)).toBe(true);
    await pass(DEADLINE_MS);
    await untilTrue(() => !running(marker));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a program left behind with the output open does not hold up the answer", async () => {
  const folder = mkdtempSync(join(tmpdir(), "bounded-run-"));
  const ready = join(folder, "ready");
  clock.useFakeTimers();
  try {
    // The descendant holds stdout until the caller has its answer and removes the folder.
    const parent = sh(`( : > '${ready}'; while [ -d '${folder}' ]; do sleep 0.02; done ) & wait`, {
      timeoutMs: DEADLINE_MS,
      graceMs: 50,
    });
    await untilTrue(() => existsSync(ready));
    await expectDeadline(parent);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the caller goes on working while the program hangs", async () => {
  const folder = mkdtempSync(join(tmpdir(), "bounded-run-"));
  const go = join(folder, "go");
  try {
    // The program ends only when a timer of the caller has written the file.
    const hanging = sh(`while [ ! -e '${go}' ]; do sleep 0.02; done; echo released`, {
      timeoutMs: 10_000,
      graceMs: 50,
    });
    setTimeout(() => writeFileSync(go, ""), 10);
    expect((await hanging).stdout).toBe("released\n");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a program that does not exist rejects", async () => {
  const limits = { timeoutMs: 1_000, graceMs: 50 };
  await expect(runBounded(["/nonexistent/program"], ENV, limits)).rejects.toThrow();
});
