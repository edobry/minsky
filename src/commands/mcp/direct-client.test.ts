/**
 * Argument-marshalling tests for `minsky mcp call --arg key=value` (mt#4459).
 *
 * The originating defect: `arg.split("=", 2)` reads like Python's
 * `str.split(sep, maxsplit)` (which caps the number of SPLITS and keeps the
 * remainder) but JavaScript's `String.prototype.split` caps the LENGTH OF THE
 * RESULT ARRAY and DISCARDS the rest. So any value containing a further `=`
 * was silently truncated at the second one and written as a success.
 */
import { describe, expect, test } from "bun:test";
import { isolatedMinsky } from "../../utils/test-utils/isolated-environment";
import {
  applyLocalCliSelection,
  HONOR_LOCAL_CLI_SELECTION_ENV,
  resetLocalCliSelectionStateForTests,
} from "@minsky/domain/configuration/local-cli-selection";
import { loadEnvironmentConfiguration } from "@minsky/domain/configuration/sources/environment";
import { resolvePostgresTlsConnection } from "@minsky/domain/persistence/postgres-tls";
import { callMcpToolDirectly, parseToolArgs } from "./direct-client";

const minsky = isolatedMinsky();

describe("parseToolArgs", () => {
  test("splits on the FIRST separator only and preserves the remainder", () => {
    // The regression: this returned { content: "a" } before mt#4459.
    expect(parseToolArgs(["content=a=b=c"])).toEqual({ content: "a=b=c" });
  });

  test("preserves a realistic payload containing separators, newlines and quotes", () => {
    const value = ["line one --arg 'key=value'", 'line "two" with an = sign', ""].join("\n");
    const parsed = parseToolArgs([`content=${value}`]);
    expect(parsed.content).toBe(value);
  });

  test("handles the ordinary single-separator case", () => {
    expect(parseToolArgs(["taskId=mt#4459"])).toEqual({ taskId: "mt#4459" });
  });

  test("accepts multiple pairs and keeps each value whole", () => {
    expect(parseToolArgs(["a=1=2", "b=plain"])).toEqual({ a: "1=2", b: "plain" });
  });

  test("keeps an empty value rather than dropping the key", () => {
    expect(parseToolArgs(["content="])).toEqual({ content: "" });
  });

  // Fails closed rather than skipping: a dropped argument is the same silent-success
  // failure mode as the truncation this function exists to fix.
  test("throws, naming the argument, when there is no separator", () => {
    expect(() => parseToolArgs(["noseparator"])).toThrow(/Malformed --arg 'noseparator'/);
  });

  test("throws, naming the argument, when the parameter name is empty", () => {
    expect(() => parseToolArgs(["=orphan"])).toThrow(/Malformed --arg '=orphan'/);
  });

  test("reports the offending entry even when earlier entries are well formed", () => {
    expect(() => parseToolArgs(["good=1", "bad"])).toThrow(/Malformed --arg 'bad'/);
  });
});

/**
 * End-to-end round trip through the real `minsky mcp call` path (mt#4459 acceptance test).
 *
 * Unit-testing `parseToolArgs` proves the parser; it does not prove that a value survives
 * the whole client path into the tool's arguments. This spawns the actual CLI against
 * `debug_echo` — a read-only tool that reflects its input back — and asserts byte equality
 * on a payload carrying two separators, a newline and both quote characters.
 */
describe("mcp call --arg round trip", () => {
  const PAYLOAD = ["alpha=beta=gamma", "second \"line\" with 'quotes'", "trailing"].join("\n");

  test("a value with separators, newlines and quotes reaches the tool intact", () => {
    // The command starts a server of its own, which inherits the isolated environment. The log mode
    // that tests/setup.ts sets would mix JSON log lines into the answer.
    const { stdout, stderr } = minsky.run(
      ["mcp", "call", "debug_echo", "--timeout", "90", "--arg", `message=${PAYLOAD}`],
      { env: { MINSKY_LOG_MODE: undefined }, timeout: 110_000 }
    );

    // Surface the child's stderr on failure — a bare "no match" here is otherwise
    // indistinguishable from the server failing to start.
    const jsonStart = stdout.indexOf("{");
    expect(
      jsonStart,
      `no JSON in stdout.\nstdout:\n${stdout}\nstderr:\n${stderr}`
    ).toBeGreaterThanOrEqual(0);

    const envelope = JSON.parse(stdout.slice(jsonStart));
    const inner = JSON.parse(envelope.content[0].text);
    expect(inner.echo.message).toBe(PAYLOAD);
  }, 120_000);
});

describe("mcp call child database selection", () => {
  test("the spawned stdio child uses the CLI selection over a conflicting user URL", async () => {
    const repo = "/work/checkout";
    // Exercise the real request up to process creation, then run the child's actual
    // selection and TLS checks against a private in-memory home. No server or socket.
    const reached = new Error("stdio bootstrap observed");
    const capture: { argv?: string[]; marker?: string } = {};
    await expect(
      callMcpToolDirectly("debug_echo", [], { repo, timeout: 5000 }, (_command, argv, options) => {
        capture.argv = argv.slice(-4);
        capture.marker = options.env[HONOR_LOCAL_CLI_SELECTION_ENV];
        throw reached;
      })
    ).rejects.toBe(reached);
    expect(capture.argv).toEqual(["mcp", "start", "--repo", repo]);

    const home = "/home/worker";
    const tlsDir = `${home}/tls`;
    const passwordFile = `${home}/password`;
    const selection = {
      version: 1,
      mode: "cli",
      port: 5433,
      database: "minsky",
      tlsDir,
      passwordFile,
    };
    const pem = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    const files = new Map([
      [`${home}/.local/state/minsky/local-cli.json`, JSON.stringify(selection)],
      [passwordFile, "synthetic-only"],
      ...["ca.crt", "tls.crt", "tls.key"].map((name): [string, string] => [
        `${tlsDir}/${name}`,
        pem,
      ]),
    ]);
    const env = { HOME: home, [HONOR_LOCAL_CLI_SELECTION_ENV]: capture.marker };
    const readFile = (p: string) => files.get(p) ?? "";
    try {
      const selected = applyLocalCliSelection({
        env,
        argv: capture.argv ?? [],
        configurationInitialized: false,
        uid: 1000,
        stat: (p) => ({
          uid: 1000,
          mode: files.has(p) ? 0o600 : 0o700,
          isFile: files.has(p),
          isDirectory: !files.has(p),
          isSymlink: false,
        }),
        readFile,
      });
      expect(selected.status).toBe("applied");
      expect(env[HONOR_LOCAL_CLI_SELECTION_ENV]).toBeUndefined();
      const user = "postgresql://minsky_mcp@127.0.0.1:5433/minsky";
      const dsn = loadEnvironmentConfiguration(env).persistence?.postgres?.connectionString ?? user;
      const tls = { env, readFile, isDirectory: (p: string) => p === tlsDir };
      const connection = resolvePostgresTlsConnection(dsn, tls);
      expect(connection?.username).toBe("minsky_cli");
      expect(connection?.ssl.servername).toBe("localhost");
      expect(connection?.ssl.rejectUnauthorized).toBe(true);
      expect(() => resolvePostgresTlsConnection(user, tls)).toThrow(/exactly one query parameter/);
      expect(() => resolvePostgresTlsConnection(`${dsn}&application_name=extra`, tls)).toThrow(
        /exactly one query parameter/
      );
    } finally {
      resetLocalCliSelectionStateForTests();
    }
  });
});
