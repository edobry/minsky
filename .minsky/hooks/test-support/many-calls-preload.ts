/**
 * Preload for tests that let one process of a hook judge several calls
 * (`bun --preload <this> <hook>`).
 *
 * Standard input is a list of calls. For each of them the hook's own file runs again as the entry
 * point: `import.meta.main` is true, it reads the call from standard input and ends with
 * `process.exit`. What the file imports is loaded once, and that is most of the cost of a start.
 * So this fits a hook whose imports keep nothing from one call for the next.
 *
 * Prints a list of what each call would have got from a process of its own.
 */
import type { HookRun } from "./registered-hooks";

/** Thrown by `process.exit`, so that the hook does nothing after it. */
class Exit extends Error {}

const calls: unknown[] = await Bun.stdin.json();
const print = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const runs: HookRun[] = [];

let current: unknown;
Object.defineProperty(Bun, "stdin", { value: { json: () => Promise.resolve(current) } });

for (const [index, call] of calls.entries()) {
  current = call;
  const run: HookRun = { exitCode: 0, stdout: "", stderr: "" };
  const write = (text: string): boolean => {
    run.stdout += text;
    return true;
  };
  Object.assign(process.stdout, { write });
  Object.assign(console, { log: (...parts: unknown[]) => write(`${parts.join(" ")}\n`) });
  Object.assign(process, {
    exit: (code = 0) => {
      run.exitCode = code;
      throw new Exit();
    },
  });
  try {
    // Bun loads the file anew for each query, and still takes it for the entry point.
    await import(`${Bun.main}?call=${index}`);
  } catch (error) {
    if (!(error instanceof Exit)) Object.assign(run, { exitCode: 1, stderr: String(error) });
  }
  runs.push(run);
}

print(JSON.stringify(runs), () => exit(0));
