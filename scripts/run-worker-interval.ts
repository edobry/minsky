#!/usr/bin/env bun
/**
 * Opt-in process wrapper that records a worker's real lifecycle (mt#5631).
 *
 *   MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts \
 *     --provider anthropic --model claude-opus --kind implementation --size m \
 *     [--decision-id <opaque>] [--exclusive] [--probe-account] -- claude -p < prompt.txt
 *
 * Everything after `--` is run exactly as given: arguments, working directory, environment
 * and stdin/stdout/stderr are the worker's own, and the exit code is passed through. The
 * wrapper never chooses a model and retains no command, argument, prompt or path: it stores
 * a random interval id, the labels above, two instants, the outcome class and, with
 * `--probe-account`, a keyed account fingerprint taken at launch and at completion.
 *
 * Without MINSKY_WORKER_INTERVALS=1 nothing is opened or written. Missing or invalid labels
 * never stop the worker; they only mean nothing is recorded (`worker-interval-not-recorded`).
 *
 * `--exclusive` is YOUR attestation that nothing else drew on the account while it ran.
 * `--probe-account` runs the same local collection as `capacity assess` twice per run;
 * without it the account is unverified and the interval can never be eligible evidence.
 * Egress: stderr carries fixed codes only; nothing is sent over the network by this script
 * apart from what that local collection already does.
 */
import { randomBytes } from "node:crypto";
import { SIZE_BANDS, WORKLOAD_KINDS } from "../packages/domain/src/capacity/demand-estimate";
import {
  accountFingerprint,
  captureWorker,
  openWorkerIntervalLog,
  type CaptureDeps,
  type WorkerMeta,
} from "../packages/domain/src/capacity/worker-interval-recorder";
import {
  collectCapacityLive,
  defaultCapacityStateDir,
  readCapacityKey,
} from "../packages/domain/src/capacity/live";
import { readClaudeVersion } from "../src/adapters/shared/commands/capacity";

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const MODEL = /^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/;

function parse(argv: readonly string[]) {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) return null;
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < split; i++) {
    const a = argv[i] as string;
    if (a === "--exclusive" || a === "--probe-account") bools.add(a.slice(2));
    else if (a.startsWith("--") && argv[i + 1] !== undefined && i + 1 < split) {
      flags.set(a.slice(2), argv[++i] as string);
    } else return null;
  }
  return { flags, bools, worker: argv.slice(split + 1) };
}

function metaOf(flags: Map<string, string>, exclusive: boolean): WorkerMeta | null {
  const provider = flags.get("provider");
  const model = flags.get("model");
  const kind = flags.get("kind");
  const size = flags.get("size");
  const decisionId = flags.get("decision-id");
  if (provider !== "openai" && provider !== "anthropic") return null;
  if (model === undefined || !MODEL.test(model) || model.length > 48) return null;
  if (!(WORKLOAD_KINDS as readonly string[]).includes(kind ?? "")) return null;
  if (!(SIZE_BANDS as readonly string[]).includes(size ?? "")) return null;
  if (decisionId !== undefined && !ID.test(decisionId)) return null;
  return {
    provider,
    model,
    kind: kind as WorkerMeta["kind"],
    size: size as WorkerMeta["size"],
    ...(decisionId === undefined ? {} : { decisionId }),
    exclusive,
  };
}

async function probe(provider: string): Promise<string | null> {
  // Only the Claude client can be verified without a Codex conversation id.
  if (provider !== "anthropic") return null;
  const version = await readClaudeVersion();
  if (version === null) return null;
  const snapshot = await collectCapacityLive({ provider: "anthropic", claudeVersion: version });
  if (snapshot.kind === "unknown") return null;
  return accountFingerprint(await readCapacityKey(defaultCapacityStateDir()), snapshot.accountRef);
}

const parsed = parse(process.argv.slice(2));
if (parsed === null) {
  console.error("bad-arguments");
  process.exit(2);
}
const { flags, bools, worker } = parsed;
const meta = metaOf(flags, bools.has("exclusive"));
const opened = await openWorkerIntervalLog().catch(() => null);
if (meta === null && opened !== null) console.error("worker-interval-not-recorded");

const deps: CaptureDeps = {
  now: () => Date.now(),
  log: opened?.log ?? null,
  newId: () => randomBytes(12).toString("hex"),
  probeAccount: () =>
    bools.has("probe-account") && meta ? probe(meta.provider) : Promise.resolve(null),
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
