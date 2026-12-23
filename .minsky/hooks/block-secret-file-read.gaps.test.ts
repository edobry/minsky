/**
 * Three shapes the secret-file-read guard used to let through: `pgrep -l` with
 * `-f`, a dump of the environment, and a content search of a protected file
 * through Claude Code's Grep tool.
 *
 * Every refused shape stands beside the ordinary commands that must keep
 * passing: this guard runs before every shell command and every Read, so a
 * wrong refusal stops work everywhere.
 *
 * Command texts and tool inputs only. Nothing here is run, no file is read, and
 * every name and value is made up.
 */
import { describe, test, expect } from "bun:test";
import { findProcessListingReads, run, OVERRIDE_ENV_VAR } from "./block-secret-file-read";
import { GUARD_REGISTRY, getGuardsForEvent } from "./registry";
import type { DispatchContext } from "./registry";
import type { ToolHookInput } from "./types";
import settingsJson from "../../.claude/settings.json";

const GUARD = "block-secret-file-read";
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
        block.hooks.some((h) => h.command.endsWith("dispatch-pretooluse.ts"))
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
