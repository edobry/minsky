import { afterAll, expect, test } from "bun:test";
import { fetchClaudeReading, fetchCodexReading } from "./conductor-claude";
import { parseAssessment } from "./conductor";

const minute = 60_000;
const at = Date.UTC(2026, 5, 3, 12, 8);
const resetAt = at + 72 * 60 * minute;
const valid = { lastInferenceAt: at - 2 * minute, resetAt };

function assessment(usedPercent: number) {
  return {
    kind: "assessment",
    provider: "anthropic",
    assessedAt: at,
    collection: { status: "collected" },
    observations: [
      {
        allowance: { limitId: "claude", scope: "all", durationMinutes: 10080 },
        observedAt: at - 7 * minute,
        expiresAt: at + minute,
        resetAt,
        freshness: "fresh",
        availability: "answered",
        applicability: "applies",
        reported: true,
        headroomPercent: 100 - usedPercent,
        usedPercent,
        demandPercentPoints: null,
        gaps: [],
      },
    ],
  };
}
const reply = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;

// An immediate fake response does not consume the request's abort timer.
const read = (body: unknown) => fetchClaudeReading(reply(body), undefined, 1);
afterAll(() => Bun.sleep(2));

test.each([0, 0.005, 0.3, 1, 100])("a confirmed response does not change %s used", async (used) => {
  const reading = { ...assessment(used), workerActivity: valid };
  const value = await read({ status: "ok", reading });
  expect(value).toMatchObject({ status: "ok", workerActivity: valid });
  if (value.status !== "ok") throw new Error("missing assessment");
  const [row] = parseAssessment(value.text, at).rows;
  expect(value.text).not.toContain("workerActivity");
  expect(row?.left).toBe(100 - used);
  expect(row?.observedAt).toBe(at - 7 * minute);
  expect(row?.resetAt).toBe(resetAt);
});

test.each([
  ["absent", undefined],
  ["unavailable", null],
  ["missing timestamp", { resetAt }],
  ["not a timestamp", { ...valid, lastInferenceAt: "9" }],
  ["negative", { ...valid, lastInferenceAt: -3 }],
  ["invalid event time", { ...valid, lastInferenceAt: Number.MAX_SAFE_INTEGER }],
  ["wrong order", { ...valid, lastInferenceAt: resetAt }],
  ["fraction", { ...valid, lastInferenceAt: 0.5 }],
  ["invalid date", { ...valid, resetAt: Number.MAX_SAFE_INTEGER }],
  ["extra data", { ...valid, account: "invented" }],
] as const)("omit %s activity while preserving the Claude sample", async (_, workerActivity) => {
  const value = await read({
    status: "ok",
    workerActivity: valid,
    reading: { ...assessment(0.3), workerActivity },
  });
  expect(value).not.toHaveProperty("workerActivity");
  if (value.status !== "ok") throw new Error("lost assessment");
  expect(parseAssessment(value.text, at).rows[0]?.left).toBe(99.7);
  expect(value.text).not.toContain("invented");
});

test("another provider or an unavailable reading cannot attest to Claude work", async () => {
  const reading = { ...assessment(0), provider: "openai", workerActivity: valid };
  const codex = await fetchCodexReading(reply({ status: "ok", reading }), undefined, 1);
  expect(codex).not.toHaveProperty("workerActivity");
  if (codex.status === "ok") expect(codex.text).not.toContain("workerActivity");
  const wrongSource = await read({ status: "ok", reading });
  expect(wrongSource).not.toHaveProperty("workerActivity");
  const unavailable = await read({ status: "unavailable", reading });
  expect(unavailable).not.toHaveProperty("workerActivity");
});
