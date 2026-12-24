import { describe, expect, test } from "bun:test";
import type { ToolHookInput } from "./types";
import {
  GUARD_NAME,
  PROTECT_COMMAND,
  createdRepository,
  run,
} from "./new-repository-branch-protection";

const CREATE_TOOL = "mcp__github__create_repository";
const REPO = "edobry/Minsky-Infra";
const REPO_URL = `https://github.com/${REPO}`;
const BASH = "Bash";

function call(
  toolName: string,
  toolInput: Record<string, unknown>,
  response?: unknown
): ToolHookInput {
  return {
    tool_name: toolName,
    tool_input: toolInput,
    ...(response === undefined ? {} : { tool_response: response }),
    session_id: "conversation-1",
  } as ToolHookInput;
}

function bash(command: string, stdout?: string): ToolHookInput {
  return call(BASH, { command }, stdout === undefined ? undefined : { stdout, stderr: "" });
}

function told(input: ToolHookInput): string {
  const text = run(input, { env: {} });
  if (text === null) throw new Error("expected an advisory");
  return text;
}

describe("a repository created through the GitHub MCP tool", () => {
  test("the agent is told the command, with the new repository's name in it", () => {
    const response = { id: 1, html_url: REPO_URL, url: "https://api.github.com/repos/x/y" };
    const text = told(call(CREATE_TOOL, { name: "Minsky-Infra", private: true }, response));
    expect(text).toContain(`${PROTECT_COMMAND} ${REPO}`);
    expect(text).toContain("--execute");
    expect(text).toContain("(private)");
    expect(text.startsWith(`[${GUARD_NAME}]`)).toBe(true);
  });

  test("the owner comes from the organization when the result names no address", () => {
    const input = call(CREATE_TOOL, { name: "site", organization: "acme" }, { id: 2 });
    expect(createdRepository(input)).toMatchObject({ name: "acme/site", ownerKnown: true });
  });

  test("an unknown owner is said to be unknown, not invented", () => {
    const text = told(call(CREATE_TOOL, { name: "site" }));
    expect(text).toContain(`${PROTECT_COMMAND} OWNER/site`);
    expect(text).toContain("in place of OWNER");
  });

  test("any server name for the same tool counts", () => {
    const input = call("mcp__work-github__create_repository", { name: "site" });
    expect(createdRepository(input)?.name).toBe("site");
  });

  test("a call that failed created nothing", () => {
    const failed = call(CREATE_TOOL, { name: "site" }, { isError: true, content: "422" });
    expect(run(failed, { env: {} })).toBeNull();
  });
});

describe("a repository created with gh", () => {
  test("the name is read from what gh printed", () => {
    const text = told(bash("gh repo create Minsky-Infra --private --source . --push", REPO_URL));
    expect(text).toContain(`${PROTECT_COMMAND} ${REPO}`);
    expect(text).toContain("(private)");
  });

  test("an owner/name argument is enough when no result is visible", () => {
    expect(createdRepository(bash(`gh repo create ${REPO} --public`))).toMatchObject({
      name: REPO,
      ownerKnown: true,
      isPrivate: false,
    });
  });

  test("an option's value is not taken for the name", () => {
    const input = bash('gh repo create --description "a site" site --public');
    expect(createdRepository(input)?.name).toBe("site");
  });

  test("through session_exec, with an environment assignment in front", () => {
    const response = { success: true, stdout: `${REPO_URL}\n`, exitCode: 0 };
    const input = call(
      "mcp__minsky__session_exec",
      { command: "GH_PROMPT_DISABLED=1 gh repo create Minsky-Infra --private" },
      response
    );
    expect(createdRepository(input)?.name).toBe(REPO);
  });

  test("a gh call whose result names no repository created nothing", () => {
    const refused = bash("gh repo create site --public", "GraphQL: Name already exists");
    expect(run(refused, { env: {} })).toBeNull();
  });

  test("commands that only mention it are silent", () => {
    for (const command of [
      "gh repo create --help",
      "echo gh repo create site",
      "gh repo view edobry/site",
      'grep -rn "gh repo create" docs',
      "ls",
    ]) {
      expect(run(bash(command), { env: {} })).toBeNull();
    }
  });
});

describe("what it leaves alone", () => {
  test("other tools", () => {
    expect(run(call("mcp__github__fork_repository", { name: "site" }), { env: {} })).toBeNull();
    expect(run(call("Read", { file_path: "/x" }), { env: {} })).toBeNull();
  });

  test("the override silences it", () => {
    const input = call(CREATE_TOOL, { name: "site" });
    expect(run(input, { env: { MINSKY_HOOK_OVERRIDE: GUARD_NAME } })).toBeNull();
    expect(run(input, { env: { MINSKY_HOOK_OVERRIDE: "all" } })).toBeNull();
  });

  test("the advisory names the cases in which not applying is right", () => {
    const text = told(call(CREATE_TOOL, { name: "site" }));
    expect(text).toContain("exits 3");
    expect(text).toContain("no commit yet");
  });
});
