import { expect, test } from "bun:test";
import { runCommandRecurrence } from "./measure-command-recurrence";

const CANARY = "privateExampleOperand";
const INPUT = ["--stdin"];
const EXAMPLE = ["--example"];
const MAX_BYTES = 64 * 1024;

function source(...parts: (string | Uint8Array)[]) {
  return async function* () {
    for (const part of parts)
      yield typeof part === "string" ? new TextEncoder().encode(part) : part;
  };
}

function record(conversation: string) {
  return JSON.stringify({
    harness: "claude",
    tool: "Bash",
    conversation,
    command: `rg -n ${CANARY} orchard`,
  });
}

test("example, help and invalid modes never open an input stream", async () => {
  let reads = 0;
  const read = () => {
    reads++;
    return source()();
  };
  const demo = await runCommandRecurrence(EXAMPLE, read);
  expect(demo).toMatchObject({
    exitCode: 0,
    report: {
      records: 17,
      classifiedCalls: 14,
      qualifyingFamilies: 2,
      qualifyingCalls: 8,
      callsBelowThreshold: 6,
      unsupportedSources: 1,
      unclassified: { ambiguousSyntax: 1, opaqueProgram: 1, unknownForm: 0 },
    },
  });
  const usage = await runCommandRecurrence(["--help"], read);
  expect(usage.exitCode).toBe(0);
  if (!("help" in usage)) throw new Error("Missing command recurrence help");
  for (const phrase of [
    "--example",
    "engprod_toil_miner.run_completed",
    "commandRecurrence",
    "null",
    "zero",
    "full normalized",
    "missing historical",
  ]) {
    expect(usage.help).toContain(phrase);
  }
  for (const args of [[], [CANARY], [...INPUT, CANARY], [...EXAMPLE, ...INPUT]]) {
    const result = await runCommandRecurrence(args, read);
    expect(result.exitCode).toBe(2);
    expect(JSON.stringify(result)).not.toContain(CANARY);
  }
  expect(reads).toBe(0);
});

test("empty explicit input is a measured zero", async () => {
  const outcome = await runCommandRecurrence(INPUT, source(" \n\n"));
  expect(outcome).toMatchObject({
    exitCode: 0,
    report: { records: 0, invalidRecords: 0, families: [] },
  });
});

test("reads selected JSON lines across chunks without leaking records or parse failures", async () => {
  const line = record(CANARY);
  const data = source(
    line.slice(0, 6),
    `${line.slice(6)}\r\n`,
    record("fruit"),
    "\n",
    record("garden"),
    "\n",
    CANARY,
    "\n",
    JSON.stringify({ command: CANARY }),
    "\n[]\n"
  );
  const outcome = await runCommandRecurrence(INPUT, data);
  expect(outcome).toMatchObject({
    exitCode: 1,
    report: {
      records: 6,
      invalidRecords: 3,
      classifiedCalls: 3,
      qualifyingFamilies: 1,
      qualifyingCalls: 3,
    },
  });
  for (const marker of [CANARY, "fruit", "garden", "orchard"]) {
    expect(JSON.stringify(outcome)).not.toContain(marker);
  }
});

test("the byte limit accepts the boundary and rejects the entire oversized sample", async () => {
  const line = record(CANARY).padEnd(MAX_BYTES);
  expect((await runCommandRecurrence(INPUT, source(line))).exitCode).toBe(0);
  const oversized = await runCommandRecurrence(INPUT, source(line, "x"));
  expect(oversized.exitCode).toBe(2);
  expect(oversized).not.toHaveProperty("report");
  expect(JSON.stringify(oversized)).not.toContain(CANARY);
});

test("a failed stream or corrupt encoding cannot look like an empty or partial measurement", async () => {
  async function* interrupted() {
    yield new TextEncoder().encode(record(CANARY));
    throw new Error(CANARY);
  }
  for (const read of [interrupted, source(new Uint8Array([255]))]) {
    const result = await runCommandRecurrence(INPUT, read);
    expect(result.exitCode).toBe(2);
    expect(result).not.toHaveProperty("report");
    expect(JSON.stringify(result)).not.toContain(CANARY);
  }
});
