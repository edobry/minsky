#!/usr/bin/env bun
// Route one supervisor message by registered area to the correct inter-app sender script.
// Usage: bun message-supervisor.ts --area rules --from "<sender>" --message "<text>"
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { readRegister, registerPath } from "@minsky/domain/watch/supervisor-register";

const HANDOVER =
  process.env.SUPERVISOR_HANDOVER_ROOT ??
  join(homedir(), ".local", "share", "minsky", "supervisor-handover");
const HERE = dirname(Bun.main);

const { values: v } = parseArgs({
  options: {
    area: { type: "string" },
    from: { type: "string" },
    message: { type: "string" },
    file: { type: "string" },
  },
});
const text = v.file ? readFileSync(v.file, "utf8") : v.message;
if (!v.area || !v.from || !text) {
  console.error("needs --area, --from, and --message or --file");
  process.exit(2);
}

const row = readRegister(readFileSync(registerPath(homedir(), process.env.OWNERS_FILE), "utf8"))[
  v.area
];
if (!row?.holder || row.phase !== "active" || !row.app) {
  console.error(`NOT SENT: ${v.area} has no active holder`);
  process.exit(1);
}

const common = ["--from", v.from, v.file ? "--file" : "--message", v.file ?? text];
let command: string[];
switch (row.app) {
  case "codex":
    command = ["bun", join(HANDOVER, "message-codex.ts"), "--area", v.area, ...common];
    break;
  case "grok":
    command = ["bun", join(HERE, "message-grok.ts"), "--area", v.area, ...common];
    break;
  case "antigravity":
    command = ["bun", join(HANDOVER, "message-antigravity.ts"), "--area", v.area, ...common];
    break;
  case "claude":
    console.error(
      "NOT SENT: Claude holders are reached with message-claude-chat.ts --to <exact chat title>, not by area alone."
    );
    process.exit(1);
    break;
  default:
    console.error(`NOT SENT: no sender for app ${row.app}`);
    process.exit(1);
}

const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
const out = `${result.stdout}${result.stderr}`.trim();
if (out) process.stdout.write(`${out}\n`);
process.exit(result.exitCode ?? 1);
