/**
 * Three shapes the secret-file-read guard used to let through: `pgrep -l` with
 * `-f`, a dump of the environment, and a content search of a protected file
 * through Claude Code's Grep tool. The last one covers Minsky's own two file
 * readers and two searchers as well.
 *
 * Every refused shape stands beside the ordinary commands that must keep
 * passing: this guard runs before every shell command and every Read, so a
 * wrong refusal stops work everywhere.
 *
 * Command texts and tool inputs only. No command in here is run, no file it
 * names is read, and every name and value is made up. One block starts the
 * dispatcher hook as a process, with a made-up call on its standard input.
 */
import { afterAll, beforeAll, describe, test, expect } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- only the last describe block uses these, for the scratch directory of a hook that is started as a process.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the parent of that scratch directory.
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findForCall,
  findProcessListingReads,
  run,
  OVERRIDE_ENV_VAR,
} from "./block-secret-file-read";
import { GUARD_REGISTRY, getGuardsForEvent } from "./registry";
import type { DispatchContext } from "./registry";
import { canonicalMinskyToolName } from "./types";
import type { ToolHookInput } from "./types";
import { answerOf, mcpName } from "./test-support/registered-hooks";
import settingsJson from "../../.claude/settings.json";

const GUARD = "block-secret-file-read";
const DISPATCHER = "dispatch-pretooluse.ts";
const ONE_VARIABLE = "printenv EXAMPLE_API_TOKEN";
const FOLDER = "/Users/somebody/.config/minsky";

const input = (tool: string, toolInput: Record<string, unknown>, cwd = "/test/cwd") =>
  ({
    session_id: "gaps",
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
  }) as ToolHookInput;

/** The guard's verdict with the override unset, whatever the caller's shell has. */
const outcome = (hookInput: ToolHookInput) => {
  const previous = process.env[OVERRIDE_ENV_VAR];
  delete process.env[OVERRIDE_ENV_VAR];
  try {
    return run(hookInput, {} as DispatchContext);
  } finally {
    if (previous !== undefined) process.env[OVERRIDE_ENV_VAR] = previous;
  }
};

const shell = (command: string) => outcome(input("Bash", { command }));
const refusal = (command: string): string => shell(command)?.deny?.reason ?? "";

describe("pgrep -l with -f prints the full argument list", () => {
  test.each([
    "pgrep -fl name",
    "pgrep -lf name",
    "pgrep -f -l name",
    "pgrep -l -f name",
    "pgrep -afl name",
    "pgrep -fl -u root name",
    "pgrep -u root -lf name",
    "pgrep -fu root -l name",
    "pgrep --full --list-name name",
    "sudo pgrep -fl name",
    "pgrep -fl name | head -5",
    "pgrep -lf name | grep bun",
  ])("refuses %s", (command) => {
    expect(findProcessListingReads(command).length).toBeGreaterThan(0);
    expect(shell(command)?.deny).toBeDefined();
  });

  test.each([
    "pgrep name",
    "pgrep -f name",
    "pgrep -l name",
    "pgrep -fl name | wc -l",
    "pgrep -fl name | grep -c bun",
    "pgrep -lf name | grep -q bun",
    "pgrep -u florian -l name",
    // The rest of a bundle after a value flag is that flag's value, not more flags.
    "pgrep -ufelix -l name",
    "pgrep -qfl name",
    "pgrep -f name; pgrep -l other",
  ])("allows %s", (command) => {
    expect(findProcessListingReads(command)).toEqual([]);
    expect(shell(command)).toBeNull();
  });

  test("the refusal names the forms that pass", () => {
    const reason = refusal("pgrep -fl name");
    expect(reason).toContain("pgrep -f <pattern>");
    expect(reason).toContain("pgrep -l <pattern>");
    expect(reason).toContain("grep -c");
  });
});

