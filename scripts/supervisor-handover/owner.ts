#!/usr/bin/env bun
// The caller supplies its own ID. This coordinates cooperating operators, not access control.
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

import {
  APP,
  label,
  readRegister,
  registerPath,
  type Area,
} from "@minsky/domain/watch/supervisor-register";

import { enrollment, enrollmentHelp, firstAppointment } from "./enrollment";

const target = { area: label, by: label };
const mutation = { ...target, execute: z.boolean().optional() };
const nomination = { ...mutation, to: label, app: APP };
const request = z.discriminatedUnion("command", [
  enrollment,
  z.strictObject({ command: z.literal("status") }),
  z.strictObject({ command: z.literal("check"), ...target }),
  z.strictObject({ command: z.literal("prepare"), ...nomination }),
  z.strictObject({ command: z.literal("cancel"), ...nomination }),
  z.strictObject({ command: z.literal("release"), ...nomination, note: label }),
  z.strictObject({ command: z.literal("claim"), ...mutation }),
]);
type Request = z.infer<typeof request>;
type Change = Exclude<Request, { command: "status" | "check" | "enroll" }>;

function parse(args: string[]): Request {
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: {
      by: { type: "string" },
      app: { type: "string" },
      to: { type: "string" },
      note: { type: "string" },
      direction: { type: "string" },
      confirm: { type: "string" },
      execute: { type: "boolean" },
    },
  });
  const [command, area] = positionals;
  const parsed = request.safeParse({ command, ...(area === undefined ? {} : { area }), ...values });
  const count = tokens.filter((token) => token.kind === "option").length;
  if (!parsed.success || positionals.length > 2 || count !== Object.keys(values).length) {
    if (command === "enroll") throw new Error(enrollmentHelp);
    throw new Error(
      "Use status or check|prepare|cancel|release|claim AREA --by ID. " +
        "Prepare, cancel and release need --to ID --app claude|antigravity|codex|grok. Release also needs --note FILE. " +
        "Add --execute to apply a change. For a first appointment use enroll --help."
    );
  }
  return parsed.data;
}

export interface Register {
  read(): string;
  replace(contents: string): void;
  isFile(path: string): boolean;
  tryLock(): boolean;
  wait(): Promise<void>;
  unlock(): void;
}

function requireHolder(area: Area, by: string): void {
  if (area.holder !== by)
    throw new Error(`Refused. Caller does not hold this area (${area.phase}).`);
}

function change(area: Area, input: Change, isFile: Register["isFile"]): string {
  if (input.command === "claim") {
    if (area.phase !== "released") throw new Error("Refused. Area is not released.");
    if (area.next?.id !== input.by) throw new Error("Refused. Only the named successor may claim.");
    area.holder = area.next.id;
    area.app = area.next.app;
    area.phase = "active";
    delete area.next;
    return `claimed by ${area.holder} (${area.app})`;
  }

  requireHolder(area, input.by);
  if (input.command === "prepare") {
    if (area.phase !== "active") throw new Error("Only an active area can prepare. Cancel first.");
    if (input.to === area.holder) throw new Error("The successor is already the holder.");
    area.phase = "preparing";
    area.next = { id: input.to, app: input.app };
    return `prepared for ${input.app} ${input.to}. ${area.holder} still holds it`;
  }

  if (area.phase !== "preparing" || !area.next)
    throw new Error("Refused. First prepare a successor.");
  if (input.to !== area.next.id || input.app !== area.next.app) {
    throw new Error("Refused. Prepared successor differs. Check status and preview again.");
  }
  if (input.command === "cancel") {
    area.phase = "active";
    delete area.next;
    return `move to ${input.app} ${input.to} cancelled. ${area.holder} holds it`;
  }

  if (!isFile(input.note)) throw new Error("Refused. --note must name an existing handover file.");
  area.note = resolve(input.note);
  area.phase = "released";
  area.holder = null;
  area.app = null;
  return (
    `released by ${input.by}. Destination ${input.app} ${input.to}. ` +
    "Claim matches --by to the ID only"
  );
}

// Match the existing private writer's mkdir lock and contention budget across checkouts.
const LOCK_RETRIES = 100;
const LOCK_DELAY_MS = 50;

export async function runOwner(
  args: string[],
  register: Register,
  nowMs: number = Date.now()
): Promise<string> {
  if (args.length === 2 && args[0] === "enroll" && args[1] === "--help") return enrollmentHelp;
  const input = parse(args);
  const write = "execute" in input && input.execute;
  if (write) {
    for (let retry = 0; !register.tryLock(); retry++) {
      if (retry >= LOCK_RETRIES) throw new Error("Register locked. Check for an active writer.");
      await register.wait();
    }
  }

  try {
    const source = register.read();
    const all = readRegister(source);
    if (input.command === "enroll") {
      const result = firstAppointment(input, source, all, nowMs);
      if (write && result.updated !== undefined) register.replace(result.updated);
      return result.summary;
    }
    if (input.command === "status") {
      return Object.entries(all)
        .map(([name, area]) =>
          [
            name,
            area.phase,
            area.app ?? "-",
            area.holder ?? "nobody",
            area.next ? `next: ${area.next.app} ${area.next.id}` : "",
          ].join(" | ")
        )
        .join("\n");
    }
    const area = all[input.area];
    if (!Object.hasOwn(all, input.area) || !area) throw new Error("Unknown area. Check status.");
    if (input.command === "check") {
      requireHolder(area, input.by);
      return `${input.by} holds ${input.area}`;
    }

    const line = change(area, input, register.isFile);
    const summary = `${input.area}: ${line}`;
    if (!write) return `Preview only. ${summary}. Repeat with --execute to apply.`;
    area.since = new Date(nowMs).toISOString();
    area.log.push(`${area.since} ${line}`);
    register.replace(`${JSON.stringify(all, null, 2)}\n`);
    return summary;
  } finally {
    if (write) register.unlock();
  }
}

function replaceFile(path: string, contents: string): void {
  const temp = `${path}.new-${crypto.randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function localRegister(path: string): Register {
  const lock = `${path}.lock`;
  return {
    read: () => {
      if (!lstatSync(path).isFile()) throw new Error("Select a regular ownership register file.");
      return readFileSync(path, "utf8");
    },
    replace: (contents) => replaceFile(path, contents),
    isFile: (note) => statSync(note, { throwIfNoEntry: false })?.isFile() ?? false,
    tryLock: () => {
      try {
        mkdirSync(lock, { mode: 0o700 });
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
        throw error;
      }
    },
    wait: () => Bun.sleep(LOCK_DELAY_MS),
    unlock: () => rmdirSync(lock),
  };
}

if (import.meta.main) {
  const path = registerPath(homedir(), process.env.OWNERS_FILE);
  try {
    console.log(await runOwner(Bun.argv.slice(2), localRegister(path)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Ownership operation failed.");
    process.exitCode = 1;
  }
}
