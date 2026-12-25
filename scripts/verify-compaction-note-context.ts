#!/usr/bin/env bun
/**
 * Run the start hook as Claude Code runs it, and check what it hands a chat after a
 * compaction.
 *
 *   bun scripts/verify-compaction-note-context.ts
 *   bun scripts/verify-compaction-note-context.ts --chat <id>
 *
 * Without an option every chat, note and message is made up, in a temporary home folder
 * that is removed at the end: the hook program is started once per case, with the input
 * a start hook gets on stdin. It checks that only a compaction gets text, that the text
 * stays within what Claude Code passes on, that limits are whole, that the log gets its
 * line, and how long a chat file of 80 MB takes.
 *
 * With `--chat` it puts the text together for a real chat of this machine, from its real
 * note, its real file and the task database, inside this process. That run writes
 * nothing, and prints only sizes, kinds and ids, none of the text: the text holds the
 * person's words.
 *
 * Where output goes: to this terminal only. Exit code 0 when every check held, 1 when
 * one did not, 2 for a wrong call.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { TEXT_LIMIT } from "@minsky/domain/compact-note/after-compaction";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

import {
  compactionNoteContext,
  realCompactionDeps,
} from "../.minsky/hooks/compaction-note-context";

const CHECKOUT = dirname(import.meta.dir);
/** What Claude Code passes on of one hook's text (code.claude.com/docs/en/hooks). */
const HARNESS_LIMIT = 10_000;
const NO_RED = "- No red paint, said at 09:00.";
const PAINT = "Paint the shed green, that is the main thing.";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

const userLine = (minute: number, text: string): string =>
  JSON.stringify({
    type: "user",
    uuid: `u${minute}`,
    timestamp: new Date(Date.UTC(2026, 0, 5, 9, 0, minute)).toISOString(),
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });

/** A chat file of about `megabytes`: mostly what a model wrote, with a typed line now and then. */
function largeChat(megabytes: number): string {
  const said = JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "w".repeat(900) }] },
  });
  const lines: string[] = [userLine(0, PAINT)];
  for (let n = 1; lines.length * said.length < megabytes * 1024 * 1024; n++) {
    lines.push(n % 2000 === 0 ? userLine(n / 2000, `Typed message ${n / 2000}.`) : said);
  }
  return `${lines.join("\n")}\n`;
}

/** A made-up machine: its own home, state folder and chats, and nothing of the real one. */
function madeUpMachine() {
  const home = mkdtempSync(join(tmpdir(), "compaction-note-verify-"));
  const state = join(home, "state", "minsky");
  const projects = join(home, ".claude", "projects", "-made-up");
  mkdirSync(projects, { recursive: true });
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    MINSKY_STATE_DIR: state,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };
  const chatFile = (chat: string) => join(projects, `${chat}.jsonl`);
  const run = async (program: string[], stdin: string, more: Record<string, string> = {}) => {
    const started = performance.now();
    const child = Bun.spawn(["bun", ...program], {
      cwd: CHECKOUT,
      env: { ...env, ...more },
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, out, err, ms: Math.round(performance.now() - started) };
  };
  return {
    home,
    state,
    chatFile,
    logFile: join(state, "compaction-note-log.jsonl"),
    noteFile: (chat: string) => join(state, "compact-notes", `${chat}.md`),
    start: (
      hook: string,
      chat: string,
      source: string,
      more: Record<string, string> = {},
      fields: Record<string, string> = {}
    ) =>
      run(
        [hook],
        JSON.stringify({ session_id: chat, source, transcript_path: chatFile(chat), ...fields }),
        more
      ),
    note: (chat: string, ...args: string[]) =>
      run([join(CHECKOUT, "scripts/compact-note.ts"), ...args], "", {
        CLAUDE_CODE_SESSION_ID: chat,
      }),
  };
}

const textOf = (out: string): string => {
  if (out.trim() === "") return "";
  const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? "";
};
const logLines = (path: string): Array<Record<string, unknown>> =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

