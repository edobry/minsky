/**
 * A script that starts a Minsky service must not reach the database this machine is configured for
 * (mt#5971).
 *
 * The configured database here is a decoy: a local port that counts connections. The control shows
 * that a server started with the same environment, but without `createIsolatedServices`, does
 * connect to it.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real process finds in its home
   folder and environment; a fake fs cannot show that */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MINSKY_CLI, writeDecoyConfig } from "../../src/utils/test-utils/isolated-services";

const REPO = join(import.meta.dir, "..", "..");
const TIMEOUT_MS = 60_000;

let connections = 0;
const decoyDatabase = createServer((socket) => {
  connections++;
  socket.destroy();
});
let home = "";
let env: Record<string, string> = {};

beforeAll(async () => {
  await new Promise<void>((done) => decoyDatabase.listen(0, "127.0.0.1", done));
  const url = `postgresql://decoy@127.0.0.1:${(decoyDatabase.address() as AddressInfo).port}/decoy`;
  home = mkdtempSync(join(tmpdir(), "minsky-decoy-"));
  const configHome = join(home, ".config");
  writeDecoyConfig(configHome, url);
  env = {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: join(home, ".local", "state"),
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_URL: url,
  };
});

afterAll(() => {
  decoyDatabase.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a service that a script starts", () => {
  test(
    "does not reach the configured database",
    async () => {
      connections = 0;
      const script = Bun.spawn(["bun", "scripts/verify-mcp-hidden-params.ts"], {
        cwd: REPO,
        env,
        stdout: "pipe",
        stderr: "ignore",
      });
      const output = await new Response(script.stdout).text();

      expect(await script.exited, output).toBe(0);
      expect(output).toContain("PASS");
      expect(connections).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "would reach it without the helper",
    async () => {
      connections = 0;
      // eslint-disable-next-line custom/require-isolated-service-start -- the control; `env` names the decoy
      const server = Bun.spawn(["bun", MINSKY_CLI, "mcp", "start"], {
        cwd: home,
        env,
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      });
      const deadline = performance.now() + TIMEOUT_MS / 2;
      while (connections === 0 && performance.now() < deadline) await Bun.sleep(50);
      server.kill("SIGKILL");
      await server.exited;

      expect(connections).toBeGreaterThan(0);
    },
    TIMEOUT_MS
  );
});
