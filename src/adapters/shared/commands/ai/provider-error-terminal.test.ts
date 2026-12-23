/**
 * A provider's free text stays off the terminal when a model refresh fails (mt#5779) or when an
 * error arrives inside a stream (mt#5780), while the failure stays diagnosable.
 *
 * Marker assertions compare counts only, so a failure never prints a marker value.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { overlappingWork } from "../../../../utils/test-utils/overlapping-work";
import {
  MARKERS,
  RESULT_PREFIX,
  type ProbeScenario,
} from "./__fixtures__/provider-error-terminal-probe";

const PROBE = join(import.meta.dir, "__fixtures__", "provider-error-terminal-probe.ts");
const overlap = overlappingWork(2);
const FREE_TEXT = `${MARKERS.status} ${MARKERS.key} ${MARKERS.body}`;

interface ProbeResult {
  failed: boolean;
  name?: string;
  code?: string;
  statusCode?: number;
  messageMarkers: number;
  detailMarkers: number;
  message?: string;
}

function countMarkers(text: string): number {
  return Object.values(MARKERS).reduce((sum, marker) => sum + text.split(marker).length - 1, 0);
}

async function runProbe(scenario: ProbeScenario) {
  const scratch = process.env.TMPDIR ?? "/tmp";
  const home = join(scratch, `mt5779-home-${crypto.randomUUID()}`);
  // Built from nothing, so no real key, config or state location reaches the child.
  const child = Bun.spawn([process.execPath, PROBE, JSON.stringify(scenario)], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: scratch,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      MINSKY_STATE_DIR: join(home, "state"),
      LOGLEVEL: "debug",
      DEBUG: "1",
      MINSKY_LOG_MODE: "HUMAN",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20000,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr };
}

/** Register one probe process. The returned function waits for it and reads what it wrote. */
function probe(scenario: ProbeScenario) {
  const ended = overlap(() => runProbe({ terminal: true, ...scenario }));
  return async () => {
    const { stdout, stderr } = await ended();
    const lines = stdout.split("\n");
    const resultLine = lines.find((line) => line.startsWith(RESULT_PREFIX));
    expect(resultLine !== undefined).toBe(true);
    const output = `${lines.filter((line) => line !== resultLine).join("\n")}\n${stderr}`;
    return {
      result: JSON.parse((resultLine ?? "").slice(RESULT_PREFIX.length)) as ProbeResult,
      markers: countMarkers(output),
      output,
    };
  };
}

describe("a failed model refresh on the terminal", () => {
  const single = probe({ kind: "refresh-single", status: 500 });
  test("single provider: no provider text, HTTP status still shown", async () => {
    const { result, markers, output } = await single();

    expect({ markers, message: result.messageMarkers, details: result.detailMarkers }).toEqual({
      markers: 0,
      message: 0,
      details: 0,
    });
    expect(result).toMatchObject({
      failed: true,
      name: "ModelCacheError",
      code: "REFRESH_FAILED",
      statusCode: 500,
    });
    expect(output).toContain("❌ morph: ModelCacheError REFRESH_FAILED (HTTP 500)");
  });

  const bulk = probe({ kind: "refresh-all", status: 500 });
  test("all providers: no provider text, HTTP status still shown", async () => {
    const { markers, output } = await bulk();

    expect(markers).toBe(0);
    expect(output).toContain("(HTTP 500)");
  });

  // The status decides, not words the provider chose for its status text.
  const misleading = probe({
    kind: "refresh-all",
    status: 500,
    statusText: `Not Found network timeout ${MARKERS.status}`,
  });
  test("status text cannot pick a recognised message", async () => {
    const { markers, output } = await misleading();

    expect(markers).toBe(0);
    expect(output).toContain("(HTTP 500)");
    expect(output).not.toContain("endpoint not found");
    expect(output).not.toContain("Network error");
  });

  const unreachable = probe({ kind: "refresh-all", rejectValidation: true });
  test("a failed connection check keeps the message this codebase wrote", async () => {
    const { markers, output } = await unreachable();

    expect(markers).toBe(0);
    expect(output).toContain("❌ morph: Failed to connect to provider: morph");
  });

  for (const [status, expected] of [
    [401, "❌ morph: Invalid API key - please check your configuration"],
    [403, "❌ morph: Access denied - please check your API key permissions"],
    [404, "⚠️  morph: Model listing endpoint not found"],
  ] as const) {
    const ended = probe({ kind: "refresh-all", status });
    test(`HTTP ${status} keeps its message`, async () => {
      const { markers, output } = await ended();

      expect(markers).toBe(0);
      expect(output).toContain(expected);
    });
  }

  for (const [message, expected] of [
    [
      "getaddrinfo ENOTFOUND host",
      "❌ morph: Network error - please check your internet connection",
    ],
    ["request timeout", "❌ morph: Request timeout - please try again later"],
  ] as const) {
    const ended = probe({ kind: "thrown", message });
    test(`a failure with no status keeps its message: ${message}`, async () => {
      const { output } = await ended();

      expect(output).toContain(expected);
    });
  }
});

describe("a provider error inside a stream", () => {
  for (const [label, scenario, named] of [
    [
      "OpenAI-compatible",
      { provider: "morph", event: { message: FREE_TEXT, type: "server_error", code: null } },
      "server_error",
    ],
    [
      "OpenAI-compatible with a code",
      {
        provider: "morph",
        event: { message: FREE_TEXT, type: FREE_TEXT, code: "context_length_exceeded" },
      },
      "context_length_exceeded",
    ],
    [
      "Anthropic",
      { provider: "anthropic", event: { type: "overloaded_error", message: FREE_TEXT } },
      "overloaded_error",
    ],
    [
      "unrecognised fields",
      { provider: "morph", event: { message: FREE_TEXT, type: FREE_TEXT, code: FREE_TEXT } },
      "no recognised type or code",
    ],
    [
      "an event the SDK cannot read",
      { provider: "morph", event: { detail: FREE_TEXT } },
      "could not be read",
    ],
  ] as const) {
    const ended = probe({ kind: "stream", ...scenario });
    test(`${label}: the message names what it can and carries no provider text`, async () => {
      const { result, markers, output } = await ended();

      // `details.originalError` keeps the provider's own value for callers. Nothing prints it.
      expect({ markers, message: result.messageMarkers }).toEqual({ markers: 0, message: 0 });
      expect(result).toMatchObject({ name: "AICompletionError", code: "COMPLETION_ERROR" });
      expect(result.message).toStartWith("AI completion failed: ");
      expect(result.message).toContain(named);
      expect(output).toContain(named);
    });
  }
});
