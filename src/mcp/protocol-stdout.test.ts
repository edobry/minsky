/**
 * Over stdio, stdout carries protocol messages and nothing else.
 *
 * Both groups read the real streams of a child process: the switch is made for a whole process, so
 * inside the test process it would swallow the test runner's own output.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startsToolServer } from "./protocol-stdout";
import { isolatedMinsky } from "../utils/test-utils/isolated-environment";

const HERE = import.meta.dir;
const LIMIT_MS = 30_000;

describe("a process whose stdout is reserved", () => {
  /** Every method of `console` that Bun 1.5 prints to stdout, and the other ways to get there. */
  const PROGRAM = `
    import { releaseStdout, reserveStdoutForProtocol } from ${JSON.stringify(join(HERE, "protocol-stdout.ts"))};
    import { log } from ${JSON.stringify(join(HERE, "../../packages/shared/src/logger.ts"))};
    const wire = reserveStdoutForProtocol();
    for (const name of ["log", "info", "debug", "dir", "dirxml", "count", "group", "trace"]) {
      console[name]("text-" + name);
    }
    console.table([{ column: "text-table" }]);
    console.write("text-write\\n");
    process.stdout.write("text-stdout\\n");
    log.cli("text-logger");
    Bun.spawnSync(["echo", "text-child"]);
    await new Promise((done) => wire.write('{"message":1}\\n', done));
    await new Promise((done) => reserveStdoutForProtocol().write('{"message":2}\\n', done));
    releaseStdout();
    console.log("back-console");
    process.stdout.write("back-stdout\\n");
  `;

  test("prints everything to stderr and only the transport's writes to stdout", async () => {
    const child = Bun.spawn(["bun", "-e", PROGRAM], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited).toBe(0);
    expect(stdout).toBe('{"message":1}\n{"message":2}\nback-console\nback-stdout\n');
    const expected = ["log", "info", "debug", "dir", "dirxml", "count", "group", "trace"];
    for (const name of [...expected, "table", "write", "stdout", "logger"]) {
      expect(stderr).toContain(`text-${name}`);
    }
  });
});

test.each([
  [["mcp", "start"], true],
  [["--non-interactive", "mcp", "start", "--http"], true],
  [["mcp", "start", "--help"], false],
  [["mcp", "status"], false],
  [["cockpit", "start"], false],
])("%j starts a tool server: %p", (args, expected) => {
  expect(startsToolServer(["bun", "cli.ts", ...args])).toBe(expected);
});

describe("minsky mcp start over stdio", () => {
  const minsky = isolatedMinsky();

  test(
    "writes nothing but messages to stdout, from the start to the end",
    async () => {
      // Every log line that can go to stdout does, from the first one.
      const env = { MINSKY_LOG_MODE: "STRUCTURED", MINSKY_LOG_LEVEL: "debug" };
      const child = minsky.start(["mcp", "start"], { env });
      let stdout = "";
      let stderr = "";
      const answered = new Promise<void>((done) => {
        child.stdout?.on("data", (chunk) => {
          stdout += String(chunk);
          if (stdout.includes('"id":3')) done();
        });
      });
      child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
      const ended = new Promise<number | null>((done) => child.on("close", done));

      const send = (message: object) =>
        child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      const clientInfo = { name: "stdout-test", version: "1" };
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
      });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list" });
      send({
        id: 3,
        method: "tools/call",
        params: { name: "debug_echo", arguments: { message: "hello" } },
      });
      await Promise.race([answered, ended]);
      child.stdin?.end();

      expect(await ended).toBe(0);
      const lines = stdout.split("\n").filter((line) => line !== "");
      const notMessages = lines.filter((line) => {
        try {
          return JSON.parse(line).jsonrpc !== "2.0";
        } catch {
          return true;
        }
      });
      expect(notMessages).toEqual([]);
      expect(stdout).not.toContain("\n\n");
      const ids = lines.map((line) => JSON.parse(line).id).filter((id) => id !== undefined);
      expect(ids.sort()).toEqual([1, 2, 3]);
      // The greeting is still there for a person who starts the server by hand.
      expect(stderr).toContain("Press Ctrl+C to stop");
      expect(stderr).toContain("Stopping Minsky MCP Server");
    },
    LIMIT_MS
  );

  test(
    "ends when the client no longer reads",
    async () => {
      const child = minsky.start(["mcp", "start"]);
      const ended = new Promise<number | null>((done) => child.on("close", done));
      child.stderr?.resume();
      child.stdout?.destroy();
      child.stdin?.on("error", () => undefined);
      const params = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "gone", version: "1" },
      };
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params })}\n`
      );
      expect(await ended).toBe(0);
    },
    LIMIT_MS
  );
});
