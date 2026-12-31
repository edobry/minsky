/**
 * `ClaudeReplyTransport` (mt#7117, ADR-047 amendment of 2026-12-31): a trial, off by default, in
 * which a chat has a Claude process only while it replies. The process gets a named pipe as input
 * and a file as output, so it runs on when the Cockpit's server ends, and the next server finds it
 * again. Between replies a chat has no process and holds no memory.
 *
 * It is the same genuine `claude` binary under the same sign-in as ./claude-transport.ts, with the
 * same arguments plus the receipt for each message.
 *
 * @see ./claude-reply-driver.ts — runs the replies
 * @see ./claude-reply-folder.ts — what is on disk
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import { readConfiguredAnthropicApiKey } from "@minsky/domain/credentials/anthropic-api-key";
import { buildDrivenSessionArgs, buildResumeSessionArgs, CLAUDE_BINARY } from "./claude-argv";
import { missingCwdReason, probeSpawnCwd } from "./claude-cwd-preflight";
import { ChatFolder } from "./claude-reply-folder";
import { ReplyDriver, type ReplyDriverOptions } from "./claude-reply-driver";
import { resolveEnvForAuthMode, resolveMcpConfigForSpawn } from "./claude-spawn-inputs";
import { buildInputContent } from "./claude-transport-parsing";
import {
  TRANSPORT_ID_CLAUDE_PER_REPLY,
  type DriverTransport,
  type DriverTransportEvent,
  type DriverTransportResumeOptions,
  type DriverTransportSpawnResult,
  type DriverTransportStartOptions,
  type DrivenInputImage,
  type ProcessLike,
} from "./driver-transport";

/** Claude's own file of a conversation. Null while Claude has not written one. */
export function findConversationFile(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const root = join(env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), "projects");
  if (!existsSync(root)) return null;
  for (const project of readdirSync(root) as string[]) {
    const path = join(root, project, `${conversationId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

export interface ClaudeReplyTransportOptions {
  command?: string;
  getAnthropicApiKey?: () => string | null;
  /** Where the folders of the chats are (test seam). */
  root?: string;
  timing?: ReplyDriverOptions["timing"];
}

export class ClaudeReplyTransport implements DriverTransport {
  readonly id = TRANSPORT_ID_CLAUDE_PER_REPLY;

  constructor(private readonly opts: ClaudeReplyTransportOptions = {}) {}

  spawn(opts: DriverTransportStartOptions): DriverTransportSpawnResult {
    return this.open(opts, opts.localId ?? randomUUID(), randomUUID());
  }

  spawnResume(opts: DriverTransportResumeOptions): DriverTransportSpawnResult {
    const { harnessSessionId, localId = harnessSessionId, nextCostRow = 0 } = opts;
    return this.open(opts, localId, harnessSessionId, nextCostRow);
  }

  /** Opens the chat. A process is started for the first message, or was left running. */
  private open(
    opts: DriverTransportStartOptions,
    localId: string,
    conversationId: string,
    nextCostRow?: number
  ): DriverTransportSpawnResult {
    if (probeSpawnCwd(opts.cwd) === "missing") {
      const reason = missingCwdReason(opts.cwd);
      log.error(`[driven-session] not opening ${localId} — ${reason}`);
      return { ok: false, reason };
    }
    const command = this.opts.command ?? CLAUDE_BINARY;
    const environment = () =>
      resolveEnvForAuthMode(
        opts.authMode,
        opts.env,
        this.opts.getAnthropicApiKey ?? readConfiguredAnthropicApiKey,
        `reply ${localId}`
      ) ?? process.env;
    // A missing key is refused now, not with the first message.
    environment();
    const mcpConfig =
      opts.mcpConfig === undefined
        ? resolveMcpConfigForSpawn(opts.cwd, opts.mcpServerNames, `reply ${localId}`)
        : opts.mcpConfig;
    const { permissionMode, model, cwd } = opts;
    // Resolves a registry name to the full one. A resumed chat already has the full name.
    const first = buildDrivenSessionArgs(permissionMode, model, mcpConfig);
    const fullModel = model ? first[first.indexOf("--model") + 1] : undefined;

    const folder = new ChatFolder(localId, this.opts.root);
    folder.open(conversationId, nextCostRow);
    const last = folder.current();
    const running = last && !last.ended() ? last : null;
    const pending = [...(running?.messages() ?? []), ...folder.waiting()];
    const driver = new ReplyDriver({
      folder,
      conversationId,
      timing: this.opts.timing,
      command: () => {
        if (probeSpawnCwd(cwd) === "missing") throw new Error(missingCwdReason(cwd));
        const env = environment();
        const args = findConversationFile(conversationId, env)
          ? buildResumeSessionArgs(permissionMode, conversationId, fullModel, mcpConfig)
          : [...first, "--session-id", conversationId];
        return { command, args: [...args, "--replay-user-messages"], cwd, env };
      },
      conversationHas: (messageId) => {
        const path = findConversationFile(conversationId, opts.env);
        return path !== null && (readFileSync(path, "utf8") as string).includes(messageId);
      },
    });
    return {
      ok: true,
      proc: driver,
      argv: first,
      ...(running ? { logStartsAt: running.meta().startedAt } : {}),
      ...(pending.length > 0
        ? {
            logStartsWith: pending
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ text }) => text),
          }
        : {}),
    };
  }

  attach(proc: ProcessLike, _cwd: string, onEvent: (event: DriverTransportEvent) => void): void {
    if (proc instanceof ReplyDriver) proc.attach(onEvent);
  }

  sendUserTurn(proc: ProcessLike, text: string, images: readonly DrivenInputImage[] = []): boolean {
    const content = buildInputContent(text, images);
    if (content.length === 0 || !(proc instanceof ReplyDriver)) return false;
    const id = randomUUID();
    try {
      proc.send(
        id,
        text,
        JSON.stringify({ type: "user", uuid: id, message: { role: "user", content } })
      );
    } catch (err) {
      log.error(`[driven-session] could not keep a message: ${getLoggableErrorSummary(err)}`);
      return false;
    }
    return true;
  }

  stopReply(proc: ProcessLike): "done" | "failed" {
    try {
      if (proc instanceof ReplyDriver) proc.stopReply();
      return "done";
    } catch (err) {
      log.error(`[driven-session] could not stop a reply: ${getLoggableErrorSummary(err)}`);
      return "failed";
    }
  }

  /** Ends the chat. The host only gets here for a transport that cannot stop a reply alone. */
  stop(proc: ProcessLike): void {
    if (proc instanceof ReplyDriver) proc.endChat();
  }

  isAlive(proc: ProcessLike): boolean {
    return proc instanceof ReplyDriver && proc.open;
  }
}
