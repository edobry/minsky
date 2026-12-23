#!/usr/bin/env bun
/**
 * Post-run attestation for one recorded worker interval (mt#5631). This is the only way a
 * captured run becomes eligible evidence, and it is an explicit statement by the operator:
 *
 *   bun scripts/attest-worker-interval.ts <intervalId> --model claude-opus \
 *     --from <epoch-ms> --to <epoch-ms> --confirm-no-competing-work
 *
 * It confirms that the worker really used this model and the CURRENT verified subscription,
 * and that nothing else (interactive sessions included) drew on that allowance between
 * `--from` and `--to`. The window must cover the whole run AND both readings that bracket it:
 * the propose report lists them as `capturedBrackets`. It appends one immutable event; it
 * never edits the run. It refuses unless the current verified subscription equals the one
 * verified at both ends of the run, and records nothing for an unverifiable one.
 *
 * Needs no environment opt-in (it is an explicit act) but reads the same local client and
 * read-only Postgres lookup as the wrapper. No credential is handled; stdout/stderr carry
 * fixed codes only and never a subscription id.
 */
import {
  attestInterval,
  openWorkerIntervalLog,
} from "../packages/domain/src/capacity/worker-interval-recorder";
import { WorkerIntervalError } from "../packages/domain/src/capacity/worker-intervals";
import { liveSubscriptionProbe } from "./worker-interval-probe";

const args = process.argv.slice(2);
const intervalId = args[0];
const flags = new Map<string, string>();
let confirmed = false;
let ok = intervalId !== undefined && !intervalId.startsWith("--");
for (let i = 1; ok && i < args.length; i++) {
  const a = args[i] as string;
  if (a === "--confirm-no-competing-work") confirmed = true;
  else if (["--model", "--from", "--to", "--native-session"].includes(a) && args[i + 1]) {
    flags.set(a.slice(2), args[++i] as string);
  } else ok = false;
}
const from = Number(flags.get("from"));
const to = Number(flags.get("to"));
const model = flags.get("model");
if (!ok || !confirmed || model === undefined || !Number.isInteger(from) || !Number.isInteger(to)) {
  console.error("bad-arguments");
  process.exit(2);
}

try {
  const opened = await openWorkerIntervalLog({ ignoreOptIn: true });
  if (opened === null) throw new Error("unreachable");
  try {
    const record = opened.log.records().find((r) => r.intervalId === intervalId);
    if (record === undefined) throw new WorkerIntervalError("unknown-interval");
    const result = await attestInterval(
      opened.log,
      { intervalId: intervalId as string, model, from, to },
      {
        now: () => Date.now(),
        currentSubscription: () =>
          liveSubscriptionProbe(record.provider, flags.get("native-session")),
      }
    );
    console.log(JSON.stringify({ attested: true, newlyRecorded: result.recorded }));
  } finally {
    opened.close();
  }
} catch (error) {
  console.error(error instanceof WorkerIntervalError ? error.code : "attest-failed");
  process.exit(2);
}
