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
 * Exit 0: every entry is trusted. 1: at least one is not, or the check could not be made.
 * 2: the person's Codex `config.toml` changed while this ran.
 *
 * It grants no trust. It sends the protocol's handshake and `hooks/list`, no method that writes,
 * and compares a hash of `config.toml` from before and after; the file's content is not printed.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { CODEX_CONTRACT_VERSION } from "../packages/domain/src/compile/targets/codex-hook-contract";

const ANSWER_TIMEOUT_MS = 20_000;

/** One hook as `hooks/list` reports it. */
export interface ListedHook {
  /** `<path of hooks.json>:<event>:<group>:<handler>` */
  key: string;
  sourcePath: string;
  currentHash: string;
  trustStatus: string;
  eventName: string;
  command: string;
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
  listHooks(checkout: string): Promise<ListedHook[]>;
}

export interface TrustReport {
  list: string;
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

export async function listCodexHooks(server: AppServer, checkout: string): Promise<ListedHook[]> {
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
    const result = (await answer(lines, 2, "hooks/list")) as { data: { hooks?: ListedHook[] }[] };
    return result.data.flatMap((d) => d.hooks ?? []);
  } finally {
    await server.close();
  }
}

/** `PreToolUse` to `pre_tool_use`, as in the trust key. */
const snakeCase = (event: string) =>
  event.replace(/(?!^)[A-Z]/g, (letter) => `_${letter}`).toLowerCase();

export async function checkTrust(checkout: string, deps: TrustCheckDeps): Promise<TrustReport> {
  const list = join(checkout, ".codex", "hooks.json");
  const { hooks } = JSON.parse(deps.readList(list)) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  const codexVersion = await deps.codexVersion();
  const before = deps.configDigest();
  const listed = await deps.listHooks(checkout);
  const configChanged = deps.configDigest() !== before;

  const states = new Map(
    listed.filter((h) => h.sourcePath === list).map((h) => [h.key, h.trustStatus])
  );
  const entries = Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group, g) =>
      group.hooks.map((handler, h) => {
        const key = `${list}:${snakeCase(event)}:${g}:${h}`;
        return {
          event,
          script: /([\w-]+)\.ts\W*$/.exec(handler.command)?.[1] ?? handler.command,
          key,
          trust: states.get(key) ?? "not listed by Codex",
        };
      })
    )
  );
  const trusted = entries.filter((e) => e.trust === "trusted").length;
  const allTrusted = entries.length > 0 && trusted === entries.length;
  return {
    list,
    entries,
    trusted,
    codexVersion,
    configChanged,
    exitCode: configChanged ? 2 : allTrusted ? 0 : 1,
  };
}

export function render(report: TrustReport): string {
  const { entries, trusted, codexVersion } = report;
  const lines = [
    `${trusted} of ${entries.length} entries in ${report.list} are trusted`,
    ...entries.map((e) => `  ${e.trust.padEnd(10)} ${e.event} ${e.script}`),
  ];
  if (trusted < entries.length) {
    lines.push(
      "Codex does not run the others. Open Codex in this checkout and review with /hooks."
    );
  }
  if (codexVersion !== CODEX_CONTRACT_VERSION) {
    lines.push(
      `Installed Codex: ${codexVersion ?? "version unknown"}. The hook contract was checked against ` +
        `${CODEX_CONTRACT_VERSION} (packages/domain/src/compile/targets/codex-hook-contract.ts).`
    );
  }
  if (report.configChanged) {
    lines.push(
      "The person's Codex config.toml changed while this ran. Find out why before a rerun."
    );
  }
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
