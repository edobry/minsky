/**
 * The folder rule of the secret-file-read guard (mt#6054): every file under
 * `~/.config/minsky/` is protected, whatever its name.
 *
 * Command texts only. No test reads a real file.
 */
import { describe, test, expect } from "bun:test";
import {
  findSecretReads,
  buildDenialReason,
  run,
  OVERRIDE_ENV_VAR,
} from "./block-secret-file-read";
import { GUARD_REGISTRY, getGuardsForEvent } from "./registry";
import type { DispatchContext } from "./registry";
import type { ToolHookInput } from "./types";
import settingsJson from "../../.claude/settings.json";

const HTTPD = "~/.config/minsky/claude-bridge/httpd.conf";
const GUARD = "block-secret-file-read";

const denied = (command: string, cwd?: string): boolean => findSecretReads(command, cwd).length > 0;

describe("mt#6054 — any file under ~/.config/minsky is refused", () => {
  test.each([
    `cat ${HTTPD}`,
    "cat ~/.config/minsky/claude-bridge/claude-key",
    "cat ~/.config/minsky/local-mcp-token",
    `sed -n 1,20p ${HTTPD}`,
    `head ${HTTPD}`,
    `grep 'Header' ${HTTPD}`,
    `sed 's/Bearer .*/Bearer x/' ${HTTPD}`,
    `cat ${HTTPD} | sed 's/…/…/'`,
    'cat "$HOME/.config/minsky/claude-bridge/httpd.conf"',
    'cat "${HOME}"/.config/minsky/local-mcp-token',
    "cat $XDG_CONFIG_HOME/minsky/local-mcp-token",
    "cat /Users/somebody/.config/minsky/local-mcp-token",
    "tail -n 3 .config/minsky/cockpit.json",
    "cat ~/.config/minsky/*",
    "cat ~/.config/minsky/*/httpd.conf",
    "cat ~/.config/*/claude-bridge/httpd.conf",
    "cat ~/.config/min*/claude-bridge/*.conf",
    "cat ~/.conf?g/minsky/local-mcp-token",
    "cat ~/.config/{minsky,other}/local-mcp-token",
    "grep -r Header ~/.config/minsky/",
    "jq . ~/.config/minsky/railway-secrets.json",
    "base64 ~/.config/minsky/local-mcp-token",
    `diff /tmp/a ${HTTPD}`,
    `cat<${HTTPD}`,
    `cat < ${HTTPD}`,
    `while read -r line; do echo "$line"; done < ${HTTPD}`,
    "cd ~/.config/minsky && cat claude-bridge/httpd.conf",
    "cd ~/.config/minsky/claude-bridge; head -n 5 httpd.conf",
    "cd ~/.config && cat minsky/claude-bridge/httpd.conf",
    "cd ~ && cd .config/minsky && cat local-mcp-token",
    "(cd $HOME/.config/minsky && cat local-mcp-token)",
    "pushd ~/.config/minsky; cat *",
    `bash -c 'cat ${HTTPD}'`,
    "find ~/.config/minsky -type f -exec cat {} +",
    // Review R1: keywords and braces before the program.
    `if [ -f ${HTTPD} ]; then cat ${HTTPD}; fi`,
    `for i in 1; do cat ${HTTPD}; done`,
    `{ cat ${HTTPD}; }`,
    `( cat ${HTTPD} )`,
    `! cat ${HTTPD}`,
    `while cat ${HTTPD}; do break; done`,
    `if false; then :; elif cat ${HTTPD}; then :; else cat ${HTTPD}; fi`,
    `timeout 5 cat ${HTTPD}`,
    // Searches that walk the current directory without a flag.
    "cd ~/.config/minsky && rg Header",
    "cd ~/.config/minsky && ag Header",
    "cd ~/.config/minsky && ack Header",
    "cd ~/.config/minsky && git grep --no-index Header",
    "git -C ~/.config/minsky grep --no-index Header",
    "cd ~/.config/minsky && grep --recursive Header",
    // A script carried by a flag leaves every other word a file.
    `sed -e's/a/b/' ${HTTPD}`,
    `sed --expression='s/Bearer .*/x/' ${HTTPD}`,
    `sed --expression=p ${HTTPD}`,
    `sed -ne p ${HTTPD}`,
    `sed -f /tmp/script.sed ${HTTPD}`,
    `awk --file=/tmp/prog.awk ${HTTPD}`,
    "yq ~/.config/minsky/minsky-app.json",
    "find ~/.config/minsky -type f -exec /bin/cat {} +",
    "find ~/.config/minsky -type f -exec base64 {} \\;",
    "find ~/.config/minsky -type f -exec grep Header {} +",
    // The folder outlives a subshell that did not change it.
    "cd ~/.config/minsky; (cd /tmp; ls); cat local-mcp-token",
    "pushd ~/.config/minsky; pushd /tmp; popd; cat local-mcp-token",
  ])("refuses %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  test("a relative name is refused when the call already stands in the folder", () => {
    expect(denied("cat local-mcp-token", "/Users/somebody/.config/minsky")).toBe(true);
  });

  test.each(["cat ~/.local/state/minsky/cockpit-token", "cat /etc/apache2/.htpasswd"])(
    "refuses the key file outside the folder: %s",
    (command) => {
      expect(denied(command)).toBe(true);
    }
  );
});