describe("a dump of the environment", () => {
  test.each([
    "env",
    "printenv",
    "/usr/bin/env",
    "env | grep TOKEN",
    "env | sort",
    "printenv | sort",
    "env | tee /tmp/environment.txt",
    "env -u FOO",
    "env FOO=bar",
    "env -0",
    "sudo env",
    "cd /tmp && env",
    "env 2>&1",
    "env 2>/dev/null | head -20",
    "env >&2",
    "env &",
    "bash -c 'env'",
    "zsh -lc 'printenv | sort'",
    ONE_VARIABLE,
    "printenv HOME EXAMPLE_API_TOKEN",
    "printenv EXAMPLE_SECRET",
    "printenv EXAMPLE_API_KEY",
    "printenv EXAMPLEPASSWORD",
    "printenv EXAMPLE_DATABASE_URL",
  ])("refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });

  test.each([
    // `env` as a wrapper runs a program: nothing of the environment is printed.
    "env FOO=bar bun --version",
    "env NODE_ENV=test bun test ./some.test.ts",
    "env -i bash -c 'echo hi'",
    "env -i",
    "env -u FOO bun test",
    "env -- bun --version",
    "/usr/bin/env bun run scripts/example.ts",
    "timeout 5 env FOO=1 bun run scripts/example.ts",
    "nohup env FOO=1 bun run scripts/example.ts &",
    "env --version",
    "env --help",
    // A counting stage after the dump renders no value.
    "env | wc -l",
    "env | grep -c TOKEN",
    "printenv | grep -q EXAMPLE",
    "if env | grep -q FOO; then echo set; fi",
    "COUNT=$(env | grep -c FOO)",
    "ALL=$(env)",
    // Sent to a file: nothing is printed by this command.
    "env > /tmp/environment.txt",
    // One variable whose name is not a credential's.
    "printenv HOME",
    "printenv PATH",
    "printenv SSH_AUTH_SOCK",
    "printenv TOKENIZERS_PARALLELISM",
    "printenv --version",
    // Names only, and the presence check the rule recommends.
    "awk 'BEGIN { for (k in ENVIRON) print k }'",
    '[ -n "$EXAMPLE_API_TOKEN" ] && echo present',
    // The word as an argument, a path or text.
    "grep -rn env src/",
    "cat docs/env.md",
    "python3 -m venv env",
    "source env/bin/activate",
    "echo env",
    "ls env",
    "bun run env:check",
    "echo '#!/usr/bin/env bash' > run.sh",
    "head -1 scripts/example.ts | grep -c '#!/usr/bin/env bun'",
    "cat > /tmp/example.ts <<'EOF'\n#!/usr/bin/env bun\nconsole.log(1);\nEOF",
    "cat > /tmp/example.sh <<'EOF'\n#!/bin/sh\nenv | sort\nEOF",
  ])("allows %s", (command) => {
    expect(shell(command)).toBeNull();
  });

  test("a here-document fed to a shell is still a command", () => {
    expect(shell("bash <<'EOF'\nenv\nEOF")?.deny).toBeDefined();
  });

  test("the refusal says what was refused and names the forms that pass", () => {
    const whole = refusal("env | sort");
    expect(whole).toContain("env (every variable)");
    expect(whole).toContain("grep -c '^NAME='");
    expect(whole).toContain("for (k in ENVIRON) print k");
    expect(whole).toContain(OVERRIDE_ENV_VAR);

    const one = refusal(ONE_VARIABLE);
    expect(one).toContain(ONE_VARIABLE);
    expect(one).toContain('[ -n "$NAME" ]');
  });

  test("session_exec is covered like Bash", () => {
    const out = outcome(input("mcp__minsky__session_exec", { command: "printenv", task: "x" }));
    expect(out?.deny).toBeDefined();
  });
});

describe("a content search of a protected file through the Grep tool", () => {
  const PLACEHOLDER = "API_TOKEN";

  test.each([
    { pattern: PLACEHOLDER, path: "/throwaway/.env", output_mode: "content" },
    {
      pattern: PLACEHOLDER,
      path: "/throwaway/.env.production",
      output_mode: "content",
      "-n": true,
    },
    { pattern: "key", path: "/Users/somebody/.config/minsky/config.yaml", output_mode: "content" },
    { pattern: "Bearer", path: FOLDER, output_mode: "content" },
    { pattern: "Bearer", path: "~/.config/minsky/claude-bridge", output_mode: "content" },
    { pattern: "BEGIN", path: "/x/key.pem", output_mode: "content" },
    { pattern: "Authorization", path: "/repo/.mcp.json", output_mode: "content" },
    { pattern: PLACEHOLDER, path: "/throwaway", glob: ".env", output_mode: "content" },
    { pattern: "BEGIN", path: "/x", glob: "*.pem", output_mode: "content" },
  ])("refuses %j", (toolInput) => {
    const out = outcome(input("Grep", toolInput));
    expect(out?.deny?.reason).toContain("output_mode");
  });

  test("refuses a content search with no path from inside the protected folder", () => {
    const out = outcome(input("Grep", { pattern: "Bearer", output_mode: "content" }, FOLDER));
    expect(out?.deny).toBeDefined();
  });

  test.each([
    // Examples and templates hold no secret.
    { pattern: PLACEHOLDER, path: "/throwaway/.env.example", output_mode: "content" },
    { pattern: "key", path: "/repo/services/reviewer/httpd.conf.example", output_mode: "content" },
    // A search that prints file names or counts prints no content.
    { pattern: PLACEHOLDER, path: "/throwaway/.env", output_mode: "files_with_matches" },
    { pattern: PLACEHOLDER, path: "/throwaway/.env", output_mode: "count" },
    { pattern: PLACEHOLDER, path: "/throwaway/.env" },
    { pattern: "Bearer", path: FOLDER },
    // Ordinary content searches.
    { pattern: "findForCall", path: "/repo/.minsky/hooks", output_mode: "content" },
    { pattern: "findForCall", output_mode: "content" },
    { pattern: "import", path: "/repo/src", glob: "*.ts", output_mode: "content" },
    { pattern: "secret", path: "/repo/docs/architecture/hooks", output_mode: "content" },
    { pattern: "x", path: "/repo/packages/domain/src/credentials", output_mode: "content" },
    // The PATTERN is not a path.
    { pattern: "\\.env", path: "/repo/src", output_mode: "content" },
    { pattern: "~/.config/minsky/config.yaml", path: "/repo/docs", output_mode: "content" },
  ])("allows %j", (toolInput) => {
    expect(outcome(input("Grep", toolInput))).toBeNull();
  });

  test("is registered for Grep in the registry and in settings.json", () => {
    const names = getGuardsForEvent(GUARD_REGISTRY, "PreToolUse", "Grep").map((g) => g.name);
    expect(names).toContain(GUARD);

    const settings = settingsJson as unknown as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const routed = settings.hooks.PreToolUse.some(
      (block) =>
        block.matcher !== "*" &&
        new RegExp(block.matcher).test("Grep") &&
        block.hooks.some((h) => h.command.endsWith(DISPATCHER))
    );
    expect(routed).toBe(true);
  });

  test("a Glob call names files and prints no content", () => {
    expect(outcome(input("Glob", { pattern: "**/.env" }))).toBeNull();
  });
});

describe("one override covers the new shapes", () => {
  test.each([
    input("Bash", { command: "pgrep -fl name" }),
    input("Bash", { command: "env" }),
    input("Grep", { pattern: "x", path: "/throwaway/.env", output_mode: "content" }),
  ])("lets %j through and records it", (hookInput) => {
    const previous = process.env[OVERRIDE_ENV_VAR];
    process.env[OVERRIDE_ENV_VAR] = "1";
    try {
      const out = run(hookInput, {} as DispatchContext);
      expect(out?.deny).toBeUndefined();
      expect(out?.auditLines?.[0]).toContain("OVERRIDE");
    } finally {
      if (previous === undefined) delete process.env[OVERRIDE_ENV_VAR];
      else process.env[OVERRIDE_ENV_VAR] = previous;
    }
  });
});

describe("fix round: holes closed", () => {
  test.each([
    // A trailing comment is not a program and not a variable name.
    "env # show all",
    "printenv # all variables",
    "env # | wc -l",
    // Wrapper words, with options of their own, before the dump.
    "exec env",
    "exec printenv",
    "nice env",
    "nice -n 10 env",
    "sudo -E env",
    "sudo -u root env",
    "command -p env",
    "timeout -s KILL 5 env",
    "/usr/bin/time env",
    "xargs env",
    "env -S 'env'",
    "env -u FOO bash -c 'env'",
    // The same wrappers before the process listing, and a shell payload.
    "exec pgrep -fl name",
    "nice pgrep -fl name",
    "sudo -E pgrep -lf name",
    "timeout -s KILL 5 pgrep -fl name",
    "bash -c 'pgrep -fl name'",
    'sh -c "pgrep -lf name"',
    // Names of a password or a connection string.
    "printenv MYSQL_PWD",
    "printenv DB_PASS",
    "printenv SMTP_PASS",
    "printenv EXAMPLE_DATABASE_URL_UNPOOLED",
  ])("refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });

  test("refuses a Grep content search whose brace glob names a protected file", () => {
    const out = outcome(
      input("Grep", {
        pattern: "API_TOKEN",
        path: "/throwaway",
        glob: "{.env,.env.local}",
        output_mode: "content",
      })
    );
    expect(out?.deny).toBeDefined();
  });

  test.each([
    // Names-only by a filter prints every line of a multi-line value that holds
    // no `=`, a private key for one. Only a form that never reads values passes.
    "env | cut -d= -f1",
    "env | sed 's/=.*//'",
  ])("still refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });
});

describe("fix round: wrong refusals removed", () => {
  test.each([
    // The dump cannot reach the screen: a later stage writes to a file.
    "env | sort > /tmp/environment.txt",
    "env | grep EXAMPLE > /tmp/found.txt",
    "printenv | sort >> /tmp/environment.txt",
    // A named secret piped into a login that reads it from its input.
    "printenv EXAMPLE_API_TOKEN | docker login -u someone --password-stdin",
    "printenv EXAMPLE_API_TOKEN | gh auth login --with-token",
    // `env -S` runs the command in its value.
    "env -S 'bun --version'",
    "env --split-string='bun run scripts/example.ts'",
    // After `-i` there is no inherited environment left to print.
    "env -i env",
    "env -i FOO=bar env",
    "env -i printenv",
    // The sink or the redirect stands outside the shell payload.
    "bash -c 'env' | wc -l",
    "bash -c 'env' | grep -c '^NAME='",
    "bash -c 'env' > /tmp/environment.txt",
    "bash -c 'pgrep -fl name' | wc -l",
    // Counts and the shell's own directory are not credentials.
    "printenv MAX_THINKING_TOKENS",
    "printenv CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "printenv PWD",
    "printenv OLDPWD",
    // Wrapper words before ordinary programs, and lookups that run nothing.
    "command -v env",
    "command -v printenv",
    "command -V pgrep",
    "sudo -l",
    "exec bun run scripts/example.ts",
    "nice -n 10 bun test ./some.test.ts",
    "xargs -n 1 echo",
    "timeout -s KILL 5 bun run scripts/example.ts",
    "sudo -u postgres psql -c 'select 1'",
    // A comment that only mentions the word.
    "echo done # env",
    "ls # printenv",
  ])("allows %s", (command) => {
    expect(shell(command)).toBeNull();
  });

  test.each([
    { pattern: "x", path: "/repo", glob: "!*.pem", output_mode: "content" },
    { pattern: "x", path: "/repo", glob: "!**/.env", output_mode: "content" },
    { pattern: "x", path: "/repo/src", glob: "*.{ts,tsx}", output_mode: "content" },
  ])("allows a Grep content search with %j", (toolInput) => {
    expect(outcome(input("Grep", toolInput))).toBeNull();
  });
});

describe("fix round: the wrapper words reach the older checks too", () => {
  test.each([
    "timeout -s KILL 5 cat ~/.config/minsky/local-mcp-token",
    "sudo -E cat /repo/.env",
    "nice -n 10 head /repo/.env",
    "bash -c 'ps aux'",
    "exec ps aux",
  ])("refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });

  test.each([
    "nice -n 10 grep -c token ~/.config/minsky/config.yaml",
    "exec ls ~/.config/minsky",
    "bash -c 'ps -eo pid,etime,comm'",
    // The reader's PATTERN is not a path, also behind a wrapper word.
    "git ls-files | xargs grep -n secret",
    "git ls-files | xargs grep -n credentials",
    "sudo grep -n secret src/example.ts",
    "git ls-files | xargs wc -l",
  ])("allows %s", (command) => {
    expect(shell(command)).toBeNull();
  });
});

describe("fix round: a later stage behind xargs is not a sink", () => {
  test.each([
    // Behind `xargs` the dump becomes arguments, which the program names in its errors.
    "env | xargs wc -l",
    "env | xargs grep -c EXAMPLE",
    "printenv EXAMPLE_API_TOKEN | xargs docker login --password-stdin",
    "ps aux | xargs wc -l",
    // The flag alone does not make a stage a login.
    "env | xargs echo --with-token",
    "printenv EXAMPLE_API_TOKEN | tee --password-stdin",
  ])("refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });

  test.each([
    "env -S'bun --version'",
    "command -pv env",
    "env | sudo wc -l",
    "printenv EXAMPLE_API_TOKEN | helm registry login example.test -u someone --password-stdin",
  ])("allows %s", (command) => {
    expect(shell(command)).toBeNull();
  });
});

describe("fix round: a sink inside a comment is no sink for a process listing", () => {
  test.each(["pgrep -fl name # | wc -l", "ps aux # | grep -c name"])("refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });

  test.each(["pgrep -fl name | wc -l # a count", "ps aux | grep -c name # a count"])(
    "allows %s",
    (command) => {
      expect(shell(command)).toBeNull();
    }
  );
});

// ── Round three: Minsky's own file readers and searchers ────────────────────
//
// Every workspace worker reads files through these four tools all day, so the
// "still passes" lists are the longer ones. Input fields are the tools' real
// ones: `sessionId`/`path`/line range/`explanation` for `session.read_file`,
// `sessionId`/`query`/`include_pattern`/`exclude_pattern`/`files_only`/`limit`/
// `max_context_lines`/`case_sensitive` for `session.grep_search`,
// `path`/`offset`/`limit` for `repo.read_file`, `pattern`/`path`/`ignoreCase`
// for `repo.search`.

const WORKSPACE = "0f0e0d0c-0b0a-4000-8000-000000000001";
const CONNECTOR = "446a1d19-081a-48fd-8fd8-f4c89a5a1c9d";
const SESSION_READ = "session_read_file";
const SESSION_SEARCH = "session_grep_search";
const REPO_READ = "repo_read_file";
const REPO_SEARCH = "repo_search";
const MINSKY_READERS = [SESSION_READ, SESSION_SEARCH, REPO_READ, REPO_SEARCH] as const;
const GUARD_PAGE = "docs/architecture/hooks/block-secret-file-read.md";
const BEHAVIOR_FILE = ".minsky/behaviors/never-print-secrets/BEHAVIOR.md";
const THROWAWAY_ENV = "/throwaway/.env";
const THROWAWAY_EXAMPLE = "/throwaway/.env.example";
const MADE_UP_NAME = "API_TOKEN";

/** The call as the guard sees it: `readInput` has renamed the server part to `minsky`. */
const minskyCall = (tool: string, toolInput: Record<string, unknown>, server = "minsky") =>
  outcome(input(canonicalMinskyToolName(`mcp__${server}__${tool}`), toolInput, "/repo"));

type Call = [tool: string, toolInput: Record<string, unknown>];

describe.each(["Read", SESSION_READ, REPO_READ])("%s direct path checks", (reader) => {
  const classify = (path: string) =>
    findForCall(
      reader === "Read"
        ? input(reader, { file_path: path })
        : input(`mcp__minsky__${reader}`, { path, sessionId: WORKSPACE })
    );

  test.each([
    ["certs/key.pem", "certs/KEY.Pem"],
    [THROWAWAY_ENV, `${THROWAWAY_ENV}//`],
    [".env.local", ".env.local/./."],
    [".aws/credentials", ".AWS/tmp/../Credentials"],
    [".npmrc", ".NPMRC/."],
    [".mcp.json", ".MCP.JSON"],
    [`${FOLDER}/notes.pub`, `${FOLDER.toUpperCase()}/notes.PUB`],
  ])("denies %s and reports the original spelling of %s", (canonical, variant) => {
    for (const path of [canonical, variant]) {
      expect(classify(path)).toEqual([{ segment: path, reader, path, kind: "file-read" }]);
    }
  });

  test.each([
    THROWAWAY_EXAMPLE,
    ".ENV.SAMPLE",
    ".MCP.JSON.Template",
    ".mcp.json.template/.",
    ".MCP.JSON.Template//./",
    "certs/ID_RSA.PUB",
    "certs/id_rsa.pub/",
    "certs/ID_RSA.PUB/./.",
    "src/../src/main.ts",
    "docs/environment.md",
  ])("allows %s", (path) => {
    expect(classify(path)).toEqual([]);
  });

  test("keeps an existing denial even when the normalized path looks ordinary", () => {
    expect(classify(".npmrc/../notes.md")).toHaveLength(1);
    expect(classify(".NPMRC/../notes.md")).toHaveLength(1);
  });
});

describe("round three: a protected file read through Minsky's file readers", () => {
  const refused: Call[] = [
    [SESSION_READ, { sessionId: WORKSPACE, path: ".env" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "services/reviewer/.env.local" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: ".mcp.json", should_read_entire_file: true }],
    [
      SESSION_READ,
      {
        sessionId: WORKSPACE,
        path: "certs/server.pem",
        start_line_one_indexed: 1,
        end_line_one_indexed_inclusive: 5,
        explanation: "look at the header",
      },
    ],
    [SESSION_READ, { sessionId: WORKSPACE, path: THROWAWAY_ENV }],
    [SESSION_READ, { sessionId: WORKSPACE, path: `${FOLDER}/config.yaml` }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "deploy/.htpasswd" }],
    // Relative to the workspace root, this leaves it for the cockpit's key file.
    [SESSION_READ, { sessionId: WORKSPACE, path: "../../cockpit-token" }],
    [REPO_READ, { path: ".env" }],
    [REPO_READ, { path: THROWAWAY_ENV, offset: 0, limit: 10 }],
    [REPO_READ, { path: ".npmrc" }],
    [REPO_READ, { path: "infra/keys/id_ed25519" }],
    [REPO_READ, { path: `${FOLDER}/local-mcp-token` }],
  ];

  test.each(refused)("refuses %s %j", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput)?.deny).toBeDefined();
  });

  test.each(refused)("refuses %s %j under another server name", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput, CONNECTOR)?.deny).toBeDefined();
  });

  const allowed: Call[] = [
    [SESSION_READ, { sessionId: WORKSPACE, path: "src/cli.ts" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "package.json", should_read_entire_file: true }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "CLAUDE.md" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: ".claude/settings.json" }],
    // A document whose name resembles a credential store still opens.
    [SESSION_READ, { sessionId: WORKSPACE, path: GUARD_PAGE }],
    [SESSION_READ, { sessionId: WORKSPACE, path: BEHAVIOR_FILE }],
    [SESSION_READ, { sessionId: WORKSPACE, path: ".minsky/hooks/block-secret-file-read.ts" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "docs/credentials/README.md" }],
    [
      SESSION_READ,
      { sessionId: WORKSPACE, path: "packages/domain/src/credentials/providers/telegram.ts" },
    ],
    [SESSION_READ, { sessionId: WORKSPACE, path: "config/secrets.yaml" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: ".github/workflows/secrets.yml" }],
    // Examples, templates and public keys.
    [SESSION_READ, { sessionId: WORKSPACE, path: ".env.example" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: THROWAWAY_EXAMPLE }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "services/reviewer/.env.local.example" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: ".env.template" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "infra/keys/id_ed25519.pub" }],
    // Names that only look close.
    [SESSION_READ, { sessionId: WORKSPACE, path: ".envrc" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "docs/env-setup.md" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "src/environment.ts" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "config.yaml" }],
    [SESSION_READ, { sessionId: WORKSPACE, path: "tools/foo.mcp.json" }],
    // An absolute path inside a workspace, and a task id in place of the workspace id.
    [
      SESSION_READ,
      {
        sessionId: WORKSPACE,
        path: `/Users/somebody/.local/state/minsky/sessions/${WORKSPACE}/src/cli.ts`,
      },
    ],
    [SESSION_READ, { sessionId: "mt#999999", path: "src/cli.ts" }],
    // The other fields are never read as a path or as a command.
    [
      SESSION_READ,
      {
        sessionId: WORKSPACE,
        path: "README.md",
        explanation: "see how .env is loaded before I run env or printenv",
      },
    ],
    [SESSION_READ, { sessionId: "env", path: "README.md" }],
    [REPO_READ, { path: "src/cli.ts" }],
    [REPO_READ, { path: "package.json", offset: 0, limit: 40 }],
    [REPO_READ, { path: GUARD_PAGE }],
    [REPO_READ, { path: BEHAVIOR_FILE }],
    [REPO_READ, { path: ".env.example" }],
    [REPO_READ, { path: THROWAWAY_EXAMPLE }],
    [REPO_READ, { path: "/repo/packages/domain/src/credentials/index.ts" }],
    [REPO_READ, { path: "docs/credentials/README.md" }],
    [REPO_READ, { path: "env" }],
  ];

  test.each(allowed)("allows %s %j", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput)).toBeNull();
  });

  test.each(allowed.slice(0, 8))("allows %s %j under another server name", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput, CONNECTOR)).toBeNull();
  });
});

