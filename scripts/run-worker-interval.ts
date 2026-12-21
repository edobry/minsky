#!/usr/bin/env bun
/**
 * Opt-in process wrapper that records a worker's real lifecycle (mt#5631).
 *
 *   MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts \
 *     --provider anthropic --model claude-opus --kind implementation --size m \
 *     -- claude -p < prompt.txt
 *
 * Optional: `--decision-id <opaque>` (join key to a dispatch-ledger decision) and, for a
 * Codex worker only, `--native-session <uuid>` (the worker's OWN native conversation id).
 *
 * Everything after `--` is run exactly as given: arguments, working directory, environment
 * and stdin/stdout/stderr are the worker's own, and the exit code is passed through. The
 * wrapper chooses no model and retains no command, argument, prompt or path.
 *
 * Opted in, it tries to verify the stored subscription behind the signed-in local client at
 * launch and at completion (same local collection as `capacity assess`; no flag needed). That
 * is ambient evidence about THIS machine's client, not about the worker, so it never makes a
 * run exclusive: eligibility needs the separate post-run `attest-worker-interval.ts`. A
 * failed or unavailable check is recorded as unknown.
 *
 * Without MINSKY_WORKER_INTERVALS=1, or with labels the storage schema would reject, the
 * worker simply runs: nothing is opened, probed or written. Stderr carries fixed codes only.
 */
import { randomBytes } from "node:crypto";
import {
  captureWorker,
  openWorkerIntervalLog,
  WORKER_INTERVALS_ENV,
  type CaptureDeps,
} from "../packages/domain/src/capacity/worker-interval-recorder";
import { parseWorkerMeta } from "../packages/domain/src/capacity/worker-intervals";
import { liveSubscriptionProbe } from "./worker-interval-probe";

const FLAGS = new Set(["provider", "model", "kind", "size", "decision-id", "native-session"]);

function parse(argv: readonly string[]) {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) return null;
  const flags = new Map<string, string>();
  for (let i = 0; i < split; i++) {
    const name = (argv[i] as string).slice(2);
    const value = argv[i + 1];
    if (!(argv[i] as string).startsWith("--") || !FLAGS.has(name)) return null;
    if (value === undefined || i + 1 >= split) return null;
    flags.set(name, value);
    i += 1;
  }
  return { flags, worker: argv.slice(split + 1) };
}

const parsed = parse(process.argv.slice(2));
if (parsed === null) {
  console.error("bad-arguments");
  process.exit(2);
}
const { flags, worker } = parsed;
const optedIn = process.env[WORKER_INTERVALS_ENV] === "1";
const meta = parseWorkerMeta({
  provider: flags.get("provider"),
  model: flags.get("model"),
  kind: flags.get("kind"),
  size: flags.get("size"),
  ...(flags.has("decision-id") ? { decisionId: flags.get("decision-id") } : {}),
});
if (optedIn && meta === null) console.error("worker-interval-not-recorded");
// Storage is opened only for validated labels, so invalid input never creates a ledger.
const opened = optedIn && meta !== null ? await openWorkerIntervalLog().catch(() => null) : null;

const deps: CaptureDeps = {
  now: () => Date.now(),
  log: opened?.log ?? null,
  newId: () => randomBytes(12).toString("hex"),
  probeSubscription: (m) => liveSubscriptionProbe(m.provider, flags.get("native-session")),
  spawn: (argv) => {
    const child = Bun.spawn([...argv], {
      cwd: process.cwd(),
      env: process.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return {
      exited: child.exited.then((code) => ({
        code: child.signalCode ? null : code,
        signal: child.signalCode,
      })),
      kill: (signal) => child.kill(signal as NodeJS.Signals),
    };
  },
  forwardSignals: (forward) => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const handlers = signals.map((s) => {
      const h = () => forward(s);
      process.on(s, h);
      return [s, h] as const;
    });
    return () => handlers.forEach(([s, h]) => process.off(s, h));
  },
  warn: (code) => console.error(code),
};

const code = await captureWorker(worker, meta, deps);
opened?.close();
process.exit(code);
