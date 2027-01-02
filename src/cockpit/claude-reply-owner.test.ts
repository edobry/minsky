/** One Cockpit owns the trial chats of a state folder (mt#7117). The others here are real processes. */
/* eslint-disable custom/no-real-fs-in-tests -- the file that says who owns them is the subject */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pickUpReplies, stopUnopenedChat } from "./claude-reply-boot";
import { ChatFolder } from "./claude-reply-folder";
import { claimTrialChats, ownsTrialChats } from "./claude-reply-owner";
import { identityOf } from "./claude-reply-process";

let root: string;
let others: Bun.Subprocess[];

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), "claude-owner-")), "drives");
  others = [];
});

afterEach(async () => {
  for (const other of others) {
    other.kill("SIGKILL");
    await other.exited;
  }
  rmSync(join(root, ".."), { recursive: true, force: true });
});

/** Another program, written down as the owner. */
async function otherOwner(startedAt?: string): Promise<Bun.Subprocess> {
  const other = Bun.spawn(["sleep", "60"]);
  others.push(other);
  const identity = await identityOf(other.pid);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, ".owner-4"), `${other.pid} ${startedAt ?? identity?.startedAt}`);
  return other;
}

describe("owning the trial chats", () => {
  test("the first one gets them, and keeps them", async () => {
    expect(ownsTrialChats(root)).toBe(false);
    expect(await Promise.all([claimTrialChats(root), claimTrialChats(root)])).toEqual([true, true]);
    expect(ownsTrialChats(root)).toBe(true);
  });

  test("not while another Cockpit has them, and when that one was killed", async () => {
    const other = await otherOwner();
    expect(await claimTrialChats(root)).toBe(false);
    expect(ownsTrialChats(root)).toBe(false);
    other.kill("SIGKILL");
    await other.exited;
    expect(await claimTrialChats(root)).toBe(true);
    expect(readdirSync(root)).toEqual([".owner-5"]);
  });

  test("a pid that went to another program does not count", async () => {
    await otherOwner("Thu Jan 1 00:00:00 2026");
    expect(await claimTrialChats(root)).toBe(true);
  });

  test("of several that start at once after a crash, one gets them", async () => {
    const other = await otherOwner();
    other.kill("SIGKILL");
    await other.exited;
    const code = `
      const { claimTrialChats } = await import(${JSON.stringify(join(import.meta.dir, "claude-reply-owner.ts"))});
      await Bun.write(Bun.stdout, String(await claimTrialChats(${JSON.stringify(root)})));
      await Bun.sleep(2500);`;
    const setup = join(import.meta.dir, "../../tests/setup.ts");
    const rivals = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "--preload", setup, "-e", code], {
        stdout: "pipe",
        stderr: "ignore",
      })
    );
    const said = await Promise.all(rivals.map((rival) => new Response(rival.stdout).text()));
    expect(said.filter((text) => text.includes("true"))).toHaveLength(1);
    expect(said.filter((text) => text.includes("false"))).toHaveLength(3);
  }, 20_000);
});

test("a Cockpit that does not own them opens, stops and removes nothing", async () => {
  const other = await otherOwner();
  const chat = new ChatFolder("theirs", root);
  chat.open(crypto.randomUUID());
  chat.enqueue({ id: crypto.randomUUID(), text: "one", line: "{}" });
  const asked: string[] = [];
  const deps = {
    root,
    isSaved: async () => false,
    resume: async (localId: string) => {
      asked.push(localId);
      return { outcome: "resumed" };
    },
    now: Date.now() + 5 * 24 * 60 * 60 * 1000,
  };
  expect(await pickUpReplies(deps)).toEqual({ ok: true, chats: [] });
  expect(stopUnopenedChat("theirs", root)).toBe("failed");
  expect(asked).toEqual([]);
  expect(chat.waiting()).toHaveLength(1);

  other.kill("SIGKILL");
  await other.exited;
  expect((await pickUpReplies(deps)).chats).toEqual([{ localId: "theirs", result: "opened" }]);
});

test("where the trial was never used, nothing is made", async () => {
  const deps = { root, isSaved: async () => false, resume: async () => ({ outcome: "resumed" }) };
  expect(await pickUpReplies(deps)).toEqual({ ok: true, chats: [] });
  expect(readdirSync(join(root, ".."))).toEqual([]);
});