describe("repository search pathspecs", () => {
  const search = (path: string, cwd = "/repo") =>
    findForCall(input(`mcp__minsky__${REPO_SEARCH}`, { path, pattern: ":(top).env" }, cwd));

  test.each([
    ":(top).env",
    ":/.npmrc",
    ":/:.env.local",
    "::.mcp.json",
    ":(literal).netrc",
    ":(icase)docs/KEY.PEM",
    ":(icase,top,literal).ENV",
    ":(literal,top).config/minsky/notes.pub",
    ":(icase).AWS/CREDENTIALS",
    ":(attr:label=a\\,exclude,icase).ENV",
    ":/:!folder/.env",
  ])("reports the supplied pathspec when it names a protected file %s", (path) => {
    expect(search(path)).toEqual([{ segment: path, reader: REPO_SEARCH, path, kind: "file-read" }]);
  });

  test.each([
    ":/!docs/.env",
    ":/^:docs/.npmrc",
    ":(top,exclude)docs/.env",
    ":(exclude,literal)key.pem",
    ":(icase,exclude,top).config/minsky/anything",
    ":(literal).env.example",
    ":(icase,top)ID_RSA.PUB",
    ":/src/main.ts",
    ":(literal)docs/credentials.md",
  ])("allows exclusions and ordinary paths even with a protected-looking pattern %s", (path) => {
    expect(search(path)).toEqual([]);
  });

  test("ignores a protected-looking attribute value when checking the search path", () => {
    expect(search(":(attr:label=key.pem)src/main.ts")).toEqual([]);
  });

  test.each([":(top)", ":/"])("resolves %s from the repository root", (prefix) => {
    const cwd = "/repo/.config/minsky";
    expect(search(`${prefix}src/main.ts`, cwd)).toEqual([]);
    expect(search(`${prefix}.config/minsky/notes.md`, cwd)).toHaveLength(1);
  });

  test("resolves the unprefixed path in a protected folder", () => {
    const path = ":(literal)../minsky/notes.md";
    expect(search(path, "/repo/.config/other")).toEqual([
      { segment: path, reader: REPO_SEARCH, path, kind: "file-read" },
    ]);
  });
});

