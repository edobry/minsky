/**
 * What the Reviewer says at a start without a Minsky server to call (mt#6129).
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { loadConfig } from "./config";

const base: Record<string, string> = {
  REVIEWER_PROVIDER: "anthropic",
  REVIEWER_ANTHROPIC_AUTH: "subscription",
  MINSKY_REVIEWER_APP_ID: "1",
  MINSKY_REVIEWER_PRIVATE_KEY: "test-key",
  MINSKY_REVIEWER_INSTALLATION_ID: "2",
  MINSKY_REVIEWER_WEBHOOK_SECRET: "test-secret",
};
const touched = [...Object.keys(base), "MINSKY_MCP_URL", "MINSKY_MCP_AUTH_TOKEN"];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of touched) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  Object.assign(process.env, base);
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Everything that `loadConfig` writes to the log. */
function logsOfLoadConfig(): string {
  const written: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    written.push(String(chunk));
    return true;
  };
  try {
    loadConfig();
  } finally {
    process.stdout.write = originalWrite;
  }
  return written.join("");
}

describe("a start without MINSKY_MCP_URL", () => {
  test("names what is not sent, and does not say the task specification is missing", () => {
    const logs = logsOfLoadConfig();
    expect(logs).toContain("pr.review_posted");
    expect(logs).not.toContain("task-spec fetch");
    expect(logs).not.toContain("tier resolution");
  });

  test("says nothing when the address and the token are set", () => {
    process.env["MINSKY_MCP_URL"] = "http://127.0.0.1:9/mcp";
    process.env["MINSKY_MCP_AUTH_TOKEN"] = "synthetic";
    expect(logsOfLoadConfig()).not.toContain("MINSKY_MCP_URL");
  });
});
