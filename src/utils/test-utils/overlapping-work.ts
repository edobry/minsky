/**
 * Lets the slow work of one test file overlap, when that work is waiting or runs in processes that
 * the file starts:
 *
 *   const overlap = overlappingWork(2);
 *   const listing = overlap(() => runCli(["list"]));
 *   test("lists nothing", async () => expect((await listing()).status).toBe(0));
 *
 * Nothing starts until a test asks for a result. Then all registered work starts, as far as the
 * limit allows, and work that a test is waiting for goes first. So no test needs another to have
 * run before it, and a test waits for little more than its own work.
 */
import { afterAll } from "bun:test";

interface Work {
  processes: number;
  run: () => Promise<void>;
}

/**
 * Call this once, at the top level of a test file. `limit` is how many processes the file may have
 * running at once: up to four when they mostly wait, and two when they mostly compute. CI runs
 * eight test processes on four cores and starts the slowest files together, so more computing
 * processes per file only slow the server starts in the other files (mt#5846).
 */
export function overlappingWork(limit: number) {
  const waiting: Work[] = [];
  const running = new Set<Promise<void>>();
  let used = 0;

  const startWaiting = () => {
    for (let next = waiting[0]; next && used + next.processes <= limit; next = waiting[0]) {
      const { processes, run } = next;
      waiting.shift();
      used += processes;
      const ended: Promise<void> = run().finally(() => {
        used -= processes;
        running.delete(ended);
        startWaiting();
      });
      running.add(ended);
    }
  };

  // A filtered run asks for only some results. The rest must not start, or outlive the file.
  afterAll(async () => {
    waiting.length = 0;
    await Promise.all(running);
  });

  /**
   * Register `task`, which has at most `processes` processes running at once. The returned function
   * waits for its result. If the task fails, that function rejects, in the test that calls it.
   */
  return function overlap<T>(task: () => Promise<T>, processes = 1): () => Promise<T> {
    if (processes > limit) throw new Error(`${processes} processes exceed the limit of ${limit}`);
    let settle: (outcome: Promise<T>) => void = () => {};
    const result = new Promise<T>((resolve) => {
      settle = resolve;
    });
    result.catch(() => {
      // intentional-swallow: the test that asks for this result reports the failure
    });
    const work: Work = {
      processes,
      run: async () => {
        const outcome = (async () => task())();
        settle(outcome);
        await Promise.allSettled([outcome]);
      },
    };
    waiting.push(work);

    return () => {
      const position = waiting.indexOf(work);
      if (position > 0) waiting.unshift(...waiting.splice(position, 1));
      startWaiting();
      return result;
    };
  };
}