describe("round three: a content search of a protected file through Minsky's search tools", () => {
  const refused: Call[] = [
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: MADE_UP_NAME, include_pattern: ".env" }],
    [
      SESSION_SEARCH,
      {
        sessionId: WORKSPACE,
        query: MADE_UP_NAME,
        include_pattern: "**/.env.local",
        max_context_lines: 2,
        limit: 50,
      },
    ],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "BEGIN", include_pattern: "*.pem" }],
    [
      SESSION_SEARCH,
      { sessionId: WORKSPACE, query: MADE_UP_NAME, include_pattern: "{.env,.env.local}" },
    ],
    [
      SESSION_SEARCH,
      {
        sessionId: WORKSPACE,
        query: "Authorization",
        include_pattern: ".mcp.json",
        files_only: false,
      },
    ],
    [REPO_SEARCH, { pattern: MADE_UP_NAME, path: ".env" }],
    [REPO_SEARCH, { pattern: MADE_UP_NAME, path: THROWAWAY_ENV }],
    [REPO_SEARCH, { pattern: "x", path: "services/reviewer/.env.local", ignoreCase: true }],
    [REPO_SEARCH, { pattern: "BEGIN", path: "*.pem" }],
    [REPO_SEARCH, { pattern: "x", path: `${FOLDER}/config.yaml` }],
  ];

  test.each(refused)("refuses %s %j", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput)?.deny).toBeDefined();
  });

  test.each(refused)("refuses %s %j under another server name", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput, CONNECTOR)?.deny).toBeDefined();
  });

  const allowed: Call[] = [
    // The whole workspace, and ordinary folders and files.
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "findForCall" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: "src/**" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: "*.ts", limit: 20 }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: "*.{ts,tsx}" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: GUARD_PAGE }],
    [
      SESSION_SEARCH,
      {
        sessionId: WORKSPACE,
        query: "x",
        include_pattern: ".minsky/behaviors/never-print-secrets/**",
      },
    ],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: "docs/credentials/**" }],
    // The query is a pattern, never a command and never a path.
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "env" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "printenv", include_pattern: "*.ts" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "ps aux" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "pgrep -fl" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "cat ~/.config/minsky/config.yaml" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "\\.env" }],
    // Names only, examples, and what a pattern leaves out.
    [
      SESSION_SEARCH,
      { sessionId: WORKSPACE, query: MADE_UP_NAME, include_pattern: ".env", files_only: true },
    ],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: ".env.example" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", exclude_pattern: ".env" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", exclude_pattern: "*.pem" }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "x", include_pattern: "!.env" }],
    [REPO_SEARCH, { pattern: "findForCall" }],
    [REPO_SEARCH, { pattern: "x", path: "." }],
    [REPO_SEARCH, { pattern: "x", path: "src/" }],
    [REPO_SEARCH, { pattern: "x", path: "src", ignoreCase: true }],
    [REPO_SEARCH, { pattern: "x", path: GUARD_PAGE }],
    [REPO_SEARCH, { pattern: "x", path: BEHAVIOR_FILE }],
    [REPO_SEARCH, { pattern: "x", path: "docs/credentials" }],
    [REPO_SEARCH, { pattern: "x", path: ".env.example" }],
    [REPO_SEARCH, { pattern: "x", path: THROWAWAY_EXAMPLE }],
    [REPO_SEARCH, { pattern: "env" }],
    [REPO_SEARCH, { pattern: "printenv EXAMPLE_API_TOKEN", path: "docs" }],
    [REPO_SEARCH, { pattern: "ps aux" }],
    [REPO_SEARCH, { pattern: "\\.env", path: "src" }],
    // A git pathspec that excludes.
    [REPO_SEARCH, { pattern: "x", path: ":!.env" }],
    [REPO_SEARCH, { pattern: "x", path: ":(exclude)*.pem" }],
  ];

  test.each(allowed)("allows %s %j", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput)).toBeNull();
  });

  test.each(allowed.slice(0, 8))("allows %s %j under another server name", (tool, toolInput) => {
    expect(minskyCall(tool, toolInput, CONNECTOR)).toBeNull();
  });
});