describe("mt#6054 — what was allowed stays allowed", () => {
  test.each([
    `ls -l ${HTTPD}`,
    "ls -la ~/.config/minsky",
    `stat ${HTTPD}`,
    `test -f ${HTTPD} && echo present`,
    `wc -l < ${HTTPD}`,
    `grep -c Header ${HTTPD}`,
    `grep -q Header ${HTTPD}`,
    "grep -rl Header ~/.config/minsky",
    `grep -c Header < ${HTTPD}`,
    `V=$(grep Header ${HTTPD})`,
    'TOKEN="$(cat ~/.config/minsky/local-mcp-token)"',
    "V=$(jq -r '.token' ~/.config/minsky/railway-secrets.json)",
    `read -r FIRST < ${HTTPD}`,
    "jq -r 'keys[]' ~/.config/minsky/railway-secrets.json",
    "jq 'keys | length' ~/.config/minsky/railway-secrets.json",
    `minsky security check-credentials --quiet < ${HTTPD}`,
    `bun run src/cli.ts security check-credentials < ${HTTPD}`,
    `echo ${HTTPD}`,
    "find ~/.config/minsky -name '*.conf'",
    `cp ${HTTPD} /tmp/backup.conf`,
    // Writing INTO the folder prints nothing.
    `cat > ${HTTPD} <<'EOF'`,
    `cat services/x/httpd.conf.example > ${HTTPD}`,
    `sort services/x/list >> ~/.config/minsky/list`,
    // Naming the folder in a pattern or a substitution is not a read.
    "grep -rn '~/.config/minsky' docs/",
    "sed 's|/.config/minsky|/x|' README.md",
    "sed 's,/.config/minsky/,/x/,' README.md",
    // Repository files with the same names.
    "cat services/reviewer/httpd.conf.example",
    "cat docs/examples/cockpit.json",
    "cat .minsky/config.yaml",
    "cat .htpasswd.example",
    // In the folder, but nothing of it is printed.
    "cd ~/.config/minsky && ls",
    "cd ~/.config/minsky && ls -la | head -n 20",
    "cd ~/.config/minsky && ls | sed 's/json/x/' | sort | tr a-z A-Z",
    "cd ~/.config/minsky && ls | cut -d . -f 1",
    "cd ~/.config/minsky && grep -c Header claude-bridge/httpd.conf",
    // Out of the folder again.
    "cd ~/.config/minsky && ls; cd /tmp && cat httpd.conf",
    "cd ~/.config/minsky && ls; cd && cat README.md",
    "cat httpd.conf",
    "find ~/.config/minsky -type f -exec grep -c Header {} +",
    "find ~/.config/minsky -type f -exec grep -q Header {} \\;",
    "find ~/.config/minsky -type f -exec grep -l Header {} +",
    "cd ~/.config/minsky && ls | rg json",
    "cd ~/.config/minsky && rg -c Header",
    "cd ~/.config/minsky && rg --files",
    "if grep -q Header ~/.config/minsky/claude-bridge/httpd.conf; then echo yes; fi",
    "(cd ~/.config/minsky && ls); cat README.md",
    "pushd ~/.config/minsky; ls; popd; cat README.md",
    "minsky security check-credentials --quiet --file ~/.config/minsky/claude-bridge/httpd.conf",
    // The rest of the state folder holds the workspaces.
    "cat ~/.local/state/minsky/sessions/abc/src/cli.ts",
    "cat ~/.local/state/minsky/logs/cockpit-stderr.log",
  ])("allows %s", (command) => {
    expect(findSecretReads(command)).toHaveLength(0);
  });
});

