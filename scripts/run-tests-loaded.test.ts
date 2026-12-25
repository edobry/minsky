import { expect, test } from "bun:test";
import { runLoaded, suiteCommand, type Child } from "./run-tests-loaded";

function child() {
  const done = Promise.withResolvers<number>();
  const ready = Promise.withResolvers<void>();
  let stopped = false;
  const handle: Child = {
    exited: done.promise,
    stop() {
      stopped = true;
      done.resolve(137);
    },
  };
  return {
    ...handle,
    ready: ready.promise,
    start: () => ready.resolve(),
    finish: done.resolve,
    stopped: () => stopped,
  };
}

test("selects only the two full sharded runners", () => {
  expect(suiteCommand("main")).toEqual(["scripts/run-tests-main-sharded.ts"]);
  expect(suiteCommand("components")).toEqual(["scripts/run-tests-components.ts"]);
  expect(() => suiteCommand("other")).toThrow("main or components");
});

test("waits for every core, preserves suite failure and reaps the load", async () => {
  const workers = [child(), child()];
  const suite = child();
  const started = Promise.withResolvers<void>();
  const loads = [...workers];
  const run = runLoaded(
    2,
    new AbortController().signal,
    () => loads.shift() ?? failSpawn(),
    () => {
      started.resolve();
      return suite;
    }
  );
  expect(loads).toHaveLength(0);
  workers[0]?.start();
  expect(suite.stopped()).toBe(false);
  workers[1]?.start();
  await started.promise;
  suite.finish(7);
  expect(await run).toBe(7);
  expect(workers.map((worker) => worker.stopped())).toEqual([true, true]);
});

function failSpawn(): never {
  throw Error("spawn failed");
}

test("stops earlier loads if another spawn fails", async () => {
  const first = child();
  let calls = 0;
  await expect(
    runLoaded(
      2,
      new AbortController().signal,
      () => (calls++ === 0 ? first : failSpawn()),
      failSpawn
    )
  ).rejects.toThrow("spawn failed");
  expect(first.stopped()).toBe(true);
});

test("cancellation during startup never starts the suite", async () => {
  const control = new AbortController();
  const first = child();
  const run = runLoaded(1, control.signal, () => first, failSpawn);
  control.abort();
  await expect(run).rejects.toThrow("cancelled");
  expect(first.stopped()).toBe(true);
});

test("cancellation during a suite stops both the suite and its load", async () => {
  const control = new AbortController();
  const first = child();
  const suite = child();
  first.start();
  const run = runLoaded(
    1,
    control.signal,
    () => first,
    () => {
      control.abort();
      return suite;
    }
  );
  await expect(run).rejects.toThrow("cancelled");
  expect(first.stopped()).toBe(true);
  expect(suite.stopped()).toBe(true);
});

test("an early load exit invalidates the trial and stops the suite", async () => {
  const first = child();
  const suite = child();
  first.start();
  const run = runLoaded(
    1,
    new AbortController().signal,
    () => first,
    () => {
      first.finish(0);
      return suite;
    }
  );
  await expect(run).rejects.toThrow("load exited");
  expect(suite.stopped()).toBe(true);
});

test("reports both a failed launch and failed cleanup without skipping other workers", async () => {
  const first = child();
  const second = child();
  first.start();
  second.start();
  const workers = [
    {
      ...first,
      stop: () => {
        throw Error("stop failed");
      },
    },
    second,
  ];
  const run = runLoaded(
    2,
    new AbortController().signal,
    () => workers.shift() ?? failSpawn(),
    failSpawn
  );
  await expect(run).rejects.toBeInstanceOf(AggregateError);
  expect(second.stopped()).toBe(true);
});
