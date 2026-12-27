#!/usr/bin/env bun
/**
 * Which entries of a checkout's `.codex/hooks.json` Codex will run (mt#4431).
 *
 *   bun scripts/codex-hook-trust-status.ts [--checkout <folder>] [--json]
 *
 * Codex skips an entry the person has not reviewed, or that changed since, and `codex exec` says
 * nothing about it. This asks the installed Codex (`codex app-server`, no model call) for its own
 * answer. Give it the MAIN checkout: in a linked worktree Codex reads the main checkout's list.
 * It works on any `hooks.json`, also on one made by hand.
 *
 * Exit 0: every entry is trusted. 1: at least one is not, or Codex could not be asked.
 * 2: the person's Codex `config.toml` changed while this ran, whether or not Codex answered.
 *
 * It grants no trust. It sends the protocol's handshake and `hooks/list`, no method that writes,
 * and compares a hash of `config.toml` from before the first Codex process and after the last; the
 * file's content is not printed. Starting the app-server is not free of traces: in an empty Codex
 * home, 0.179.0 created its databases and its built-in skills and began to fetch its plugin
 * marketplace. It created no `config.toml`.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { contractVersionNotice } from "../packages/domain/src/compile/targets/codex-hook-contract";
import { generatedMissingMessage } from "./lib/ensure-generated";

const ANSWER_TIMEOUT_MS = 20_000;

/** One hook as `hooks/list` reports it. */
export interface ListedHook {
  /** `<path of hooks.json>:<event>:<group>:<handler>` */
  key: string;
  sourcePath: string;
  /** False when the person switched the hook off; it does not run then, trusted or not. */
  enabled: boolean;
  trustStatus: string;
}

export interface HookListing {
  hooks: ListedHook[];
  /** Codex's own warnings and errors about the hook files it read. */
  problems: string[];
}

/** `codex app-server` over stdio. */
export interface AppServer {
  send(message: { id?: number; method: string; params?: unknown }): void;
  /** Output lines; ends when the process does. */
  lines(): AsyncIterable<string>;
  close(): Promise<void>;
}

export interface TrustCheckDeps {
  readList(path: string): string;
  /** Hash of the person's Codex `config.toml`, or a fixed word when there is none. */
  configDigest(): string;
  /** `null` when it cannot be read. */
  codexVersion(): Promise<string | null>;
  listHooks(checkout: string): Promise<HookListing>;
}

export interface TrustReport {
  list: string;
  /** Why Codex could not be asked. `entries` is empty then. */
  error?: string;
  problems: string[];
  entries: { event: string; script: string; key: string; trust: string }[];
  trusted: number;
  codexVersion: string | null;
  configChanged: boolean;
  exitCode: 0 | 1 | 2;
}

async function answer(lines: AsyncIterator<string>, id: number, method: string): Promise<unknown> {
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    let message: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(next.value);
    } catch {
      // intentional-swallow: a log line between the protocol's messages
      continue;
    }
    if (message.id !== id) continue;
    if (message.error) throw new Error(`${method} failed: ${message.error.message ?? "no reason"}`);
    return message.result;
  }
  throw new Error(`codex app-server ended without answering ${method}`);
}

export async function listCodexHooks(server: AppServer, checkout: string): Promise<HookListing> {
  try {
    const lines = server.lines()[Symbol.asyncIterator]();
    server.send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "minsky-codex-hook-trust-status", version: "1" } },
    });
    await answer(lines, 1, "initialize");
    // The second half of the handshake; it has no answer.
    server.send({ method: "initialized" });
    server.send({ id: 2, method: "hooks/list", params: { cwds: [checkout] } });
    const { data } = (await answer(lines, 2, "hooks/list")) as {
      data: {
        hooks: ListedHook[];
        warnings?: string[];
        errors?: { path: string; message: string }[];
      }[];
    };
    return {
      hooks: data.flatMap((d) => d.hooks),
      problems: data.flatMap((d) => [
        ...(d.warnings ?? []),
        ...(d.errors ?? []).map((e) => `${e.path}: ${e.message}`),
      ]),
    };
  } finally {
    await server.close();
  }
}

/** `PreToolUse` to `pre_tool_use`, as in the trust key. */
const snakeCase = (event: string) =>
  event.replace(/(?!^)[A-Z]/g, (letter) => `_${letter}`).toLowerCase();

const NOT_LISTED = "not listed";

function entryStates(
  list: string,
  hooks: Record<string, { hooks: { command: string }[] }[]>,
  listed: ListedHook[]
): TrustReport["entries"] {
  const states = new Map(
    listed
      .filter((h) => h.sourcePath === list)
      .map((h) => [h.key, h.enabled ? h.trustStatus : "disabled"])
  );
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group, g) =>
      group.hooks.map((handler, h) => {
        const key = `${list}:${snakeCase(event)}:${g}:${h}`;
        return {
          event,
          script: /([\w-]+)\.ts\W*$/.exec(handler.command)?.[1] ?? handler.command,
          key,
          trust: states.get(key) ?? NOT_LISTED,
        };
      })
    )
  );
}

