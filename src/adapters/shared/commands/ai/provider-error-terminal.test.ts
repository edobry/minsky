/**
 * A provider's free text stays off the terminal when a model refresh fails (mt#5779) or when an
 * error arrives inside a stream (mt#5780), while the failure stays diagnosable. The same for a
 * completion's HTTP error, the reason of a local refresh failure, and the CLI's heading (mt#6146).
 *
 * Marker assertions compare counts only, so a failure never prints a marker value.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { overlappingWork } from "../../../../utils/test-utils/overlapping-work";
import { privateHomeEnvironment } from "../../../../utils/test-utils/private-home";
import {
  MARKERS,
  RESULT_PREFIX,
  type CliErrorKind,
  type ProbeScenario,
} from "./__fixtures__/provider-error-terminal-probe";

const PROBE = join(import.meta.dir, "__fixtures__", "provider-error-terminal-probe.ts");
const overlap = overlappingWork(2);
const TOO_LONG = "context_length_exceeded";
const REJECTED = "invalid_request_error";
const GENERIC_CODE = "COMPLETION_ERROR";
const GENERIC_MORPH = "AI completion failed: morph ";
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
    // The helper adds the home and switches Bun's transpiler cache off.
    env: privateHomeEnvironment(home, {
      PATH: process.env.PATH ?? "",
      TMPDIR: scratch,
      XDG_STATE_HOME: join(home, "state"),
      MINSKY_STATE_DIR: join(home, "state"),
      LOGLEVEL: "debug",
      DEBUG: "1",
      MINSKY_LOG_MODE: "HUMAN",
    }),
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

/** Like `probe`, for a run that only prints what the CLI makes of an error. */
function cliProbe(cliError: CliErrorKind) {
  const ended = overlap(() => runProbe({ kind: "cli-error", cliError, terminal: true }));
  return async () => {
    const { stdout, stderr } = await ended();
    return `${stdout}\n${stderr}`;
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
        event: { message: FREE_TEXT, type: FREE_TEXT, code: TOO_LONG },
      },
      TOO_LONG,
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
      expect(result).toMatchObject({ name: "AICompletionError", code: GENERIC_CODE });
      expect(result.message).toStartWith("AI completion failed: ");
      expect(result.message).toContain(named);
      expect(output).toContain(named);
    });
  }
});

describe("an HTTP error of a completion", () => {
  const body = (type: string, code: string | null) => ({
    error: { message: FREE_TEXT, type, code },
  });
  for (const [label, scenario, code, start, named] of [
    [
      "a request the provider rejects",
      { status: 400, body: body(REJECTED, TOO_LONG) },
      GENERIC_CODE,
      GENERIC_MORPH,
      [REJECTED, TOO_LONG, "HTTP 400"],
    ],
    [
      "Anthropic",
      {
        provider: "anthropic",
        status: 400,
        body: { type: "error", error: { type: REJECTED, message: FREE_TEXT } },
      },
      GENERIC_CODE,
      "AI completion failed: anthropic ",
      [REJECTED, "HTTP 400"],
    ],
    // The SDK retries a 500 and reports it inside its own error.
    [
      "a server error after retries",
      { status: 500, body: body("server_error", null) },
      GENERIC_CODE,
      GENERIC_MORPH,
      ["server_error", "HTTP 500"],
    ],
    [
      "an unreadable body",
      { status: 400, body: { detail: FREE_TEXT } },
      GENERIC_CODE,
      GENERIC_MORPH,
      ["HTTP 400"],
    ],
    // The existing mappings, chosen by the provider's words, stay.
    [
      "a rejected key",
      {
        status: 401,
        body: {
          error: { message: `Bad API key ${FREE_TEXT}`, type: "authentication_error" },
        },
      },
      "AUTHENTICATION_ERROR",
      "Authentication failed for morph: ",
      ["authentication_error", "HTTP 401"],
    ],
    [
      "an unknown model",
      {
        status: 404,
        body: {
          error: { message: `model not found ${FREE_TEXT}`, type: "not_found_error" },
        },
      },
      "MODEL_NOT_FOUND",
      "Model unknown not found for provider morph: ",
      ["not_found_error", "HTTP 404"],
    ],
  ] as const) {
    const ended = probe({ kind: "complete", ...scenario });
    test(`${label}: the message names what it can and carries no provider text`, async () => {
      const { result, markers, output } = await ended();

      expect({ markers, message: result.messageMarkers }).toEqual({ markers: 0, message: 0 });
      expect(result.code).toBe(code);
      expect(result.message).toStartWith(start);
      for (const part of named) expect(result.message).toContain(part);
      expect(output).not.toContain("Database error");
    });
  }
});

describe("a refresh that fails for a local reason", () => {
  for (const [label, scenario, reason] of [
    [
      "the cache cannot be written",
      { errorCode: "ENOSPC" },
      "a model cache file operation failed (ENOSPC)",
    ],
    ["the request is aborted", { errorName: "AbortError" }, "the request timed out"],
    ["a fetcher's own time limit", { errorCode: "REQUEST_TIMEOUT" }, "the request timed out"],
    [
      "the cache folder cannot be made",
      { blockCacheDir: true },
      "the model cache folder could not be created",
    ],
  ] as const) {
    const ended = probe({ kind: "thrown", message: FREE_TEXT, ...scenario });
    test(`${label}: callers are told, with no provider text`, async () => {
      const { result, markers, output } = await ended();

      expect({ markers, message: result.messageMarkers }).toEqual({ markers: 0, message: 0 });
      expect(result.message).toStartWith("Failed to refresh provider morph: ");
      expect(result.message).toContain(reason);
      expect(output).toContain(reason);
      expect(output).not.toContain("Database error");
    });
  }
});

describe("a time limit on Anthropic's listing", () => {
  const ended = probe({ kind: "refresh-single", provider: "anthropic", abortListing: true });
  test("is named to callers", async () => {
    const { result, markers } = await ended();

    expect(markers).toBe(0);
    expect(result.message).toBe("Failed to refresh provider anthropic: the request timed out");
  });
});

describe("the cache service's own bulk refresh", () => {
  const ended = probe({ kind: "cache-all", message: FREE_TEXT, errorCode: "ENOSPC" });
  test("logs the local reason, with no provider text", async () => {
    const { markers, output } = await ended();

    expect(markers).toBe(0);
    expect(output).toContain("a model cache file operation failed (ENOSPC)");
  });
});

describe("the CLI's database heading", () => {
  for (const [kind, heading] of [
    ["postgres-deep", "Database error (23505): Failed to save the task"],
    ["postgres", "Database error (23505): duplicate key value"],
    ["postgres-wrapped", "Database error (23505): Failed to save the task"],
    ["drizzle-unreachable", "Database error (ECONNREFUSED)"],
    ["driver-connection", "Database error (CONNECT_TIMEOUT)"],
    ["sqlite", "Database error (SQLITE_ERROR)"],
  ] as const) {
    const ended = cliProbe(kind);
    test(`stands above a database error: ${kind}`, async () => {
      expect(await ended()).toContain(heading);
    });
  }

  for (const [kind, message] of [
    ["coded", "❌ the provider refused"],
    // A refused connection alone does not say that a database refused it.
    ["socket", "❌ connect refused"],
  ] as const) {
    const ended = cliProbe(kind);
    test(`does not stand above another coded error: ${kind}`, async () => {
      const output = await ended();

      expect(output).toContain(message);
      expect(output).not.toContain("Database error");
    });
  }
});