async function madeUpChecks(hook: string): Promise<Check[]> {
  const machine = madeUpMachine();
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string, ms?: number) =>
    void checks.push({ name, ok, detail, ...(ms === undefined ? {} : { ms }) });
  try {
    // A chat without a note.
    writeFileSync(machine.chatFile("chat-plain"), `${userLine(0, PAINT)}\n`);
    for (const source of ["startup", "resume", "clear"]) {
      const { code, out, ms } = await machine.start(hook, "chat-plain", source);
      check(
        `a ${source} start gets no text`,
        code === 0 && out.trim() === "" && logLines(machine.logFile).length === 0,
        `exit ${code}, ${out.length} characters of output`,
        ms
      );
    }
    const off = await machine.start(hook, "chat-plain", "compact", {
      MINSKY_HOOK_OVERRIDE: "compaction-note-context",
    });
    check(
      "a compaction with the hook switched off gets no text",
      off.code === 0 && off.out.trim() === "" && logLines(machine.logFile).length === 0,
      `exit ${off.code}, ${off.out.length} characters of output`,
      off.ms
    );
    const plain = await machine.start(hook, "chat-plain", "compact");
    const plainText = textOf(plain.out);
    check(
      "a compaction of a chat without a note gets what the person typed",
      plain.code === 0 && plainText.includes(`| typed | ${PAINT}`),
      `exit ${plain.code}, ${plainText.length} characters${plain.err ? `, stderr: ${plain.err.slice(0, 200)}` : ""}`,
      plain.ms
    );
    const [first] = logLines(machine.logFile);
    check(
      "the log gets one line for it, without the words",
      first?.["chat"] === "chat-plain" &&
        first["kind"] === "no-note" &&
        !JSON.stringify(first).includes("shed"),
      JSON.stringify(first ?? null)
    );

    // A chat with a note of more than 200 KB.
    writeFileSync(machine.chatFile("chat-note"), `${userLine(0, PAINT)}\n`);
    const created = await machine.note("chat-note");
    const notePath = machine.noteFile("chat-note");
    const filled = readFileSync(notePath, "utf8")
      .replace(
        "## Goal and current priority\n",
        () => `## Goal and current priority\n\nMain goal: "${PAINT}"\n`
      )
      .replace("## Limits\n", () => `## Limits\n\n${NO_RED}\n`)
      .replace(
        "## Learned\n",
        () =>
          `## Learned\n\n${Array.from({ length: 4000 }, (_, n) => `- Learned ${n}: ${"l".repeat(50)}`).join("\n")}\n`
      );
    writeFileSync(notePath, filled);
    writeFileSync(
      machine.chatFile("chat-note"),
      `${userLine(0, PAINT)}\n${userLine(1, "And the door, in blue.")}\n`
    );
    const noted = await machine.start(hook, "chat-note", "compact");
    const notedText = textOf(noted.out);
    check(
      "a compaction of a chat with a large note gets its limits whole, within the size limit",
      created.code === 0 &&
        filled.length > 200_000 &&
        notedText.includes(`## Limits\n${NO_RED}`) &&
        notedText.includes("And the door, in blue.") &&
        notedText.length <= HARNESS_LIMIT &&
        Buffer.byteLength(notedText, "utf8") <= TEXT_LIMIT,
      `note of ${filled.length} characters, text of ${notedText.length}`,
      noted.ms
    );
    // A worker of that chat compacts: the input names the chat and its file, and the worker.
    const noteBefore = readFileSync(notePath, "utf8");
    const linesBefore = logLines(machine.logFile).length;
    const worker = await machine.start(hook, "chat-note", "compact", {}, { agent_id: "a1b2c3d4" });
    check(
      "a compaction of a worker of that chat gets nothing, and changes neither note nor log",
      worker.code === 0 &&
        worker.out.trim() === "" &&
        readFileSync(notePath, "utf8") === noteBefore &&
        logLines(machine.logFile).length === linesBefore,
      `exit ${worker.code}, ${worker.out.length} characters of output`,
      worker.ms
    );
    const stated = await machine.note("chat-note", "state");
    check(
      "the state command prints far less than the note holds, with its limits",
      stated.code === 0 && stated.out.includes(NO_RED) && stated.out.length < 30_000,
      `exit ${stated.code}, ${stated.out.length} characters printed`,
      stated.ms
    );

    // A chat file of 80 MB without a note.
    const large = largeChat(80);
    writeFileSync(machine.chatFile("chat-large"), large);
    const big = await machine.start(hook, "chat-large", "compact");
    const bigText = textOf(big.out);
    check(
      "a chat file of 80 MB is read within the size limit",
      big.code === 0 &&
        bigText.includes("newest first") &&
        bigText.length <= HARNESS_LIMIT &&
        Buffer.byteLength(bigText, "utf8") <= TEXT_LIMIT,
      `file of ${Math.round(large.length / 1024 / 1024)} MB, text of ${bigText.length} characters`,
      big.ms
    );
    // A chat whose file is empty: what was typed could not be read, which is not "nothing".
    writeFileSync(machine.chatFile("chat-empty"), "");
    const empty = await machine.start(hook, "chat-empty", "compact");
    const emptyText = textOf(empty.out);
    const emptyLine = logLines(machine.logFile).find((line) => line["chat"] === "chat-empty");
    check(
      "a chat whose file is empty is told that it could not be read, and the log says why",
      empty.code === 0 &&
        emptyText.includes("What the person typed here could not be read") &&
        !emptyText.includes("typed nothing") &&
        String(emptyLine?.["reason"] ?? "").includes("holds no line of a chat"),
      `exit ${empty.code}, ${emptyText.length} characters, reason in the log: ${emptyLine?.["reason"] !== undefined}`,
      empty.ms
    );
    check(
      "the log has one line per compaction",
      logLines(machine.logFile).length === 4,
      `${logLines(machine.logFile).length} lines`
    );
  } finally {
    rmSync(machine.home, { recursive: true, force: true });
  }
  return checks;
}

