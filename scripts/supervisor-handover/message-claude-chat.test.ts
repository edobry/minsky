import { describe, expect, test } from "bun:test";
import { runMessage, type Messenger } from "./message-claude-chat";

const TITLE = "Example supervisor";
const PATH = "/tmp/chat.sock";
const SOURCE = "Source";
const TEXT = "Private message\nSecond line";
const REQUEST = ["--app", "Codex", "--from", SOURCE, "--to", TITLE, "--message", TEXT];
const TARGET = { pid: 34, name: TITLE, sessionId: "chat-123", messagingSocketPath: PATH };
const CONVERSATION = "--conversation";
const EXECUTE = [...REQUEST, CONVERSATION, TARGET.sessionId, "--execute"];

function fixture(...entries: { pid: number; name: string; messagingSocketPath?: string }[]) {
  const files = new Map(entries.map((entry) => [`${entry.pid}.json`, JSON.stringify(entry)]));
  const connections: string[] = [];
  const sends: { path: string; frame: string }[] = [];
  const messenger: Messenger = {
    files: () => [...files.keys(), "34.secret.key"],
    running: () => true,
    read: (file) => {
      const content = files.get(file);
      if (!content) throw new Error("Unexpected file");
      return content;
    },
    isSocket: (path) => path === PATH,
    send: async (path, frame, confirm) => {
      connections.push(path);
      if (!confirm()) return "not-written";
      sends.push({ path, frame });
      return "unconfirmed";
    },
  };
  return { messenger, files, sends, connections };
}

describe("message to a running Claude chat", () => {
  test("execution requires the previewed conversation ID before connecting", async () => {
    const { messenger, connections } = fixture(TARGET);
    const result = await runMessage([...REQUEST, "--execute"], messenger);
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain(CONVERSATION);
    expect(connections).toHaveLength(0);
  });

  test("preview rejects unsafe roster IDs before suggesting a command", async () => {
    const { messenger, connections, files } = fixture(TARGET);
    for (const sessionId of ["chat\nextra", "chat$(other)", "chat --option", "-option"]) {
      files.set(`${TARGET.pid}.json`, JSON.stringify({ ...TARGET, sessionId }));
      const preview = await runMessage(REQUEST, messenger);
      expect(preview.exitCode).toBe(1);
      expect(preview.message).not.toContain(sessionId);
    }
    expect(connections).toHaveLength(0);
  });

  test("the same title cannot redirect a message after preview", async () => {
    const { messenger, files, connections } = fixture(TARGET);
    const preview = await runMessage(REQUEST, messenger);
    expect(preview.exitCode).toBe(0);
    expect(preview.message).toContain(`${CONVERSATION} ${TARGET.sessionId}`);
    files.set(`${TARGET.pid}.json`, JSON.stringify({ ...TARGET, sessionId: "replacement" }));

    const result = await runMessage(EXECUTE, messenger);

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain("changed");
    expect(connections).toHaveLength(0);
  });

  test("an exact title is required even if there is only one partial match", async () => {
    const { messenger, sends } = fixture({ ...TARGET, name: TITLE.toLowerCase() });
    const result = await runMessage(EXECUTE, messenger);
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain("0 running");
    expect(sends).toHaveLength(0);
  });

  test("an unsendable second live match still makes the title ambiguous", async () => {
    const { messenger, sends } = fixture(TARGET, { pid: 56, name: TITLE });
    const result = await runMessage(EXECUTE, messenger);
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain("2 running");
    expect(sends).toHaveLength(0);
  });

  test("preview ignores dead processes and does not open the inbox", async () => {
    const { messenger, sends } = fixture(TARGET, { pid: 56, name: TITLE });
    messenger.running = (pid) => pid === TARGET.pid;
    const result = await runMessage(REQUEST, messenger);
    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("--execute");
    expect(result.message).not.toContain(TEXT);
    expect(sends).toHaveLength(0);
  });

  test("refuses a conversation or socket with another writer under a different title", async () => {
    const { messenger, sends, files } = fixture(TARGET);
    const other = { ...TARGET, pid: 56, name: "Other" };
    files.set("56.json", JSON.stringify({ ...other, messagingSocketPath: "/tmp/other.sock" }));
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    files.set("56.json", JSON.stringify({ ...other, sessionId: "different" }));
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    expect(sends).toHaveLength(0);
  });

  test("rejects malformed live rows, mismatched PIDs and unavailable sockets", async () => {
    const { files, messenger, sends } = fixture(TARGET);
    const other = "56.json";
    files.set(other, "{");
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    files.set(other, JSON.stringify(TARGET));
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    files.delete(other);
    messenger.isSocket = () => false;
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    expect(sends).toHaveLength(0);
  });

  test("an unknown process state cannot turn two matches into one", async () => {
    const { messenger, sends } = fixture(TARGET, { pid: 56, name: TITLE });
    messenger.running = (pid) => {
      if (pid !== TARGET.pid) throw new Error("access denied");
      return true;
    };
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    expect(sends).toHaveLength(0);
  });

  test("refuses a title that becomes ambiguous before the write", async () => {
    const { files, messenger, sends } = fixture(TARGET);
    messenger.isSocket = () => {
      files.set("56.json", JSON.stringify({ ...TARGET, pid: 56 }));
      return true;
    };
    expect((await runMessage(EXECUTE, messenger)).exitCode).toBe(1);
    expect(sends).toHaveLength(0);
  });

  test("requires the sender's app and rejects conflicting targets", async () => {
    const { messenger, sends } = fixture(TARGET);
    expect((await runMessage(EXECUTE.slice(2), messenger)).exitCode).toBe(1);
    expect((await runMessage([...EXECUTE, "--to", TITLE], messenger)).exitCode).toBe(1);
    expect(sends).toHaveLength(0);
  });

  test("sends one attributed frame and keeps a silent write unconfirmed", async () => {
    const { messenger, sends } = fixture(TARGET);
    const result = await runMessage(EXECUTE, messenger);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.path).toBe(PATH);
    expect(sends[0]?.frame.endsWith("\n")).toBe(true);
    expect(JSON.parse(sends[0]?.frame ?? "")).toEqual({
      type: "user",
      message: { role: "user", content: `[from ${SOURCE}, a chat in Codex] ${TEXT}` },
    });
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain("unconfirmed");
    expect(result.message).not.toContain(TEXT);
  });

  test("uncertain transport errors never disclose the payload or cause a retry", async () => {
    const { messenger } = fixture(TARGET);
    let attempts = 0;
    messenger.send = async () => {
      attempts++;
      throw new Error(TEXT);
    };
    const result = await runMessage(EXECUTE, messenger);
    expect(attempts).toBe(1);
    expect(result.exitCode).toBe(2);
    expect(result.message).not.toContain(TEXT);
  });
});
