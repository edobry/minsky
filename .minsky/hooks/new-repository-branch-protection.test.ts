import { describe, expect, test } from "bun:test";
import type { ToolHookInput } from "./types";
import {
  GUARD_NAME,
  PROTECT_COMMAND,
  createdRepositories,
  run,
} from "./new-repository-branch-protection";

const CREATE_TOOL = "mcp__github__create_repository";
const REPO = "edobry/Minsky-Infra";
const REPO_URL = `https://github.com/${REPO}`;
const BASH = "Bash";
const ACME_X = "acme/x";
const CREATE_ACME_X = `gh repo create ${ACME_X} --private`;
const CREATE_SITE = "gh repo create site --public";
const NAME_TAKEN = "GraphQL: Name already exists on this account (createRepository)";
const NOT_SHOWN = "does not show the new address";
const UNSURE_HEADER = `[${GUARD_NAME}] Your command creates a GitHub repository`;
/** What the harness passes when the command printed nothing. */
const SILENT = { stdout: "", stderr: "" };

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

function bash(command: string, response?: string | Record<string, unknown>): ToolHookInput {
  const result = typeof response === "string" ? { stdout: response, stderr: "" } : response;
  return call(BASH, { command }, result);
}

function told(input: ToolHookInput): string {
  const text = run(input, { env: {} });
  if (text === null) throw new Error("expected an advisory");
  return text;
}

function silent(input: ToolHookInput): boolean {
  return run(input, { env: {} }) === null;
}

describe("a repository created through the GitHub MCP tool", () => {
  test("the agent is told the command, with the new repository's name in it", () => {
    const response = { id: 1, html_url: REPO_URL, url: "https://api.github.com/repos/x/y" };
    const text = told(call(CREATE_TOOL, { name: "Minsky-Infra", private: true }, response));
    expect(text).toContain(`${PROTECT_COMMAND} ${REPO}`);
    expect(text).toContain("--execute");
    expect(text).toContain("(private)");
    expect(text.startsWith(`[${GUARD_NAME}] You created a GitHub repository`)).toBe(true);
  });

  test("the owner comes from the organization when the result names no address", () => {
    const input = call(CREATE_TOOL, { name: "site", organization: "acme" }, { id: 2 });
    expect(createdRepositories(input)).toMatchObject([{ name: "acme/site", ownerKnown: true }]);
  });

  test("an unknown owner is said to be unknown, not invented", () => {
    const text = told(call(CREATE_TOOL, { name: "site" }));
    expect(text).toContain(`${PROTECT_COMMAND} OWNER/site`);
    expect(text).toContain("in place of OWNER");
  });

  test("any server name for the same tool counts", () => {
    const input = call("mcp__work-github__create_repository", { name: "site" });
    expect(createdRepositories(input).map((r) => r.name)).toEqual(["site"]);
  });

  test("a call that failed created nothing", () => {
    const failed = call(CREATE_TOOL, { name: "site" }, { isError: true, content: "422" });
    expect(silent(failed)).toBe(true);
  });
});

describe("a repository created with gh", () => {
  test("the name is read from what gh printed", () => {
    const text = told(bash("gh repo create Minsky-Infra --private --source . --push", REPO_URL));
    expect(text).toContain(`${PROTECT_COMMAND} ${REPO}`);
    expect(text).toContain("(private)");
    expect(text).toContain("You created a GitHub repository");
  });

  test("an owner/name argument is enough when no result is passed", () => {
    expect(createdRepositories(bash(`gh repo create ${REPO} --public`))).toMatchObject([
      { name: REPO, ownerKnown: true, isPrivate: false, confirmed: false },
    ]);
  });

  test("an option's value is not taken for the name", () => {
    const input = bash('gh repo create --description "a site" site --public');
    expect(createdRepositories(input).map((r) => r.name)).toEqual(["site"]);
  });

  test("through session_exec, with an environment assignment in front", () => {
    const response = { success: true, stdout: `${REPO_URL}\n`, exitCode: 0 };
    const input = call(
      "mcp__minsky__session_exec",
      { command: "GH_PROMPT_DISABLED=1 gh repo create Minsky-Infra --private" },
      response
    );
    expect(createdRepositories(input)).toMatchObject([{ name: REPO, confirmed: true }]);
  });

  test("the forms a shell wraps it in are all seen, and so is the alias", () => {
    for (const command of [
      `URL=$(${CREATE_ACME_X})`,
      `(${CREATE_ACME_X})`,
      `if ${CREATE_ACME_X}; then echo made; fi`,
      `timeout 60 ${CREATE_ACME_X}`,
      `gh repo new ${ACME_X} --private`,
    ]) {
      expect(told(bash(command, SILENT))).toContain(`${PROTECT_COMMAND} ${ACME_X}`);
    }
  });
});

