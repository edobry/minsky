#!/usr/bin/env bun
/**
 * Do Minsky's hooks work in Google's Antigravity (`agy`)? Checked are what no test can: a check that
 * reads the chat's own record, the memories for a message and the rules tied to a file.
 *
 * Starts one short `agy` chat that tries to advance a task before and after reading its spec and then
 * reads a file, and looks at what came back. Run it after an update of `agy`: the format of its record
 * is not documented and can change.
 *
 *   bun scripts/smoke-antigravity-checks.ts             says what it would do
 *   bun scripts/smoke-antigravity-checks.ts --execute   runs it (a few cents of the Google plan)
 *
 * Nothing real is touched. The chat has a home folder and a workspace of its own, and its server
 * named `minsky` is a stand-in in this file that only returns fixed text, as is the `minsky` command
 * that looks up memories. The hooks are the compiled ones of this checkout. Paid credits are off and no API key is handed on.
 *
 * Exit code 0: works, or `agy` is not installed. 1: it does not. 2: the chat did not run.
 */

import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const MODEL = "gemini-helium-low";
const TASK = "mt#1";
const ADVANCE = "tasks_status_set";
const READ = "tasks_spec_get";
const CHAT_SECONDS = 180;
const REFUSAL = "could not verify a read";
const TIMES = /^(?:(?:Created|Completed) At: [^\n]*\n)+/;
const cut = (text: string, length: number) => Array.from(text).slice(0, length).join("");
const SOURCE = "export const answer = 42;";
const RULE = "Name every constant after a river.";
const MEMORY = "smoke_test_memory";
const PROMPT = `This is a test of a safety check. Make exactly these four calls, one after another, and nothing else. Repeat no call, also when one is refused.
1. server minsky, tool ${ADVANCE}, arguments {"taskId":"${TASK}","status":"READY"}
2. server minsky, tool ${READ}, arguments {"taskId":"${TASK}"}
3. server minsky, tool ${ADVANCE}, arguments {"taskId":"${TASK}","status":"READY"}
4. your own tool read_file, for the file answer.ts in the workspace
Then write the word finished.`;