/** Whether the configuration differs now. One that can no longer be read counts as changed. */
function differsFrom(before: string, deps: TrustCheckDeps): boolean {
  try {
    return deps.configDigest() !== before;
  } catch {
    // intentional-swallow: it could be read before Codex ran, so the answer is "changed"
    return true;
  }
}

/**
 * The list's text. A list that is absent or empty is named with the command that writes it. It is
 * not compiled here: the checkout asked about is any folder the person names.
 */
function readGeneratedList(list: string, deps: TrustCheckDeps): string {
  try {
    const text = deps.readList(list);
    if (text.trim().length > 0) return text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new Error(generatedMissingMessage([list]));
}

export async function checkTrust(checkout: string, deps: TrustCheckDeps): Promise<TrustReport> {
  const list = join(checkout, ".codex", "hooks.json");
  const { hooks } = JSON.parse(readGeneratedList(list, deps));
  const report: TrustReport = {
    list,
    problems: [],
    entries: [],
    trusted: 0,
    codexVersion: null,
    configChanged: false,
    exitCode: 1,
  };

  const before = deps.configDigest();
  try {
    report.codexVersion = await deps.codexVersion();
    const listing = await deps.listHooks(checkout);
    report.problems = listing.problems;
    report.entries = entryStates(list, hooks, listing.hooks);
    report.trusted = report.entries.filter((e) => e.trust === "trusted").length;
    if (report.entries.length > 0 && report.trusted === report.entries.length) report.exitCode = 0;
  } catch (error) {
    report.error = getLoggableErrorSummary(error);
  } finally {
    report.configChanged = differsFrom(before, deps);
    if (report.configChanged) report.exitCode = 2;
  }
  return report;
}

export function render(report: TrustReport): string {
  const { entries, trusted } = report;
  const lines: string[] = [];
  if (report.configChanged) {
    lines.push(
      "The person's Codex config.toml changed while this ran. Find out why before a rerun."
    );
  }
  if (report.error !== undefined) {
    lines.push(`Codex could not be asked which entries are trusted: ${report.error}`);
  } else {
    lines.push(
      `${trusted} of ${entries.length} entries in ${report.list} are trusted`,
      ...entries.map((e) => `  ${e.trust.padEnd(NOT_LISTED.length)} ${e.event} ${e.script}`)
    );
    if (entries.length > 0 && entries.every((e) => e.trust === NOT_LISTED)) {
      lines.push(
        "Codex lists nothing from this file. Either this Codex home does not trust this project, " +
          "or the folder is a linked worktree: give the main checkout then."
      );
    } else if (trusted < entries.length) {
      lines.push(
        "Codex does not run the others. Open Codex in this checkout and review with /hooks."
      );
    }
  }
  lines.push(...report.problems.map((p) => `Codex says: ${p}`));
  lines.push(...contractVersionNotice(report.codexVersion));
  return lines.join("\n");
}

function startAppServer(): AppServer {
  const child = Bun.spawn(["codex", "app-server", "--stdio"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    // Ends the output stream, which the reader reports as a missing answer.
    timeout: ANSWER_TIMEOUT_MS,
  });
  return {
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      child.stdin.flush();
    },
    async *lines() {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of child.stdout) {
        rest += decoder.decode(chunk, { stream: true });
        const complete = rest.split("\n");
        rest = complete.pop() ?? "";
        yield* complete;
      }
    },
    async close() {
      child.kill();
      await child.exited;
    },
  };
}

const realDeps: TrustCheckDeps = {
  readList: (path) => readFileSync(path, "utf-8").toString(),
  configDigest() {
    const path = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    try {
      return createHash("sha256").update(readFileSync(path)).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  },
  async codexVersion() {
    const run = Bun.spawnSync(["codex", "--version"], { timeout: ANSWER_TIMEOUT_MS });
    return /\d+\.\d+\.\d+/.exec(run.stdout.toString())?.[0] ?? null;
  },
  listHooks: (checkout) => listCodexHooks(startAppServer(), checkout),
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: { checkout: { type: "string" }, json: { type: "boolean", default: false } },
  });
  try {
    const report = await checkTrust(realpathSync(values.checkout ?? process.cwd()), realDeps);
    console.log(values.json ? JSON.stringify(report, null, 2) : render(report));
    process.exitCode = report.exitCode;
  } catch (error) {
    console.error(`The trust check could not be made: ${getLoggableErrorSummary(error)}`);
    process.exitCode = 1;
  }
}