describe("round three: registration and refusal text for Minsky's readers", () => {
  const settings = settingsJson as unknown as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const startsDispatcher = (toolName: string): boolean =>
    settings.hooks.PreToolUse.some(
      (block) =>
        block.matcher !== "*" &&
        new RegExp(block.matcher).test(toolName) &&
        block.hooks.some((h) => h.command.endsWith(DISPATCHER))
    );

  test.each([...MINSKY_READERS])("%s is in the registry and starts the dispatcher", (tool) => {
    const names = getGuardsForEvent(GUARD_REGISTRY, "PreToolUse", `mcp__minsky__${tool}`).map(
      (g) => g.name
    );
    expect(names).toEqual([GUARD]);
    expect(startsDispatcher(`mcp__minsky__${tool}`)).toBe(true);
    expect(startsDispatcher(`mcp__${CONNECTOR}__${tool}`)).toBe(true);
    expect(startsDispatcher(`mcp__nobody__my_${tool}`)).toBe(false);
  });

  test("a refused file read says which tool, and how to look without printing", () => {
    const text = minskyCall(SESSION_READ, { sessionId: WORKSPACE, path: ".env" })?.deny?.reason;
    expect(text).toContain(`${SESSION_READ} … .env`);
    expect(text).toContain("session_exec");
    expect(text).toContain("grep -c");
    expect(text).toContain(".example");
    expect(text).toContain(OVERRIDE_ENV_VAR);
  });

  test("a refused search says which form passes", () => {
    const text = minskyCall(SESSION_SEARCH, {
      sessionId: WORKSPACE,
      query: MADE_UP_NAME,
      include_pattern: ".env",
    })?.deny?.reason;
    expect(text).toContain(`${SESSION_SEARCH} … .env`);
    expect(text).toContain("files_only");
    const repoText = minskyCall(REPO_SEARCH, { pattern: MADE_UP_NAME, path: ".env" })?.deny?.reason;
    expect(repoText).toContain(`${REPO_SEARCH} … .env`);
    expect(repoText).toContain("always prints");
  });

  test("the override lets a Minsky read through", () => {
    const previous = process.env[OVERRIDE_ENV_VAR];
    process.env[OVERRIDE_ENV_VAR] = "1";
    try {
      const result = run(
        input(`mcp__minsky__${SESSION_READ}`, { sessionId: WORKSPACE, path: ".env" }),
        {} as DispatchContext
      );
      expect(result?.deny).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env[OVERRIDE_ENV_VAR];
      else process.env[OVERRIDE_ENV_VAR] = previous;
    }
  });
});

