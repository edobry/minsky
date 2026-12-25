#!/usr/bin/env bun
/** Offline only. One recorder per attempt, bound to its repository and immutable head. */
import { Octokit } from "@octokit/rest";
import { normalizeContentPath, readFileAtRef } from "../src/github-client";
import type { ReviewerToolContext } from "../src/tools";

type Read = ReviewerToolContext["readFile"];
const bucket = () => ({ count: 0, ms: 0 });

function intervalUnion(intervals: readonly [number, number][]): number {
  let end = -Infinity;
  let total = 0;
  for (const [from, to] of [...intervals].sort(([a], [b]) => a - b)) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

/** Always forward the call. Retain only normalized paths and timing, never file data. */
export function measureAttempt(fetchFile: Read, now = () => performance.now()) {
  const seen = new Set<string>();
  const active = new Map<string, number>();
  const repeats: [number, number][] = [];
  const counts = {
    first: bucket(),
    repeat: bucket(),
    concurrent: bucket(),
    partial: bucket(),
    binary: bucket(),
    missing: bucket(),
    failed: bucket(),
    cancelled: bucket(),
  };
  let calls = 0;
  let pending = 0;
  let overlappingStarts = 0;
  const readFile: Read = async (path, signal) => {
    const key = normalizeContentPath(path);
    const inFlight = active.get(key) ?? 0;
    const prior = seen.has(key);
    if (inFlight) overlappingStarts++;
    active.set(key, inFlight + 1);
    pending++;
    calls++;
    let outcome: keyof typeof counts = "failed";
    const start = now();
    try {
      const result = await fetchFile(path, signal);
      if (signal?.aborted) outcome = "cancelled";
      else if (!result) outcome = "missing";
      else if (result.kind === "binary") outcome = "binary";
      else if (result.truncated) outcome = "partial";
      else {
        // The first success can come from a later call. Only a success already available
        // at admission can make a non-overlapping fetch a repeat.
        if (!seen.has(key)) outcome = "first";
        else outcome = prior && !inFlight ? "repeat" : "concurrent";
        seen.add(key);
      }
      return result;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        outcome = "cancelled";
      }
      throw error;
    } finally {
      const end = now();
      pending--;
      const remaining = (active.get(key) ?? 1) - 1;
      if (remaining) active.set(key, remaining);
      else active.delete(key);
      counts[outcome].count++;
      counts[outcome].ms += end - start;
      if (outcome === "repeat") repeats.push([start, end]);
    }
  };
  return {
    readFile,
    // The union bounds observed repeat wait, not the improvement under any particular design.
    report: () => ({
      calls,
      pending,
      overlappingStarts,
      ...structuredClone(counts),
      repeatUnionMs: intervalUnion(repeats),
    }),
  };
}

/** Local client and decoder overhead only. Prepare all fixture bytes before starting the clock. */
export async function offlineExample(now?: () => number) {
  const text = `${"α - sample\n".repeat(120000)}last-line`;
  const bytes = Buffer.from(text);
  const sha = "e".repeat(40);
  const data = { type: "file", encoding: "none", content: "", size: bytes.length, sha };
  const blob = { encoding: "base64", content: bytes.toString("base64"), size: bytes.length, sha };
  let blobReads = 0;
  const contentsJson = JSON.stringify(data);
  const blobJson = JSON.stringify(blob);
  const headers = { "content-type": "application/json" };
  const client = new Octokit({
    baseUrl: "https://fixture.invalid",
    request: {
      fetch: async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname === "/repos/owner/repo/contents/sample.txt") {
          return new Response(contentsJson, { headers });
        }
        if (pathname === `/repos/owner/repo/git/blobs/${sha}`) {
          blobReads++;
          return new Response(blobJson, { headers });
        }
        throw new Error("Unexpected fixture request");
      },
    },
  });
  const attempt = measureAttempt(
    (path, signal) => readFileAtRef(client, "owner", "repo", path, sha, undefined, signal),
    now
  );
  for (const path of ["sample.txt", "./sample.txt"]) {
    const result = await attempt.readFile(path);
    if (result?.kind !== "text" || result.content !== text || result.truncated) {
      throw new Error("Incomplete fixture read");
    }
  }
  return {
    source: "offline-blob-fixture",
    bytes: bytes.length,
    blobReads,
    measurement: attempt.report(),
    productionSavingsMs: null,
  };
}

if (import.meta.main) console.log(JSON.stringify(await offlineExample()));
