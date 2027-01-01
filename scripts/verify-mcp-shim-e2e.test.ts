import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/mcp/shim/main";
import { assertHooklessProcessOnlyMeta, shimChildArgs } from "./verify-mcp-shim-e2e";

test("the shim child disables dotenv before Bun loads the CLI entry point", () => {
  // Bun can reload a conversation ID from the checkout after the parent removed it.
  const args = shimChildArgs("http://127.0.0.1:12345/mcp", "/fixture/private");
  const entry = args.findIndex((arg) => arg.endsWith("cli-entry.ts"));
  expect(entry).toBeGreaterThan(0);
  expect(args.slice(0, entry)).toContain("--no-env-file");
});

test("the mock shim ignores an inherited token path even with an isolated home", () => {
  // Exercise the same parser as the child without reading any file.
  const url = "http://127.0.0.1:12345/mcp";
  const args = shimChildArgs(url, "/fixture/private");
  const options = parseArgs(args.slice(args.indexOf("shim") + 1), {
    MINSKY_LOCAL_MCP_TOKEN_PATH: "/fixture/ambient",
  });
  expect(options.url).toBe(url);
  expect(options.tokenPath).toBe("/fixture/private/absent-token");
});

const PROCESS_AGENT_ID_META_KEY = "io.minsky/process_agent_id";
const LOWERCASE_HEX_FAILURE = "16 lowercase hex";
const VALID = { [PROCESS_AGENT_ID_META_KEY]: "unknown:hash:7abb3bae42d7e74d" };

describe("assertHooklessProcessOnlyMeta", () => {
  test("accepts exactly the process key with unknown:hash and 16 lowercase hex", () => {
    expect(assertHooklessProcessOnlyMeta(VALID)).toBeNull();
  });

  test("rejects missing metadata", () => {
    expect(assertHooklessProcessOnlyMeta(null)).toContain("missing _meta");
    expect(assertHooklessProcessOnlyMeta(undefined)).toContain("missing _meta");
  });

  test("rejects malformed metadata", () => {
    expect(assertHooklessProcessOnlyMeta("unknown:hash:7abb3bae42d7e74d")).toContain("malformed");
    expect(assertHooklessProcessOnlyMeta([])).toContain("malformed");
  });

  test("rejects a declared conversation identity", () => {
    expect(
      assertHooklessProcessOnlyMeta({
        ...VALID,
        "io.minsky/agent_id": "com.anthropic.claude-code:conv:e2e0f1d2-3c4b-4a5d-9e8f-0123456789ab",
      })
    ).toContain("expected exactly");
  });

  test("rejects baggage", () => {
    expect(
      assertHooklessProcessOnlyMeta({
        ...VALID,
        baggage: "gen_ai.conversation.id=e2e0f1d2-3c4b-4a5d-9e8f-0123456789ab",
      })
    ).toContain("expected exactly");
  });

  test("rejects extra fields", () => {
    expect(assertHooklessProcessOnlyMeta({ ...VALID, extra: true })).toContain("expected exactly");
  });

  test("rejects a malformed process id", () => {
    expect(
      assertHooklessProcessOnlyMeta({
        [PROCESS_AGENT_ID_META_KEY]: "unknown:hash:7ABB3BAE42D7E74D",
      })
    ).toContain(LOWERCASE_HEX_FAILURE);
    expect(
      assertHooklessProcessOnlyMeta({ [PROCESS_AGENT_ID_META_KEY]: "unknown:hash:7abb3bae42d7e74" })
    ).toContain(LOWERCASE_HEX_FAILURE);
    expect(
      assertHooklessProcessOnlyMeta({
        [PROCESS_AGENT_ID_META_KEY]: "com.anthropic.claude-code:proc:7abb3bae42d7e74d",
      })
    ).toContain(LOWERCASE_HEX_FAILURE);
  });
});
