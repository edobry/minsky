#!/usr/bin/env bun
/**
 * Local controls and report for Conductor decision telemetry (mt#5644). Nothing leaves this
 * machine: it reads and writes only the private dispatch-ledger SQLite file.
 *
 *   bun scripts/decision-telemetry.ts --status
 *   bun scripts/decision-telemetry.ts --enable      # persistent opt-in marker for this machine
 *   bun scripts/decision-telemetry.ts --disable     # removes the marker; collected data is kept
 *   bun scripts/decision-telemetry.ts report        # read-only JSON report
 *   bun scripts/decision-telemetry.ts join          # read-only rows for joining by decision id
 *   bun scripts/decision-telemetry.ts wait begin|end|abandon <decisionId> [waitId]
 *     begin mints and prints a waitId; pass it back for end and abandon.
 *
 * `wait` writes a declared-wait event; it needs telemetry enabled and an existing decision.
 */
import {
  buildTelemetryReport,
  decisionJoinRows,
} from "../packages/domain/src/capacity/decision-telemetry-report";
import {
  isTelemetryEnabled,
  openDecisionTelemetry,
  readDecisionTelemetry,
  setTelemetryEnabled,
  TELEMETRY_ENV,
} from "../packages/domain/src/capacity/decision-telemetry-store";
import { ID_SHAPES, mintId } from "../packages/domain/src/capacity/decision-telemetry";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const fail = (message: string): never => {
  console.error(message);
  return process.exit(2);
};

const [first, second, third, fourth] = process.argv.slice(2);

if (first === "--enable" || first === "--disable") {
  await setTelemetryEnabled(first === "--enable");
  print({ enabled: isTelemetryEnabled({}), env: TELEMETRY_ENV });
} else if (first === "--status") {
  print({
    enabledByMarker: isTelemetryEnabled({}),
    enabledNow: isTelemetryEnabled(process.env),
  });
} else if (first === "report") {
  print(buildTelemetryReport(readDecisionTelemetry()));
} else if (first === "join") {
  print(decisionJoinRows(readDecisionTelemetry()));
} else if (first === "wait") {
  const kinds = { begin: "wait-begin", end: "wait-end", abandon: "wait-abandon" } as const;
  const kind = kinds[second as keyof typeof kinds];
  if (kind === undefined || third === undefined)
    fail("usage: wait begin|end|abandon <decisionId> [waitId]");
  const decisionId = third as string;
  if (kind !== "wait-begin" && fourth === undefined)
    fail("end and abandon need the waitId from begin");
  const waitId = fourth ?? mintId("wait");
  if (!ID_SHAPES.decision.test(decisionId) || !ID_SHAPES.wait.test(waitId)) {
    fail("ids must be generated ids: dec_<24 hex>, wait_<24 hex>");
  }
  const sink = openDecisionTelemetry();
  if (sink === null) {
    fail("decision telemetry is off: run --enable first");
  } else {
    try {
      const result = sink.append({ v: 1, kind, decisionId, waitId, at: Date.now() });
      print({ ...result, waitId });
      if (result.status === "refused") process.exitCode = 1;
    } finally {
      sink.close();
    }
  }
} else {
  fail("usage: --status | --enable | --disable | report | join | wait begin|end|abandon <id>");
}
