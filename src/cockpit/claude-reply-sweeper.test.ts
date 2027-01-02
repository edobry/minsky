/** The regular look at the folders of chats with a process per reply (mt#7117). */
/* eslint-disable custom/no-real-fs-in-tests -- what is left on the disk is the subject */
import { expect, test } from "bun:test";
import { existsSync } from "fs";
import { chatsAreLoaded } from "./claude-reply-boot";
import { ChatFolder, KEEP_REPLY_MS } from "./claude-reply-folder";
import type { ReplyDriver } from "./claude-reply-driver";
import {
  DrivenSessionRegistry,
  sendDrivenSessionInput,
  startDrivenSession,
  stopDrivenSession,
  TRANSPORT_ID_CLAUDE_PER_REPLY,
} from "./driven-session-host";
import { sweepReplies } from "./claude-reply-sweeper";
import {
  base,
  Cockpit,
  command,
  env,
  folder,
  replyOver,
  root,
  until,
  useStandIn,
} from "./testing/claude-reply-chat";

useStandIn();

const NOW = Date.now();
const LATER = NOW + KEEP_REPLY_MS + 60_000;

test("removes the output of a chat in time, without a restart, and the chat goes on", async () => {
  chatsAreLoaded();
  const registry = new DrivenSessionRegistry();
  const { record } = startDrivenSession({
    cwd: base,
    transportId: TRANSPORT_ID_CLAUDE_PER_REPLY,
    command,
    env,
    registry,
    mcpConfig: null,
  });
  const chat = new ChatFolder(record.localId);
  sendDrivenSessionInput(record, "one");
  await until("the reply is over", () => Boolean(chat.current()?.ended()));
  await sweepReplies({ registry, now: NOW + KEEP_REPLY_MS / 2 });
  expect(chat.current()).not.toBeNull();
  await sweepReplies({ registry, now: LATER });
  expect(existsSync(chat.dir)).toBe(false);

  sendDrivenSessionInput(record, "two");
  await until("the next reply is over", () => Boolean(chat.current()?.ended()));
  expect(record.costHistory.map(({ turnIndex }) => turnIndex)).toEqual([0, 1]);
  (record.proc as ReplyDriver).close();
});

test("a stop that fails is not reported as done", async () => {
  const registry = new DrivenSessionRegistry();
  const { record } = startDrivenSession({
    cwd: base,
    transportId: TRANSPORT_ID_CLAUDE_PER_REPLY,
    command,
    env,
    registry,
    mcpConfig: null,
  });
  expect(stopDrivenSession(record)).toBe(true);
  (record.proc as ReplyDriver).stopReply = () => {
    throw new Error("disk full");
  };
  expect(stopDrivenSession(record)).toBe(false);
  expect(record.status).toBe("spawned");
  (record.proc as ReplyDriver).close();
});

test("removes the output of a chat that nobody has open", async () => {
  chatsAreLoaded();
  const cockpit = new Cockpit();
  cockpit.send("one");
  await replyOver(1);
  await cockpit.die();
  await sweepReplies({ registry: new DrivenSessionRegistry(), root, now: LATER });
  expect(existsSync(folder().dir)).toBe(false);
});
