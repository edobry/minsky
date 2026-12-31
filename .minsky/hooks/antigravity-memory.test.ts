import { describe, expect, test } from "bun:test";
import { memoriesFor } from "./antigravity-memory";
import type { LogEntry, MemoryHookDeps } from "./memory-search";

const QUESTION = "How do the rules tied to a file reach an agent in a workspace?";

const found = {
  results: [
    {
      record: {
        id: "00000000-0000-0000-0000-000000000001",
        type: "project",
        name: "rules_arrive_with_files",
        description: "Where the rules come from.",
        content: "They come with the answer of the file tool.",
      },
      score: 0.4,
    },
  ],
  backend: "embeddings",
  degraded: false,
};

/** The lookup with a search program that ends as given. */
async function lookup(prompt: string, ending: { stdout?: string; exitCode?: number | null }) {
  const calls: { cmd: string[]; timeout?: number }[] = [];
  const logged: LogEntry[] = [];
  const sent: unknown[] = [];
  const deps: MemoryHookDeps = {
    spawn: (cmd, { timeout }) => {
      calls.push({ cmd, timeout });
      const { stdout = "", exitCode = 0 } = ending;
      return {
        exitCode,
        stdout: Buffer.from(stdout),
        stderr: Buffer.from(""),
        ...(exitCode === null ? { signalCode: "SIGTERM" } : {}),
      } as ReturnType<NonNullable<MemoryHookDeps["spawn"]>>;
    },
    write: (entry) => void logged.push(entry),
    emit: async (event) => void sent.push(event),
  };
  const told: string[] = [];
  const text = await memoriesFor(
    { hook_event_name: "UserPromptSubmit", session_id: "main", cwd: "/work", prompt },
    (line) => told.push(line),
    deps
  );
  return { text, calls, logged, sent, told };
}

describe("the memories that match a message", () => {
  test("are those of Claude Code's lookup, within four seconds", async () => {
    const { text, calls } = await lookup(QUESTION, { stdout: JSON.stringify(found) });
    expect(text).toContain("rules_arrive_with_files");
    expect(text).toContain("They come with the answer of the file tool.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd.join(" ")).toContain("memory search -");
    expect(calls[0]?.timeout).toBe(4_000);
  });

  test("a short message is not looked up", async () => {
    const { text, calls, told } = await lookup("go on", { stdout: JSON.stringify(found) });
    expect(text).toBeUndefined();
    expect(told).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test.each([
    ["the search fails", { exitCode: 1 }, ["memory lookup: cli-exit"]],
    ["the search runs out of time", { exitCode: null }, ["memory lookup: timeout"]],
    ["the search says nonsense", { stdout: "oops" }, ["memory lookup: unparseable output"]],
    [
      "the search is unavailable",
      { stdout: JSON.stringify({ ...found, degraded: true }) },
      ["memory lookup: degraded"],
    ],
    ["nothing matches", { stdout: JSON.stringify({ ...found, results: [] }) }, []],
  ])("nothing is added when %s, and a fault is told", async (_name, ending, faults) => {
    const { text, logged, told } = await lookup(QUESTION, ending);
    expect(text).toBeUndefined();
    expect(logged.map((entry) => entry.skipped)).toEqual([true]);
    expect(told).toEqual(faults);
  });

  test("the chat does not wait for measurements to be sent", async () => {
    const { logged, sent } = await lookup(QUESTION, { stdout: JSON.stringify(found) });
    expect(logged).toHaveLength(1);
    expect(sent).toEqual([]);
  });
});
