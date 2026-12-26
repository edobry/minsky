import { resetExample } from "./conductor-reset.fixtures";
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
  const marker = "X-Minsky-Conductor-Refresh";
  expect(new Headers(seen?.init?.headers).has(marker)).toBe(false);
  await fetchClaudeReading(spy, undefined, undefined, true);
  expect(new Headers(seen?.init?.headers).get(marker)).toBe("visit");
  await fetchCodexReading(spy);
  expect(new Headers(seen?.init?.headers).has(marker)).toBe(false);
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

test("keeps a well-formed boost notice and drops everything else about it", async () => {
  const reading = { kind: "x" };
  const plain = { status: "ok", text: JSON.stringify(reading) } as const;
  const response = (notice: unknown) => answer(200, { status: "ok", reading, notice });
  const dated = { kind: "dated", endsAt: Date.UTC(2027, 0, 4), maxFactor: 2 } as const;
  const wording = { kind: "wording", text: "Up to 2x usage until Jan 3, 4pm PT" } as const;
  for (const notice of [dated, wording]) {
    const sent = { ...notice, record: { id: "private" } };
    expect(await fetchClaudeReading(response(sent))).toEqual({ ...plain, notice });
    expect(await fetchCodexReading(response(sent))).toEqual(plain);
  }
  const malformed: unknown[] = [
    null,
    "Up to 2x usage",
    [dated],
    { kind: "other", text: "x" },
    { ...dated, endsAt: "2027-01-04" },
    { ...dated, endsAt: null },
    { ...dated, maxFactor: 1 },
    { ...dated, maxFactor: "2" },
    { ...dated, maxFactor: 11 },
    { ...wording, text: "" },
    { ...wording, text: "x".repeat(201) },
    { ...wording, text: { html: "<b>x</b>" } },
  ];
  for (const notice of malformed) {
    expect(await fetchClaudeReading(response(notice))).toEqual(plain);
  }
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

test("keeps recognized refresh state and does not infer an update from an earliest time", async () => {
  const reading = { kind: "x" };
  const refresh = { state: "waiting", earliestAt: 123 } as const;
  expect(await fetchClaudeReading(answer(200, { status: "ok", reading, refresh }))).toEqual({
    status: "ok",
    text: JSON.stringify(reading),
    refresh,
  });
  expect(
    await fetchClaudeReading(
      answer(503, {
        status: "unavailable",
        reason: "unavailable",
        refresh: { state: "updating", earliestAt: null },
      })
    )
  ).toEqual({
    status: "unavailable",
    reason: "unavailable",
    refresh: { state: "updating", earliestAt: null },
  });
  expect(
    await fetchClaudeReading(
      answer(200, { status: "ok", reading, refresh: { state: "bogus", earliestAt: 123 } })
    )
  ).toEqual({ status: "ok", text: JSON.stringify(reading) });
});

test("only a successful Codex response carries a validated reset announcement", async () => {
  const resetOutlook = resetExample(1800000000000);
  const body = {
    status: "ok",
    reading: { kind: "x" },
    resetOutlook: { ...resetOutlook, raw: "private" },
  };
  const plain = { status: "ok", text: JSON.stringify(body.reading) } as const;
  expect(await fetchCodexReading(answer(200, body))).toEqual({ ...plain, resetOutlook });
  expect(await fetchClaudeReading(answer(200, body))).toEqual(plain);
  expect(await fetchCodexReading(answer(403, body))).toEqual({
    status: "unavailable",
    reason: "denied",
  });
  for (const invalid of [{ usablePoints: -1 }, { applied: "invented" }, { asOf: 1e20 }]) {
    expect(
      await fetchCodexReading(
        answer(200, { ...body, resetOutlook: { ...resetOutlook, ...invalid } })
      )
    ).toEqual(plain);
  }
});
test("drops untrusted announcement links while preserving the Codex reading", async () => {
  const valid = resetExample(1800000000000);
  const resetOutlook = {
    ...valid,
    sourceUrl: "https://x.com/thsottiaux/status/1?redirect=bad",
  };
  const result = await fetchCodexReading(answer(200, { status: "ok", reading: {}, resetOutlook }));
  expect(result).toEqual({
    status: "ok",
    text: "{}",
    resetOutlook: { ...valid, sourceUrl: null },
  });
});

test("a reduced Codex recommendation does not imply an applied change", async () => {
  const resetOutlook = {
    ...resetExample(1800000000000),
    recommended: "reduced" as const,
    applied: null,
  };
  const result = await fetchCodexReading(answer(200, { status: "ok", reading: {}, resetOutlook }));
  expect(result.resetOutlook).toEqual(resetOutlook);
});
test("keeps route timing next to the balance for the matching provider only", async () => {
  const reading = { kind: "assessment" };
  const outlook = {
    route: "codex",
    assessedAt: 200,
    windows: [
      { durationMinutes: 10080, observedAt: 100, resetAt: 400, kind: "runs-out", runsOutAt: 300 },
    ],
  } as const;
  const body = { status: "ok", reading, outlook };
  const balance = { status: "ok", text: JSON.stringify(reading) } as const;
  expect(await fetchCodexReading(answer(200, body))).toEqual({ ...balance, outlook });
  expect(await fetchClaudeReading(answer(200, body))).toEqual(balance);
  expect(await fetchCodexReading(answer(200, { ...body, outlook: {} }))).toEqual(balance);
  expect(
    await fetchClaudeReading(answer(200, { ...body, outlook: { ...outlook, route: "claude" } }))
  ).toEqual({ ...balance, outlook: { ...outlook, route: "claude" } });
});

test("an impossible announcement chronology cannot replace the current balance", async () => {
  const valid = resetExample(1800000000000);
  const resetOutlook = { ...valid, deadline: valid.announcedAt - 1 };
  expect(await fetchCodexReading(answer(200, { status: "ok", reading: {}, resetOutlook }))).toEqual(
    { status: "ok", text: "{}" }
  );
});

test("Codex accepts bounded instruction details without losing the reading on malformed values", async () => {
  const now = 1800000000000;
  const receipt = { ...resetExample(now), applied: "reduced", appliedAt: now } as const;
  const read = async (appliedMinutesPerHour: unknown) =>
    fetchCodexReading(
      answer(200, {
        status: "ok",
        reading: {},
        resetOutlook: { ...receipt, appliedMinutesPerHour },
      })
    );
  for (const minutes of [0, 25, 60])
    expect((await read(minutes)).resetOutlook).toEqual({
      ...receipt,
      appliedMinutesPerHour: minutes,
    });
  for (const invalid of [-1, 61, 0.5, "25"])
    expect(await read(invalid)).toMatchObject({
      status: "ok",
      text: "{}",
      resetOutlook: { ...receipt, appliedMinutesPerHour: null },
    });
});
