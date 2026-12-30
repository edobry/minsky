// The benchmark stamps every trial with a hash of the runner's own files and compares results
// only between equal stamps. These tests pin down which files that hash reads, because the port
// adds files next to the Python and later removes the Python.
import { afterAll, describe, expect, test } from "bun:test";
import {
  addFiles,
  agentDirectory,
  evalsSource,
  makeTree,
  removeTree,
  RUNNER_EXPRESSION,
} from "./harness/fingerprint";
import { liveTest } from "./harness/live";
import {
  closeSharedOracles,
  liveRequested,
  type OracleTarget,
  sharedOracle,
} from "./harness/oracle";
import { decodeWire } from "./harness/wire";

const PROBE: OracleTarget = { module: "parity.probe", fn: "runner_digest", sysPath: ["agent"] };

async function runnerDigest(directory: string): Promise<string> {
  const reply = await (await sharedOracle()).call(PROBE, [directory]);
  if (!reply.outcome.ok) throw new Error(`the probe raised ${reply.outcome.error.type}`);
  return String(decodeWire(reply.outcome.value));
}

if (liveRequested()) afterAll(closeSharedOracles);

describe("the runner digest of the harness fingerprint", () => {
  test("client.py still picks its files with the expression the probe quotes", () => {
    // If this fails, freeze() changed what it hashes: update parity/probe.py to quote the new
    // expression, then re-check the statements below and docs/evals-typescript-port.md.
    expect(evalsSource("agent/client.py")).toContain(`runner=${RUNNER_EXPRESSION}`);
    expect(evalsSource("parity/probe.py")).toContain(`return ${RUNNER_EXPRESSION}`);
  });

  liveTest(
    "reads the Python files directly in the directory and local.sb, nothing else",
    async () => {
      const root = makeTree({ "agent/client.py": "a = 1\n", "agent/local.sb": "(version 1)\n" });
      try {
        const agent = `${root}/agent`;
        const before = await runnerDigest(agent);

        // Where the harness lives, and where a port may put its files.
        addFiles(root, {
          "parity/oracle.py": "x = 1\n",
          "agent/client.ts": "export const a = 1;\n",
          "agent/client.test.ts": "export {};\n",
          "agent/comparison/run.py": "y = 1\n",
          "agent/notes.md": "text\n",
        });
        expect(await runnerDigest(agent)).toBe(before);

        // What does change it: a Python file directly in the directory, added or edited.
        addFiles(root, { "agent/extra.py": "z = 1\n" });
        const withExtra = await runnerDigest(agent);
        expect(withExtra).not.toBe(before);
        addFiles(root, { "agent/client.py": "a = 2\n" });
        expect(await runnerDigest(agent)).not.toBe(withExtra);
        addFiles(root, { "agent/local.sb": "(version 2)\n" });
        expect(await runnerDigest(agent)).not.toBe(withExtra);
      } finally {
        removeTree(root);
      }
    }
  );

  liveTest("is a 64-digit hash for the benchmark's own directory", async () => {
    expect(await runnerDigest(agentDirectory())).toMatch(/^[0-9a-f]{64}$/);
  });
});
