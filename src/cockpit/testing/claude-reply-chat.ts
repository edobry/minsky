/**
 * A chat of the per-reply transport (mt#7117) with a stand-in agent, for its tests. Processes,
 * pipes and files are real: how they behave when one side dies is what is tested. A Cockpit that
 * dies is played by a driver that is closed and never touched again, or by leaving the folder as it
 * is at that moment.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChatFolder } from "../claude-reply-folder";
import { ReplyDriver } from "../claude-reply-driver";
import { isPresent } from "../claude-reply-process";
import { ClaudeReplyTransport, findConversationFile } from "../claude-reply-transport";
import type { DriverTransportEvent } from "../driver-transport";

export const LOCAL = "chat-1";
export const REFUSED = "minsky_input_refused";
export const ENDED = "minsky_reply_ended";
const TIMING = {
  pollMs: 10,
  retryMs: 20,
  settleMs: 300,
  startMs: 1500,
  quietMs: 700,
  interruptMs: 400,
  keptMs: 50,
};

export let base: string;
export let root: string;
export let home: string;
export let command: string;
export let env: NodeJS.ProcessEnv;
export let open: Cockpit[];

/** Gives each test of a file a scratch folder, and ends what it started. */
export function useStandIn(): void {
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "claude-reply-"));
    root = join(base, "drives");
    home = join(base, "home");
    command = join(base, "claude");
    mkdirSync(home);
    const agent = join(import.meta.dir, "..", "__fixtures__", "stand-in-claude.ts");
    writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`);
    chmodSync(command, 0o700);
    env = { PATH: process.env["PATH"], CLAUDE_CONFIG_DIR: home };
    open = [];
  });

  afterEach(async () => {
    for (const cockpit of open) await cockpit.die();
    for (const { pid } of starts()) if (isPresent(pid)) process.kill(pid, "SIGKILL");
    rmSync(base, { recursive: true, force: true });
  });
}

export function starts(): Array<{ pid: number }> {
  const path = join(home, "starts.jsonl");
  if (!existsSync(path)) return [];
  return (readFileSync(path, "utf8") as string)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { pid: number });
}

export async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** One Cockpit's view of the chat. */
export class Cockpit {
  readonly events: DriverTransportEvent[] = [];
  readonly transport: ClaudeReplyTransport;
  readonly driver: ReplyDriver;
  private readonly sweep: ReturnType<typeof setInterval> | undefined;
  readonly logStartsAt: string | undefined;

  constructor(
    conversationId?: string,
    timing: Partial<typeof TIMING> = {},
    beforeStart = () => {},
    sweepMs = 20
  ) {
    this.transport = new ClaudeReplyTransport({
      command,
      root,
      timing: { ...TIMING, ...timing },
    });
    const start = {
      localId: LOCAL,
      cwd: base,
      permissionMode: "default" as const,
      mcpConfig: null,
      env,
    };
    const spawned = conversationId
      ? this.transport.spawnResume({ ...start, harnessSessionId: conversationId })
      : this.transport.spawn(start);
    if (!spawned.ok) throw new Error(spawned.reason);
    this.driver = spawned.proc as ReplyDriver;
    this.logStartsAt = spawned.logStartsAt;
    beforeStart();
    this.transport.attach(this.driver, base, (event) => this.events.push(event));
    // Plays the sweep that looks for replies of another Cockpit.
    if (sweepMs) this.sweep = setInterval(() => this.driver.look(), sweepMs);
    open.push(this);
  }

  send(text: string): void {
    expect(this.transport.sendUserTurn(this.driver, text)).toBe(true);
  }

  async die(): Promise<void> {
    clearInterval(this.sweep);
    this.driver.close();
    await this.driver.finished;
  }

  frames(type: string): Array<Record<string, unknown>> {
    return this.events.flatMap((event) =>
      "raw" in event && event.raw["type"] === type ? [event.raw] : []
    );
  }

  answers(): string[] {
    return this.frames("assistant").map(
      (frame) => (frame["message"] as { content: Array<{ text: string }> }).content[0]?.text ?? ""
    );
  }

  costRows(): number[] {
    return this.events.flatMap((event) =>
      event.kind === "turnResult" ? [event.summary.turnIndex] : []
    );
  }
}

export function folder(): ChatFolder {
  return new ChatFolder(LOCAL, root);
}

export function conversation(): string {
  const id = folder().chat()?.conversationId;
  if (!id) throw new Error("no conversation");
  return id;
}

export function savedMessages(): string[] {
  const path = findConversationFile(conversation(), env);
  if (!path) return [];
  return (readFileSync(path, "utf8") as string)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; message: { content: [{ text: string }] } })
    .filter((line) => line.type === "user")
    .map((line) => line.message.content[0].text);
}

export async function replyOver(n: number): Promise<void> {
  await until(`reply ${n} is over`, () => {
    const current = folder().current();
    return current !== null && (current.n > n || (current.n === n && current.ended() !== null));
  });
}

export function noProcessLeft(): boolean {
  return starts().every(({ pid }) => !isPresent(pid));
}
