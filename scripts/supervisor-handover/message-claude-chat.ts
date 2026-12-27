#!/usr/bin/env bun
// Local Claude chat metadata and socket framing are version-sensitive. Keep the existing
// writer and its inbound controls in charge. Never read a peer key or resume a chat here.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const USAGE =
  'Use --app APP --from SENDER --to "Exact title" --message TEXT. ' +
  "Repeat with --conversation ID --execute to send.";
const UNCONFIRMED = {
  exitCode: 2,
  message: "Delivery unconfirmed. Verify receipt with the recipient before retrying.",
};
const row = z.object({
  pid: z.number().int().positive(),
  name: z.string().optional(),
  sessionId: z.string().optional(),
  messagingSocketPath: z.string().optional(),
});

interface Target {
  pid: number;
  conversation: string;
  path: string;
}

type Outcome = "not-written" | "unconfirmed";

export interface Messenger {
  files(): string[];
  running(pid: number): boolean;
  read(file: string): string;
  isSocket(path: string): boolean;
  send(path: string, frame: string, confirm: () => boolean): Promise<Outcome>;
}

function parse(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      from: { type: "string" },
      app: { type: "string" },
      to: { type: "string" },
      message: { type: "string" },
      conversation: { type: "string" },
      execute: { type: "boolean" },
    },
  });
  const { from, app, to, message, conversation, execute } = values;
  if (
    tokens.filter((token) => token.kind === "option").length !== Object.keys(values).length ||
    !from?.trim() ||
    !app?.trim() ||
    !to?.trim() ||
    !message?.trim() ||
    (execute && !conversation?.trim()) ||
    /[\r\n\]]/.test(from) ||
    /[\r\n\]]/.test(app)
  ) {
    throw new Error(USAGE);
  }
  return { from, app, to, message, conversation, execute };
}

function select(title: string, messenger: Messenger): Target | string {
  const live: z.infer<typeof row>[] = [];
  for (const file of messenger.files()) {
    const match = /^(\d+)\.json$/.exec(file);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return "Invalid roster PID.";
    if (!messenger.running(pid)) continue;
    const entry = row.parse(JSON.parse(messenger.read(file)));
    if (entry.pid !== pid) return "Roster PID mismatch.";
    live.push(entry);
  }

  // Count by title before validating the socket. A second unsendable chat is still ambiguous.
  const matches = live.filter((entry) => entry.name === title);
  const target = matches[0];
  if (!target || matches.length !== 1) return `${matches.length} running chats with that title.`;
  const { pid, sessionId: conversation, messagingSocketPath: path } = target;
  // The preview embeds this ID in a command. It must be one literal argument.
  if (!conversation || !/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(conversation)) {
    return "Cannot verify the conversation ID.";
  }
  if (!path || !isAbsolute(path) || !messenger.isSocket(path)) {
    return "Cannot verify the target conversation and its local socket.";
  }
  if (
    live.some(
      (other) =>
        other !== target && (other.sessionId === conversation || other.messagingSocketPath === path)
    )
  ) {
    return "Multiple writers share the conversation or socket.";
  }
  return { pid, conversation, path };
}

function unchanged(title: string, messenger: Messenger, previous: Target): boolean {
  try {
    const current = select(title, messenger);
    return (
      typeof current !== "string" &&
      current.pid === previous.pid &&
      current.conversation === previous.conversation &&
      current.path === previous.path
    );
  } catch {
    // A roster change or read failure at connection time cancels the write.
    return false;
  }
}

export async function runMessage(
  args: string[],
  messenger: Messenger
): Promise<{ exitCode: number; message: string }> {
  let input;
  try {
    input = parse(args);
  } catch {
    return { exitCode: 1, message: USAGE };
  }

  let target;
  try {
    target = select(input.to, messenger);
  } catch {
    return { exitCode: 1, message: "Not sent. Could not verify the live chat roster." };
  }
  if (typeof target === "string") return { exitCode: 1, message: `Not sent. ${target}` };
  if (input.conversation !== undefined && input.conversation !== target.conversation) {
    return { exitCode: 1, message: "Not sent. The target conversation changed. Preview again." };
  }
  if (!input.execute) {
    return {
      exitCode: 0,
      message:
        `Preview. One message to chat process ${target.pid}. ` +
        `Repeat with --conversation ${target.conversation} --execute to send.`,
    };
  }

  const content = `[from ${input.from}, a chat in ${input.app}] ${input.message}`;
  const frame = JSON.stringify({ type: "user", message: { role: "user", content } });
  try {
    const outcome = await messenger.send(target.path, `${frame}\n`, () =>
      unchanged(input.to, messenger, target)
    );
    if (outcome === "not-written") {
      return { exitCode: 1, message: "Not sent. Check the chat roster and socket again." };
    }
    return UNCONFIRMED;
  } catch {
    // A transport failure after writing can look identical to a failed submission.
    return UNCONFIRMED;
  }
}

// Retain the local sender's three-second bound. The socket has no known positive receipt.
// Neither a reply (possibly a hold/refusal) nor silence proves the holder acted.
const SOCKET_WAIT_MS = 3_000;
const send: Messenger["send"] = (path, frame, confirm) =>
  new Promise<Outcome>((resolve) => {
    const socket = connect({ path });
    let attempted = false;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(attempted ? "unconfirmed" : "not-written");
    };
    const timer = setTimeout(finish, SOCKET_WAIT_MS);
    socket.once("error", finish);
    socket.once("close", finish);
    socket.once("data", finish);
    socket.once("connect", () => {
      if (socket.destroyed || !confirm()) return finish();
      attempted = true;
      try {
        socket.write(frame);
      } catch {
        finish();
      }
    });
  });

function localMessenger(dir: string): Messenger {
  return {
    files: () => readdirSync(dir),
    read: (file) => {
      const path = join(dir, file);
      if (!lstatSync(path).isFile()) throw new Error("Expected a regular roster file.");
      return readFileSync(path, "utf8");
    },
    running: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
        throw error;
      }
    },
    isSocket: (path) => lstatSync(path).isSocket(),
    send,
  };
}

if (import.meta.main) {
  const messenger = localMessenger(join(homedir(), ".claude", "sessions"));
  const result = await runMessage(Bun.argv.slice(2), messenger);
  if (result.exitCode === 0) console.log(result.message);
  else console.error(result.message);
  process.exitCode = result.exitCode;
}