// The whole path as Claude Code runs it: the registered dispatcher as a process, the payload on
// its standard input, so `readInput` does the renaming and the registry picks the guard.
describe("round three: Minsky's readers through the dispatcher process", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "minsky-readers-"));
    // eslint-disable-next-line custom/no-real-fs-in-tests -- the hook is started as a process and needs a real directory for its home, its state and the made-up transcript; nothing of the repository or of the real home is read.
    mkdirSync(join(scratch, "state"));
  });

  afterAll(() => {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the scratch directory made above.
    rmSync(scratch, { recursive: true, force: true });
  });

  const answer = (toolName: string, toolInput: Record<string, unknown>) =>
    answerOf(DISPATCHER, { toolName, input: toolInput }, scratch);

  const refusedCalls: Call[] = [
    [SESSION_READ, { sessionId: WORKSPACE, path: THROWAWAY_ENV }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: MADE_UP_NAME, include_pattern: ".env" }],
    [REPO_READ, { path: THROWAWAY_ENV }],
    [REPO_SEARCH, { pattern: MADE_UP_NAME, path: THROWAWAY_ENV }],
  ];

  test.each(refusedCalls)(
    "%s %j is refused under minsky and under a connector's name",
    async (tool, toolInput) => {
      const underMinsky = (await answer(mcpName("minsky", tool), toolInput)).refusal;
      expect(underMinsky).toContain("Blocked read(s)");
      expect(underMinsky).toContain(tool);
      const underConnector = (await answer(mcpName(CONNECTOR, tool), toolInput)).refusal;
      expect(underConnector).toEqual(underMinsky);
    }
  );

  const allowedCalls: Call[] = [
    [SESSION_READ, { sessionId: WORKSPACE, path: THROWAWAY_EXAMPLE }],
    [SESSION_READ, { sessionId: WORKSPACE, path: GUARD_PAGE }],
    [SESSION_SEARCH, { sessionId: WORKSPACE, query: "env" }],
    [REPO_READ, { path: BEHAVIOR_FILE }],
    [REPO_SEARCH, { pattern: "env", path: "src" }],
  ];

  test.each(allowedCalls)("%s %j passes under a connector's name", async (tool, toolInput) => {
    expect((await answer(mcpName(CONNECTOR, tool), toolInput)).refusal).toBeNull();
  });
});

describe("round three: two harmless forms pass again", () => {
  test.each([
    // The project's address is public; the database address and the keys are not.
    "printenv SUPABASE_URL",
    "printenv MINSKY_SUPABASE_URL",
    // A listing whose rows are thrown away: the check for a running process.
    "pgrep -fl name >/dev/null",
    "pgrep -fl name > /dev/null 2>&1 && echo up",
    "pgrep -lf name &>/dev/null",
    "ps aux >/dev/null",
  ])("allows %s", (command) => {
    expect(shell(command)).toBeNull();
  });

  test.each([
    "printenv SUPABASE_DB_URL",
    "printenv MINSKY_SUPABASE_SERVICE_ROLE_KEY",
    // Only stderr is thrown away, or the rows go to a file that can be read later.
    "pgrep -fl name 2>/dev/null",
    "pgrep -fl name > /tmp/found.txt",
    "ps aux > /tmp/processes.txt",
    "pgrep -fl name >/dev/null; pgrep -fl name",
    "pgrep -fl name >/dev/null 1>&2",
  ])("still refuses %s", (command) => {
    expect(shell(command)?.deny).toBeDefined();
  });
});
