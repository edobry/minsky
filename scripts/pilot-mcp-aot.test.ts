import { expect, test } from "bun:test";
import { summarize, parseUsage } from "./pilot-mcp-aot";

test("uses nearest ranks and wall time for a mixed request stream", () => {
  const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
  expect(summarize(samples, 2000)).toEqual({ rps: 50, p50: 50, p95: 95, p99: 99 });
  expect(() => summarize([], 20)).toThrow();
});

test("decodes macOS cumulative CPU time and resident KiB", () => {
  expect(parseUsage("  1:02.34  2048\n")).toEqual({ cpuMs: 62340, rssMiB: 2 });
  expect(() => parseUsage("")).toThrow();
});