/** For a real chat: sizes, kinds and ids of what it would be handed. Writes nothing. */
async function realChat(chat: string): Promise<Check[]> {
  const logged: Array<Record<string, unknown>> = [];
  const started = performance.now();
  const output = await compactionNoteContext(
    { session_id: chat, source: "compact" },
    { ...realCompactionDeps(), appendLog: (line) => void logged.push({ ...line }) }
  );
  const ms = Math.round(performance.now() - started);
  const text = output?.hookSpecificOutput?.additionalContext ?? "";
  const [line] = logged;
  const task = /Main goal set for this chat: (mt#\d+)/.exec(text)?.[1] ?? null;
  const direction = text.split("\n## ").find((block) => block.startsWith("Direction of ")) ?? "";
  const directionRows = Math.max(0, direction.split("\n").filter(Boolean).length - 1);
  return [
    {
      name: "a real chat gets a text within the size limit",
      ok: text.length > 0 && text.length <= HARNESS_LIMIT,
      detail: JSON.stringify({
        kind: line?.["kind"] ?? null,
        characters: text.length,
        bytes: line?.["bytes"] ?? null,
        // Names of sections and counts of messages: none of the words.
        leftOut: line?.["leftOut"] ?? null,
        mainGoal: line?.["mainGoal"] ?? null,
        task,
        directionRows,
        ...(line?.["kind"] === "failed" ? { reason: line["reason"] } : {}),
      }),
      ms,
    },
  ];
}

async function main(): Promise<number> {
  let chat: string | undefined;
  try {
    ({
      values: { chat },
    } = parseArgs({ options: { chat: { type: "string" } }, allowPositionals: false }));
  } catch (error) {
    console.log(getLoggableErrorSummary(error));
    return 2;
  }
  // The copy Claude Code runs, when it is there; the source it is compiled from otherwise.
  const compiled = join(CHECKOUT, ".claude/hooks/session-start.ts");
  const hook = existsSync(compiled) ? compiled : join(CHECKOUT, ".minsky/hooks/session-start.ts");
  const checks = chat === undefined ? await madeUpChecks(hook) : await realChat(chat);
  const ok = checks.every((check) => check.ok);
  console.log(JSON.stringify({ ok, ...(chat === undefined ? { hook } : {}), checks }, null, 2));
  return ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
