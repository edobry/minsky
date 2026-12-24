import { describe, expect, test } from "bun:test";
import { checkPaceRead, fetchPaceRead, PACE_ROUTE } from "./conductor-plan";
import { fixtures, unknownFieldsFixture } from "./conductor-plan.states.fixtures";

const overTheWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const answering = (status: number, body: string) =>
  (async () => new Response(body, { status })) as unknown as typeof fetch;

describe("checkPaceRead", () => {
  test.each(Object.entries(fixtures))("takes the %s reading as read", (_name, { read }) => {
    const result = checkPaceRead(overTheWire(read));
    expect(result.state).toBe("read");
  });

  test("takes a reading whose fields are unknown with a reason", () => {
    expect(checkPaceRead(overTheWire(unknownFieldsFixture.read)).state).toBe("read");
  });

  test("a payload of another shape is can't tell, and names the place that differs", () => {
    const other = { ...fixtures.behind.read, levels: "three" };
    const result = checkPaceRead(overTheWire(other));
    expect(result).toMatchObject({ state: "cant-tell", reason: "unknown-shape" });
    expect(result.state === "cant-tell" && result.detail).toContain("levels");
  });

  test("a level that is zero where a number is missing is not accepted as a reading", () => {
    const { levels, ...rest } = fixtures.behind.read;
    const [shared, ...others] = levels;
    const broken = { ...rest, levels: [{ ...shared, usedPercent: null }, ...others] };
    expect(checkPaceRead(overTheWire(broken))).toMatchObject({
      state: "cant-tell",
      reason: "unknown-shape",
    });
  });

  test("the read's own unknown answer keeps its reason", () => {
    const answer = { kind: "unknown", reason: "not-signed-in", assembledAt: 1 };
    expect(checkPaceRead(answer)).toEqual({
      state: "cant-tell",
      reason: "not-signed-in",
      detail: null,
    });
  });

  test.each([[null], [""], ["text"], [42], [[]], [{}], [{ kind: "pace" }]])(
    "%p does not throw and is can't tell",
    (value) => {
      expect(checkPaceRead(value).state).toBe("cant-tell");
    }
  );
});

describe("fetchPaceRead", () => {
  test("asks the pace route with an empty JSON body", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(fixtures.behind.read), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await fetchPaceRead(fetchImpl);
    expect(result.state).toBe("read");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(PACE_ROUTE);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe("{}");
  });

  test("an empty body is can't tell with a reason", async () => {
    expect(await fetchPaceRead(answering(200, ""))).toMatchObject({
      state: "cant-tell",
      reason: "empty-answer",
    });
  });

  test("HTTP 404 is can't tell: the route is missing", async () => {
    expect(await fetchPaceRead(answering(404, "Not found"))).toMatchObject({
      state: "cant-tell",
      reason: "missing-route",
    });
  });

  test("HTTP 403 is can't tell: denied", async () => {
    expect(await fetchPaceRead(answering(403, '{"status":"denied"}'))).toMatchObject({
      state: "cant-tell",
      reason: "denied",
    });
  });

  test("HTTP 503 with the read's unknown answer keeps the read's reason", async () => {
    const body = JSON.stringify({ kind: "unknown", reason: "store-unavailable", assembledAt: 1 });
    expect(await fetchPaceRead(answering(503, body))).toMatchObject({
      state: "cant-tell",
      reason: "store-unavailable",
    });
  });

  test("HTTP 500 with a body of another shape is can't tell with the status", async () => {
    expect(await fetchPaceRead(answering(500, '{"error":"x"}'))).toEqual({
      state: "cant-tell",
      reason: "http-error",
      detail: "HTTP 500",
    });
  });

  test("a request that fails is can't tell and does not throw", async () => {
    const failing = (async () => {
      throw new TypeError("no connection");
    }) as unknown as typeof fetch;
    expect(await fetchPaceRead(failing)).toMatchObject({ state: "cant-tell", reason: "network" });
  });
});
