/**
 * mt#7061: `session_tailnet_key` asked of a real server.
 *
 * The join message has to be the answer's first block, and no log line may hold the key.
 */
import { describe, expect, test } from "bun:test";
import { readCloudMessage } from "@minsky/domain/session/cloud/join-message";
import { ANSWER_PREFIX, FIXTURE_KEY, STALE } from "./tailnet-key-tool.fixture";

const FIXTURE = new URL("tailnet-key-tool.fixture.ts", import.meta.url).pathname;

describe("session_tailnet_key through the server", () => {
  // mt#7137: a stale server refused the call, and the cloud machine stayed unconnected.
  test.each([
    ["a current server", []],
    ["a stale server", [STALE]],
  ])(
    "%s answers with the message as the first block and logs no key",
    async (_name, args) => {
      const child = Bun.spawn([process.execPath, FIXTURE, ...args], {
        env: { ...process.env, LOGLEVEL: "debug" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      const lines = `${out}\n${err}`.split("\n").filter(Boolean);
      const answers = lines.filter((line) => line.startsWith(ANSWER_PREFIX));
      const logged = lines.filter((line) => !line.startsWith(ANSWER_PREFIX));

      expect(code).toBe(0);
      expect(answers).toHaveLength(1);
      const text = JSON.parse(answers[0]?.slice(ANSWER_PREFIX.length) ?? '""') as string;
      expect(readCloudMessage(text)).toMatchObject({ kind: "join", key: FIXTURE_KEY });
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.filter((line) => line.includes(FIXTURE_KEY))).toEqual([]);
    },
    90_000
  );
});