describe("a creation whose result does not show the new address", () => {
  test("output sent elsewhere: the agent is still told, from the name in the command", () => {
    for (const command of [
      `${CREATE_ACME_X} >/dev/null`,
      `${CREATE_ACME_X} > /tmp/out.txt && git push`,
      `${CREATE_ACME_X} 2>&1 | grep -v github`,
    ]) {
      const text = told(bash(command, SILENT));
      expect(text).toContain(`${PROTECT_COMMAND} ${ACME_X}`);
      expect(text).toContain(NOT_SHOWN);
      expect(text.startsWith(UNSURE_HEADER)).toBe(true);
      expect(text).toContain("if the repository was not created after all");
    }
  });

  test("a non-zero exit that is another command's does not silence it", () => {
    // `grep -v` exits 1 when it prints nothing; a failed `git push` ends the chain non-zero.
    const filtered = bash(`${CREATE_ACME_X} | grep -v github`, { ...SILENT, exitCode: 1 });
    const pushFailed = bash(`${CREATE_ACME_X} >/dev/null && git push`, {
      stdout: "",
      stderr: "error: failed to push some refs",
      exitCode: 1,
    });
    expect(told(filtered)).toContain(`${PROTECT_COMMAND} ${ACME_X}`);
    expect(told(pushFailed)).toContain(`${PROTECT_COMMAND} ${ACME_X}`);
  });

  test("a name held in a variable is asked for, not guessed", () => {
    const text = told(bash('gh repo create "$NAME" --private >/dev/null', SILENT));
    expect(text).toContain(`${PROTECT_COMMAND} OWNER/NAME`);
    expect(text).toContain("in place of NAME");
  });
});

describe("a creation that did not happen", () => {
  test("a refusal by gh is silence", () => {
    expect(silent(bash(CREATE_SITE, NAME_TAKEN))).toBe(true);
  });

  test("a refusal is silence even when the result names another repository's address", () => {
    const listing = `origin\thttps://github.com/acme/site.git (fetch)\n${NAME_TAKEN}`;
    expect(silent(bash(`git remote -v; ${CREATE_SITE}`, listing))).toBe(true);
  });

  test("a later gh error does not silence a creation whose address is shown", () => {
    const later = bash(`${CREATE_ACME_X}; gh api repos/${ACME_X}/pages`, {
      stdout: `https://github.com/${ACME_X}\n`,
      stderr: "gh: Not Found (HTTP 404)",
    });
    expect(createdRepositories(later)).toMatchObject([{ name: ACME_X, confirmed: true }]);
  });

  test("a taken name is silence even when a later command shows that repository", () => {
    const pushed = bash(`${CREATE_ACME_X}; git push`, {
      stdout: "",
      stderr: `${NAME_TAKEN}\nTo https://github.com/${ACME_X}.git`,
    });
    expect(silent(pushed)).toBe(true);
  });

  test("a gh that could not run or sign in is silence, whatever a later command shows", () => {
    for (const refusal of [
      "To get started with GitHub CLI, please run:  gh auth login",
      "bash: gh: command not found",
      "zsh: command not found: gh",
    ]) {
      const pushed = bash(`${CREATE_ACME_X}; git push`, {
        stdout: "",
        stderr: `${refusal}\nTo https://github.com/${ACME_X}.git`,
      });
      expect(silent(pushed)).toBe(true);
    }
  });

  test("a failed call that is the creation alone is silence", () => {
    const failed = { stdout: "", stderr: "something went wrong", exitCode: 1 };
    expect(silent(bash(CREATE_SITE, failed))).toBe(true);
    expect(silent(bash(CREATE_SITE, { ...SILENT, is_error: true }))).toBe(true);
    // session_exec's result, handed over as JSON text in a content block.
    const block = [{ type: "text", text: JSON.stringify({ success: true, ...failed }) }];
    expect(silent(call("mcp__minsky__session_exec", { command: CREATE_SITE }, block))).toBe(true);
  });

  test("commands that only mention it are silent", () => {
    for (const command of [
      "gh repo create --help",
      "echo gh repo create site",
      "gh repo view edobry/site",
      'grep -rn "gh repo create" docs',
      "ls",
    ]) {
      expect(silent(bash(command))).toBe(true);
    }
  });
});

describe("the name the advisory gives", () => {
  test("another repository's address in the result is never used as the name", () => {
    const command = "gh repo create site >/dev/null; git clone https://github.com/other/template";
    const text = told(
      bash(command, "Cloning into 'template'...\nhttps://github.com/other/template")
    );
    expect(text).toContain(`${PROTECT_COMMAND} OWNER/site`);
    expect(text).not.toContain(`${PROTECT_COMMAND} other/template`);
    expect(text).toContain(NOT_SHOWN);
  });

  test("every creation in one command gets its own line", () => {
    const command = "gh repo create acme/a --private && gh repo create acme/b --private";
    const text = told(bash(command, "https://github.com/acme/a\nhttps://github.com/acme/b\n"));
    expect(text).toContain("You created 2 GitHub repositories");
    expect(text).toContain(`${PROTECT_COMMAND} acme/a`);
    expect(text).toContain(`${PROTECT_COMMAND} acme/b`);
  });

  test("with several creations and a refusal, only those the result shows are reported", () => {
    const command = "gh repo create acme/a --private; gh repo create acme/b --private";
    const text = told(bash(command, `https://github.com/acme/a\n${NAME_TAKEN}`));
    expect(text).toContain(`${PROTECT_COMMAND} acme/a`);
    expect(text).not.toContain("acme/b");
  });
});

describe("what it leaves alone", () => {
  test("other tools", () => {
    expect(silent(call("mcp__github__fork_repository", { name: "site" }))).toBe(true);
    expect(silent(call("Read", { file_path: "/x" }))).toBe(true);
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
