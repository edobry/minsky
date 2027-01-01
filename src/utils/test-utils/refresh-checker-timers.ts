/**
 * The source text that the child processes of `scripts/refresh-claude-usage.test.ts` run. It records
 * every timer of the checker, and can let a deadline pass on an event of the test instead of by the
 * clock.
 */
import { REFRESH_DEADLINES } from "../../../packages/domain/src/capacity/claude-refresh";

export const VERSION_WAIT = "version-wait";
// Files in the HOME of a run: which short version deadlines passed on the signal, and which by time.
export const SIGNALLED = "signalled";
export const EXPIRED = "expired";

export interface RunOptions {
  ops?: boolean;
  usageMs?: number;
  exitGraceMs?: number;
  /** The limit on a whole request. Left out, the production limit applies. */
  requestMs?: number;
  /**
   * Something the run gave up on keeps the process alive, as a stuck read does. The `requestMs`
   * limit then passes as soon as the run has answered, unless the run cleared it.
   */
  leftover?: boolean;
  /**
   * The usage deadline can pass after output, when a silent version client begins to wait,
   * or never. Left out, the real clock decides.
   */
  usageEnds?: "after-output" | typeof VERSION_WAIT | "never";
  /** Record version deadlines. Only the signal control holds the real clock still. */
  versionClock?: "real" | "held";
  /**
   * When the `exitGraceMs` deadline passes: as soon as the grace begins, or never, and then the
   * client is let go as the grace begins. Left out, the real clock decides.
   */
  graceEnds?: "at-once" | "never";
  /**
   * Run as Ops does: from the source file, with the entry point's own default deadlines.
   * Every other run loads the built checker and injects its deadlines.
   */
  productionLimits?: boolean;
  env?: Record<string, string>;
}
/**
 * For a child whose deadlines pass on an event: `armHeld` keeps a timer that is one of them from
 * running by the clock, and says whether it did. A timer with any other delay stays real.
 */
function heldDeadlines(opts: RunOptions): string {
  return `
const usageEnds = ${JSON.stringify(opts.usageEnds ?? null)};
const graceEnds = ${JSON.stringify(opts.graceEnds ?? null)};
const realClearTimeout = globalThis.clearTimeout;
const afterOutput = new Map();
globalThis.clearTimeout = (handle) => {
  afterOutput.delete(handle);
  realClearTimeout(handle);
};
const placeholder = () => realSetTimeout(() => {}, 60_000);
function armHeld(fn, ms) {
  if (usageEnds !== null && ms === ${opts.usageMs}) {
    // The signal control holds the short clock. If the byte never comes, use the
    // normal version ceiling so the checker can reap the client before its own
    // 30s limit. Only a ready byte can satisfy the control's signal assertion.
    const delay = ${opts.versionClock === "held" ? REFRESH_DEADLINES.authMs : "ms"};
    const handle = usageEnds === "${VERSION_WAIT}"
      ? realSetTimeout(() => { if (afterOutput.delete(handle)) fn(); }, delay)
      : placeholder();
    if (usageEnds !== "never") afterOutput.set(handle, fn);
    return handle;
  }
  if (graceEnds !== null && ms === ${opts.exitGraceMs}) {
    if (graceEnds === "at-once") return realSetTimeout(fn, 0);
    writeFileSync(process.env.HOME + "/let-go", "");
    return placeholder();
  }
  return null;
}
function expireHeld(source) {
  for (const [handle, fn] of [...afterOutput]) {
    clearTimeout(handle);
    if (usageEnds === "${VERSION_WAIT}") fn(source);
    else fn();
  }
}
const realSpawn = Bun.spawn;
Bun.spawn = (...args) => {
  if (usageEnds === "${VERSION_WAIT}") {
    // Keep the original child, gate and stdout. Only this fake's ready signal can beat
    // the real deadline. The gate does not allow exec until that deadline is armed.
    const [command, options] = args;
    const child = realSpawn(command, { ...options, stderr: "pipe" });
    const reader = child.stderr.getReader();
    reader.read().then(({ value }) => {
      if (value && new TextDecoder().decode(value) === "V") expireHeld(ready);
    }, () => {
      // intentional-swallow: a closed signal pipe leaves the real deadline in place.
    }).finally(() => {
      reader.releaseLock();
      // Advance the control's clock after delivery. Even a broken handler can now finish,
      // but a deadline that fired by this route is not a readiness result.
      if (${opts.versionClock === "held"}) expireHeld();
    });
    return child;
  }
  const child = realSpawn(...args);
  const stdout = (async function* () {
    for await (const chunk of child.stdout) {
      // When the checker asks for more, it has already taken this chunk.
      yield chunk;
      expireHeld();
    }
  })();
  return new Proxy(child, {
    get(target, key) {
      if (key === "stdout") return stdout;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};`;
}
/** For a child with a leftover: holds the timer of the request limit until the run has answered. */
function heldRequestLimit(requestMs: number | undefined): string {
  return `
let requestLimit = null;
const clearReal = globalThis.clearTimeout;
globalThis.clearTimeout = (handle) => {
  if (requestLimit?.handle === handle) requestLimit = null;
  clearReal(handle);
};
function armRequestLimit(fn, ms) {
  if (ms !== ${requestMs}) return null;
  requestLimit = { fn, handle: realSetTimeout(() => {}, 60_000) };
  return requestLimit.handle;
}`;
}

/** The program of a child: `load` defines `runRefresh`, `limits` is its last argument as text. */
export function checkerSnippet(load: string, limits: string, opts: RunOptions): string {
  // Every timer the helper arms is appended to HOME/timers before it runs as usual:
  // a tick sets no timers but the client deadlines, so this observes the deadline the
  // command boundary actually used. A request also sets its overall limit, first.
  const held = opts.usageEnds !== undefined || opts.graceEnds !== undefined;
  return `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
${load}
const ready = Symbol();
const realSetTimeout = globalThis.setTimeout;${held ? heldDeadlines(opts) : ""}${opts.leftover ? heldRequestLimit(opts.requestMs) : ""}
globalThis.setTimeout = ((fn, ms, ...rest) => {
  appendFileSync(process.env.HOME + "/timers", String(ms) + "\\n");
  // Only the short version probes need to distinguish a timeout from an early crash.
  const callback = ${opts.versionClock !== undefined} ? (source) => {
    const file = source === ready ? "/${SIGNALLED}" : "/${EXPIRED}";
    appendFileSync(process.env.HOME + file, String(ms) + "\\n");
    return fn(...rest);
  } : fn;
  return ${held ? "armHeld(callback, ms) ?? " : ""}${opts.leftover ? "armRequestLimit(callback, ms) ?? " : ""}realSetTimeout(callback, ms, ...rest);
});
const args = JSON.parse(process.argv[1]);
await runRefresh(args, () => ({ success: true, stdout: Buffer.from("fixture\\n") })${limits});
${opts.leftover ? "setInterval(() => {}, 1_000);\nrequestLimit?.fn();" : ""}`;
}

/** What a child returned. `json` is its last line, when that is JSON. */
export interface Run {
  code: number;
  out: string;
  json: Record<string, unknown>;
}
export function finished(exitCode: number | null, out: string, err: string): Run {
  const last = out.trim().split("\n").at(-1) ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(last);
  } catch {
    // intentional-swallow: some modes print nothing; callers assert on `code`.
  }
  return { code: exitCode ?? -1, out: out + err, json };
}
