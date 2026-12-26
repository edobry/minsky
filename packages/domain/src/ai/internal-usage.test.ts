import { describe, expect, test } from "bun:test";
import {
  apiRoute,
  InternalUsageMeter,
  USAGE_MESSAGE,
  type InternalUsageEvent,
  type UsageContext,
} from "@minsky/domain/ai/internal-usage";
import { InternalUsageReport } from "@minsky/domain/ai/internal-usage-report";

const FROM = 1_000;
const TO = 2_000;
const PRIVATE = "private-key-sentinel";
const CONTEXT = {
  kind: "object",
  operation: "rule-suggestion",
  provider: "anthropic",
  model: "claude-sonnet-5",
  inputs: 1,
} as const satisfies UsageContext;

function fixture() {
  let time = FROM;
  const events: InternalUsageEvent[] = [];
  const meter = new InternalUsageMeter(
    (event) => events.push(event),
    () => time
  );
  return { meter, events, at: (value: number) => (time = value) };
}

describe("internal usage accounting", () => {
  test("counts a retry and partial usage in [from, to), retaining reported zero", () => {
    const { meter, events, at } = fixture();
    at(FROM - 1);
    meter.recorder(CONTEXT)(true, { inputTokens: 100 });
    at(FROM);
    const finish = meter.recorder(CONTEXT);
    finish(false);
    finish(true, { inputTokens: 6, outputTokens: 0, cacheReadTokens: 8, cacheWriteTokens: 2 });
    at(TO - 1);
    meter.recorder(CONTEXT)(true, { inputTokens: NaN, outputTokens: -3 });
    at(TO);
    meter.recorder(CONTEXT)(true, { inputTokens: 100 });
    const report = new InternalUsageReport(FROM, TO);
    for (const event of events) report.add(event);

    expect(report.result().rows).toEqual([
      {
        ...CONTEXT,
        route: "default-api",
        inputs: 3,
        cacheReads: "additional",
        attempts: 3,
        successful: 2,
        failed: 1,
        retries: 1,
        unknownUsage: 2,
        inputTokens: { sum: 6, reported: 1 },
        outputTokens: { sum: 0, reported: 1 },
        cacheReadTokens: { sum: 8, reported: 1 },
        cacheWriteTokens: { sum: 2, reported: 1 },
        totalTokens: { sum: null, reported: 0 },
      },
    ]);
  });

  test("groups by operation, kind, provider and model even without prices", () => {
    const { meter, events } = fixture();
    const openai = { ...CONTEXT, provider: "openai", model: "gpt-4o" } as const;
    meter.recorder(openai)(true, { inputTokens: 9, cacheReadTokens: 4, outputTokens: 1 });
    meter.recorder({ ...openai, model: "gpt-4o-mini" })(false);
    meter.recorder({ ...openai, operation: "cognition" })(true);
    meter.recorder({ ...openai, provider: "morph" })(true);
    meter.recorder({ ...openai, kind: "embedding", inputs: 2 })(true, { inputTokens: 3 });
    const report = new InternalUsageReport(FROM, TO);
    for (const event of events) report.add(event);

    expect(report.result().rows).toHaveLength(5);
    expect(report.result().rows).toContainEqual(
      expect.objectContaining({
        provider: "openai",
        cacheReads: "included",
        inputTokens: { sum: 9, reported: 1 },
        cacheReadTokens: { sum: 4, reported: 1 },
      })
    );
    expect(report.result().rows).toContainEqual(
      expect.objectContaining({ inputs: 2, attempts: 1, unknownUsage: 0 })
    );
  });

  test("allowlists fields and labels before emission and when reading untrusted logs", () => {
    const { meter, events } = fixture();
    const unsafe = {
      ...CONTEXT,
      operation: PRIVATE,
      provider: PRIVATE,
      model: PRIVATE,
      prompt: PRIVATE,
    } as unknown as UsageContext;
    meter.recorder(unsafe)(false, { inputTokens: Infinity, outputTokens: 0.5 });
    const report = new InternalUsageReport(FROM, TO);
    const payload = JSON.stringify({ ...events[0], ...unsafe, message: USAGE_MESSAGE });
    report.addLine(payload);
    report.addLine(`info: ${USAGE_MESSAGE} ${JSON.stringify(events[0])}`);
    report.addLine(JSON.stringify({ message: "unrelated", prompt: PRIVATE }));
    report.addLine(`info: ${USAGE_MESSAGE} {bad ${PRIVATE}`);

    expect(JSON.stringify([events, report.result()])).not.toContain(PRIVATE);
    expect(report.result().malformed).toBe(1);
    expect(report.result().rows).toMatchObject([
      {
        attempts: 2,
        unknownUsage: 2,
        operation: "unattributed",
        provider: "other",
        model: "other",
      },
    ]);
  });

  test("keeps loopback and custom API traffic separate without revealing the address", () => {
    const { meter, events } = fixture();
    for (const url of [
      undefined,
      `http://localhost:1234/${PRIVATE}`,
      `https://example.org/${PRIVATE}`,
    ]) {
      meter.recorder({ ...CONTEXT, route: apiRoute(url) })(true);
    }
    const report = new InternalUsageReport(FROM, TO);
    for (const event of events) report.add(event);

    expect(report.result().rows.map((row) => row.route)).toEqual([
      "default-api",
      "loopback-api",
      "configured-api",
    ]);
    expect(JSON.stringify([events, report.result()])).not.toContain(PRIVATE);
  });

  test("rejects invalid windows and returns explicit coverage even for an empty interval", () => {
    expect(() => new InternalUsageReport(NaN, TO)).toThrow("interval");
    expect(() => new InternalUsageReport(TO, FROM)).toThrow("interval");
    const result = new InternalUsageReport(FROM, TO).result();
    expect(result.rows).toEqual([]);
    expect(result.coverage.excludes).toContain("direct SDK calls");
    expect(result.coverage.excludes).toContain(
      "default one-shot CLI and interactive terminal logs"
    );
    expect(result.coverage.crossProviderInputTotalsComparable).toBe(false);
  });

  test("a failing observer cannot turn a provider result into an error or a retry", () => {
    const meter = new InternalUsageMeter(
      () => {
        throw new Error(PRIVATE);
      },
      () => FROM
    );
    expect(() => meter.recorder(CONTEXT)(true, { inputTokens: 1 })).not.toThrow();
  });
});
