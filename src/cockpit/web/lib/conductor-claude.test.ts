import { expect, test } from "bun:test";
import { fetchClaudeReading, fetchCodexReading } from "./conductor-claude";

const answer = (status: number, body: unknown): typeof fetch =>
  (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
    })) as unknown as typeof fetch;

test("serializes only the reading of an ok answer", async () => {
  const result = await fetchClaudeReading(answer(200, { status: "ok", reading: { kind: "x" } }));
  expect(result).toEqual({ status: "ok", text: '{"kind":"x"}' });
});

test("posts to the fixed route with no-store and no caller-chosen input", async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  const spy = (async (url: string, init?: RequestInit) => {
    seen = { url, ...(init ? { init } : {}) };
    return new Response(JSON.stringify({ status: "unavailable", reason: "no-reading" }), {
      status: 503,
    });
  }) as unknown as typeof fetch;
  await fetchClaudeReading(spy);
  expect(seen?.url).toBe("/api/conductor/claude-reading");
  expect(seen?.init?.method).toBe("POST");
  expect(seen?.init?.body).toBe("{}");
});

test.each([
  [503, { status: "unavailable", reason: "not-signed-in" }, "not-signed-in"],
  [503, { status: "unavailable", reason: "no-reading" }, "no-reading"],
  [500, { status: "unavailable", reason: "unavailable" }, "unavailable"],
  [403, { status: "denied" }, "denied"],
  [401, { error: "x" }, "denied"],
  [503, { status: "unavailable", reason: "something-new" }, "unavailable"],
  [200, "not json", "unavailable"],
  [200, { status: "ok" }, "unavailable"],
] as const)("classifies %s %j as %s", async (code, body, reason) => {
  expect(await fetchClaudeReading(answer(code, body))).toEqual({ status: "unavailable", reason });
});

test("a network failure is reported, not thrown", async () => {
  const failing = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  expect(await fetchClaudeReading(failing)).toEqual({ status: "unavailable", reason: "network" });
});

test("Codex asks only for the local account and classifies owner denial", async () => {
  const requests: unknown[] = [];
  const send = (async (url: string, init?: RequestInit) => {
    requests.push([url, init?.method, init?.body, init?.cache]);
    return new Response("", { status: 403 });
  }) as unknown as typeof fetch;
  expect(await fetchCodexReading(send)).toEqual({ status: "unavailable", reason: "denied" });
  expect(requests).toEqual([["/api/conductor/codex-reading", "POST", "{}", "no-store"]]);
});

test("passes an abort signal to the request and is cancelled with the caller's signal", async () => {
  const seen: { signal?: AbortSignal | null } = {};
  const spy = (async (_url: string, init?: RequestInit) => {
    seen.signal = init?.signal;
    return new Response(JSON.stringify({ status: "unavailable", reason: "no-reading" }), {
      status: 503,
    });
  }) as unknown as typeof fetch;
  const caller = new AbortController();
  await fetchClaudeReading(spy, caller.signal);
  expect(seen.signal).toBeDefined();
  expect(seen.signal?.aborted).toBe(false);
  caller.abort();
  expect(seen.signal?.aborted).toBe(true);
});

test("bounds a request that never answers", async () => {
  const hanging = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as unknown as typeof fetch;
  const result = await fetchClaudeReading(hanging, undefined, 20);
  expect(result).toEqual({ status: "unavailable", reason: "network" });
});

test("only a stopped Claude checker adds a notice to a successful reading", async () => {
  const reading = { kind: "x" };
  const expected = { status: "ok", text: JSON.stringify(reading) } as const;
  const response = (automaticChecks: unknown) =>
    answer(200, { status: "ok", reading, automaticChecks });
  expect(await fetchClaudeReading(response("stopped"))).toEqual({
    ...expected,
    checksStopped: true,
  });
  for (const other of ["enabled", "unknown", "unexpected", { status: "stopped" }, null]) {
    expect(await fetchClaudeReading(response(other))).toEqual(expected);
  }
  expect(await fetchCodexReading(response("stopped"))).toEqual(expected);
});
