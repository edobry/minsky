import { describe, expect, test } from "bun:test";

import { TAILSCALE_PROGRAMS, type TailscaleAnswer } from "./relays";
import { whoIs, WHOIS_CALL_LIMIT_MS } from "./whois";

const answer = (body: unknown): TailscaleAnswer => ({
  exitCode: 0,
  stdout: typeof body === "string" ? body : JSON.stringify(body),
  timedOut: false,
});
const missing: TailscaleAnswer = { exitCode: 127, stdout: "", timedOut: false };
const silent: TailscaleAnswer = { exitCode: 1, stdout: "", timedOut: true };

const ADDRESS = "100.64.0.7";
const NAME = "claude-cloud-ab12";
const NODE = { Node: { ComputedName: NAME, Tags: ["tag:worker"] } };

/** Answers per program, in the order of the calls. */
function client(answers: TailscaleAnswer[]) {
  const calls: { command: string[]; timeoutMs: number }[] = [];
  const run = async (command: string[], timeoutMs: number) => {
    calls.push({ command, timeoutMs });
    return answers[calls.length - 1] ?? missing;
  };
  return { calls, run };
}

describe("whoIs", () => {
  test("asks about the address and returns the node's name and tags", async () => {
    const { calls, run } = client([answer(NODE)]);

    expect(await whoIs(ADDRESS, run)).toEqual({
      name: NAME,
      tags: ["tag:worker"],
    });
    expect(calls).toEqual([
      {
        command: [TAILSCALE_PROGRAMS[0], "whois", "--json", ADDRESS],
        timeoutMs: WHOIS_CALL_LIMIT_MS,
      },
    ]);
  });

  test("a node without tags has none", async () => {
    const { run } = client([answer({ Node: { ComputedName: "laptop" } })]);

    expect(await whoIs("fd7a:115c:a1e0::1", run)).toEqual({ name: "laptop", tags: [] });
  });

  test("tries the next program when one is not there", async () => {
    const { calls, run } = client([missing, answer(NODE)]);

    expect((await whoIs(ADDRESS, run))?.name).toBe(NAME);
    expect(calls[1]?.command[0]).toBe(TAILSCALE_PROGRAMS[1]);
  });

  test("an unknown address is nobody", async () => {
    const { calls, run } = client([]);

    expect(await whoIs(ADDRESS, run)).toBeNull();
    expect(calls).toHaveLength(TAILSCALE_PROGRAMS.length);
  });

  test("a client that does not answer in time is not asked again", async () => {
    const { calls, run } = client([silent]);

    expect(await whoIs(ADDRESS, run)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test.each([["no JSON"], [{}], [{ Node: {} }], [{ Node: { ComputedName: "" } }], [null]])(
    "an unclear answer is nobody: %p",
    async (body) => {
      const { run } = client([answer(body)]);

      expect(await whoIs(ADDRESS, run)).toBeNull();
    }
  );

  test.each([["--help"], ["-h"], [""], ["example.com"], ["100.64.0.7 --json"], ["100.64.0.7:80"]])(
    "a text that is no address reaches no program: %p",
    async (text) => {
      const { calls, run } = client([answer(NODE)]);

      expect(await whoIs(text, run)).toBeNull();
      expect(calls).toHaveLength(0);
    }
  );
});