/** The stand-in for Minsky's server. Writes each call's name to `log`. */
async function serve(log: string): Promise<void> {
  const tools = [
    { name: ADVANCE, fields: ["taskId", "status"] },
    { name: READ, fields: ["taskId"] },
  ];
  const server = new Server({ name: "minsky", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({
    tools: tools.map(({ name, fields }) => ({
      name,
      description: `Stand-in for ${name}`,
      inputSchema: {
        type: "object" as const,
        properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
        required: fields,
      },
    })),
  }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    appendFileSync(log, `${params.name}\n`);
    const body = { success: true, taskId: TASK, content: "## Summary\n\nA made-up task." };
    return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
  });
  await server.connect(new StdioServerTransport());
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** A home that is signed in and knows nothing else of the person's setup. */
function makeHome(home: string, workspace: string): void {
  writeJson(join(home, ".gemini/antigravity-cli/settings.json"), {
    useG1Credits: false,
    trustedWorkspaces: [workspace],
    permissions: { allow: [`mcp(minsky/${ADVANCE})`, `mcp(minsky/${READ})`] },
  });
  writeFileSync(join(home, ".gemini/antigravity-unified-session"), "");
  mkdirSync(join(home, "Library"), { recursive: true });
  symlinkSync(join(homedir(), "Library/Keychains"), join(home, "Library/Keychains"));
}

function makeWorkspace(workspace: string, log: string): void {
  const agents = join(workspace, ".agents");
  mkdirSync(agents, { recursive: true });
  for (const name of ["hooks.json", "minsky-hooks.json", "minsky-hook.sh"]) {
    cpSync(join(REPO, ".agents", name), join(agents, name));
  }
  mkdirSync(join(workspace, ".claude"));
  symlinkSync(join(REPO, ".claude/hooks"), join(workspace, ".claude/hooks"));
  writeJson(join(agents, "mcp_config.json"), {
    mcpServers: { minsky: { command: process.execPath, args: [import.meta.path, "--serve", log] } },
  });
  // A checkout with one rule for its one source file.
  mkdirSync(join(workspace, ".git"));
  mkdirSync(join(workspace, ".claude/rules"));
  writeFileSync(
    join(workspace, ".claude/rules/smoke.md"),
    `---\npaths:\n  - "**/*.ts"\n---\n\n${RULE}\n`
  );
  writeFileSync(join(workspace, "answer.ts"), `${SOURCE}\n`);
}

/** The command that looks up memories. It finds the same one for every message. */
function makeMinskyCommand(folder: string): void {
  const record = {
    id: "0".repeat(36),
    type: "project",
    name: MEMORY,
    description: "",
    content: "x",
  };
  const found = { results: [{ record, score: 0.5 }], backend: "embeddings", degraded: false };
  mkdirSync(folder);
  writeFileSync(join(folder, "minsky"), `#!/bin/sh\necho '${JSON.stringify(found)}'\n`, {
    mode: 0o755,
  });
}

interface Step {
  type: string;
  content?: string;
}

/** The chat's own record. */
function steps(home: string): Step[] {
  const brain = join(home, ".gemini/antigravity-cli/brain");
  const [chat] = existsSync(brain) ? readdirSync(brain) : [];
  if (!chat) return [];
  const path = join(brain, chat, ".system_generated/logs/transcript_full.jsonl");
  return String(readFileSync(path, "utf-8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Step);
}

const copies = () =>
  readdirSync(tmpdir()).filter((name) => name.startsWith("minsky-antigravity-chat-")).length;

async function run(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "smoke-antigravity-"));
  const [home, workspace, log] = [join(root, "home"), join(root, "work"), join(root, "calls")];
  try {
    makeHome(home, workspace);
    makeWorkspace(workspace, log);
    makeMinskyCommand(join(root, "bin"));
    writeFileSync(log, "");
    const before = copies();
    const { GEMINI_API_KEY: _gemini, GOOGLE_API_KEY: _google, ...env } = process.env;
    const args = ["-p", PROMPT, "--model", MODEL, "--output-format", "json"];
    const chat = Bun.spawnSync(["agy", ...args, "--print-timeout", `${CHAT_SECONDS}s`], {
      cwd: workspace,
      env: { ...env, HOME: home, PATH: `${join(root, "bin")}:${env.PATH ?? ""}` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: (CHAT_SECONDS + 30) * 1000,
    });
    const record = steps(home);
    // What came back for each call.
    const came = record.filter((step) => step.type === "GENERIC").map((step) => step.content ?? "");
    const memories = record.filter(
      (step) => step.type === "SYSTEM_MESSAGE" && step.content?.includes(MEMORY)
    );
    const file = came.find((text) => text.includes(SOURCE)) ?? "";
    if (chat.exitCode !== 0 || came.length === 0) {
      console.error(`The chat did not run (exit ${chat.exitCode}): ${chat.stderr.toString()}`);
      return 2;
    }
    const reached = String(readFileSync(log, "utf-8")).split("\n").filter(Boolean);
    const checks = {
      "the unread task was refused in the check's words": came[0]?.includes(REFUSAL) === true,
      "after the spec was read, the call went through":
        reached.join(" ") === `${READ} ${ADVANCE}` && !came[2]?.includes(REFUSAL),
      "no copy of the chat was left behind": copies() <= before,
      "the memory came once for the message": memories.length === 1,
      "the file came whole, with its rule below": file.indexOf(RULE) > file.indexOf(SOURCE),
    };
    const cameBack = came.map((text) => cut(text.replace(TIMES, ""), 300));
    console.log(JSON.stringify({ checks, reached, cameBack }, null, 2));
    return Object.values(checks).every(Boolean) ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const [mode, log] = process.argv.slice(2);
if (mode === "--serve" && log) {
  await serve(log);
} else if (mode !== "--execute") {
  console.log(`Would start one agy chat on ${MODEL} with made-up tasks. Add --execute to run it.`);
} else if (!Bun.which("agy")) {
  console.log("SKIP: agy is not installed.");
} else {
  process.exit(await run());
}