describe("mt#6054 — the refusal and the Read tool", () => {
  const input = (tool: string, toolInput: Record<string, unknown>, cwd = "/test/cwd") =>
    ({
      session_id: "mt6054",
      cwd,
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: toolInput,
    }) as ToolHookInput;

  const outcome = (hookInput: ToolHookInput) => {
    const previous = process.env[OVERRIDE_ENV_VAR];
    delete process.env[OVERRIDE_ENV_VAR];
    try {
      return run(hookInput, {} as DispatchContext);
    } finally {
      if (previous !== undefined) process.env[OVERRIDE_ENV_VAR] = previous;
    }
  };

  test("says how to look safely", () => {
    const reason = buildDenialReason(findSecretReads(`cat ${HTTPD}`));
    expect(reason).toContain("grep -c");
    expect(reason).toContain("keys[]");
    expect(reason).toContain("security check-credentials");
  });

  test.each([
    "/Users/somebody/.config/minsky/claude-bridge/httpd.conf",
    "/Users/somebody/.config/minsky/config.yaml",
    "/Users/somebody/.local/state/minsky/cockpit-token",
    "/repo/.env",
    "/repo/.env.production",
    "/repo/.mcp.json",
    "/x/key.pem",
    "/Users/somebody/.aws/credentials",
  ])("refuses Read of %s", (file_path) => {
    const out = outcome(input("Read", { file_path }));
    expect(out?.deny?.reason).toContain("security check-credentials");
  });

  test.each([
    "/repo/services/reviewer/httpd.conf.example",
    "/repo/.env.example",
    "/Users/somebody/.ssh/id_rsa.pub",
    "/repo/docs/architecture/hooks/block-secret-file-read.md",
    "/repo/.minsky/config.yaml",
    "/repo/.minsky/hooks/block-secret-file-read.ts",
  ])("allows Read of %s", (file_path) => {
    expect(outcome(input("Read", { file_path }))).toBeNull();
  });

  test("uses the call's working directory for a shell command", () => {
    const out = outcome(
      input("Bash", { command: "cat local-mcp-token" }, "/Users/somebody/.config/minsky")
    );
    expect(out?.deny).toBeDefined();
  });

  test("is registered for Read in the registry and in settings.json", () => {
    const names = getGuardsForEvent(GUARD_REGISTRY, "PreToolUse", "Read").map((g) => g.name);
    expect(names).toContain(GUARD);

    const settings = settingsJson as unknown as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const routed = settings.hooks.PreToolUse.some(
      (block) =>
        block.matcher !== "*" &&
        new RegExp(block.matcher).test("Read") &&
        block.hooks.some((h) => h.command.endsWith("dispatch-pretooluse.ts"))
    );
    expect(routed).toBe(true);
  });
});
