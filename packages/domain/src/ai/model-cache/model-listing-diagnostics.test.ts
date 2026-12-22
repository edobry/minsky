/**
 * A failed model listing stays diagnosable without carrying provider-controlled text, endpoint
 * query values or credentials into either output stream or the saved cache metadata (mt#5744).
 *
 * Assertions compare counts and booleans only, so a failure never prints a marker value.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { MARKERS, RESULT_PREFIX, type ProbeScenario } from "./__fixtures__/model-listing-probe";

const PROBE = join(import.meta.dir, "__fixtures__", "model-listing-probe.ts");
const NONE = { key: 0, query: 0, status: 0, body: 0 };

interface ProbeResult {
  failed: boolean;
  propagatedCarriesStatusText: boolean;
  lastFetchSuccessful: boolean | null;
  lastErrorType: string;
  lastErrorLength: number;
  lastErrorHas500: boolean;
  lastErrorHas503: boolean;
  cachedModels: number;
  lookedUpModelIds: string[];
  metadataMarkers: typeof NONE;
}

function countMarkers(text: string): typeof NONE {
  const count = (marker: string) => text.split(marker).length - 1;
  return {
    key: count(MARKERS.key),
    query: count(MARKERS.query),
    status: count(MARKERS.status),
    body: count(MARKERS.body),
  };
}

async function probe(
  scenario: ProbeScenario,
  mode: "STRUCTURED" | "HUMAN",
  level: "debug" | "info" = "debug"
) {
  const scratch = process.env.TMPDIR ?? "/tmp";
  const home = join(scratch, `mt5744-home-${crypto.randomUUID()}`);
  // Built from nothing, so no real key, config or state location reaches the child.
  const child = Bun.spawn([process.execPath, PROBE, JSON.stringify(scenario)], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: scratch,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      MINSKY_STATE_DIR: join(home, "state"),
      LOGLEVEL: level,
      MINSKY_LOG_MODE: mode,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const lines = stdout.split("\n");
  const resultLine = lines.find((line) => line.startsWith(RESULT_PREFIX));
  expect({ exitCode, reported: resultLine !== undefined }).toEqual({
    exitCode: 0,
    reported: true,
  });
  const output = lines.filter((line) => line !== resultLine).join("\n");
  return {
    result: JSON.parse((resultLine ?? "").slice(RESULT_PREFIX.length)) as ProbeResult,
    stdout: countMarkers(output),
    stderr: countMarkers(stderr),
    diagnosed: `${output}\n${stderr}`.includes("Failed to refresh provider"),
    statusReported: `${output}\n${stderr}`.includes("HTTP 500"),
    // The bulk-refresh line alone: the single-refresh line reads "<provider> after <n>ms".
    bulkStatusReported: `${output}\n${stderr}`
      .split("\n")
      .some(
        (line) =>
          line.includes(`Failed to refresh provider ${scenario.provider}: `) &&
          line.includes("HTTP 500")
      ),
  };
}

function expectClean(observed: Awaited<ReturnType<typeof probe>>): void {
  expect({
    stdout: observed.stdout,
    stderr: observed.stderr,
    metadata: observed.result.metadataMarkers,
  }).toEqual({ stdout: NONE, stderr: NONE, metadata: NONE });
}

const MODES = [
  { name: "structured", mode: "STRUCTURED", terminal: false },
  { name: "interactive human", mode: "HUMAN", terminal: true },
  { name: "captured human", mode: "HUMAN", terminal: false },
] as const;

describe("model-listing failure diagnostics", () => {
  for (const { name, mode, terminal } of MODES) {
    for (const echoKey of [false, true]) {
      test(`Morph HTTP failure, ${name} debug, key echo ${echoKey}`, async () => {
        const observed = await probe(
          { provider: "morph", kind: "http-failure", echoKey, terminal },
          mode
        );

        expectClean(observed);
        // The failure still happened, still propagates unchanged, and stays diagnosable.
        expect(observed.result).toMatchObject({
          failed: true,
          propagatedCarriesStatusText: true,
          lastFetchSuccessful: false,
          lastErrorType: "string",
          lastErrorHas500: true,
        });
        expect(observed.result.lastErrorLength).toBeLessThan(120);
        expect(observed.diagnosed).toBe(true);
        expect(observed.statusReported).toBe(true);
      });
    }
  }

  for (const provider of ["openai", "anthropic"] as const) {
    test(`${provider} HTTP failure`, async () => {
      const observed = await probe({ provider, kind: "http-failure", echoKey: true }, "STRUCTURED");

      expectClean(observed);
      expect(observed.result).toMatchObject({ failed: true, lastErrorHas500: true });
    });
  }

  for (const provider of ["morph", "openai", "anthropic"] as const) {
    for (const kind of ["validation-failure", "unreachable", "invalid-json"] as const) {
      test(`${provider} ${kind}`, async () => {
        const observed = await probe({ provider, kind, echoKey: true }, "STRUCTURED");

        expectClean(observed);
        expect(observed.result).toMatchObject({ failed: true, lastFetchSuccessful: false });
        expect(observed.diagnosed).toBe(true);
      });
    }
  }

  for (const { name, mode, terminal } of MODES) {
    test(`bulk refresh reports the status at the default log level, ${name}`, async () => {
      const observed = await probe(
        { provider: "morph", kind: "http-failure", echoKey: true, terminal },
        mode,
        "info"
      );

      expectClean(observed);
      expect(observed.bulkStatusReported).toBe(true);
    });
  }

  test("nested cause keeps the status code and drops its text", async () => {
    const observed = await probe({ provider: "morph", kind: "nested-cause" }, "STRUCTURED");

    expectClean(observed);
    expect(observed.result).toMatchObject({ failed: true, lastErrorHas503: true });
  });

  test("malformed error metadata is dropped", async () => {
    const observed = await probe({ provider: "morph", kind: "malformed-metadata" }, "STRUCTURED");

    expectClean(observed);
    expect(observed.result).toMatchObject({ failed: true, lastErrorType: "string" });
    expect(observed.result.lastErrorLength).toBeLessThan(120);
  });

  test("a successful listing still registers, caches and looks up models", async () => {
    const observed = await probe({ provider: "morph", kind: "success" }, "STRUCTURED");

    expectClean(observed);
    expect(observed.result).toMatchObject({
      failed: false,
      lastFetchSuccessful: true,
      lastErrorType: "undefined",
      cachedModels: 1,
      lookedUpModelIds: ["morph-v3-large"],
    });
  });
});
