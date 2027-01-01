/** The compaction note from start to finish, on a made-up chat in a home folder in memory. */
import { describe, expect, test } from "bun:test";

import { messageTime } from "@minsky/domain/compact-note/compact-note";

import { runCompactNote, sinceTime, type CompactNoteIo } from "./compact-note";

/** The moment every run in this file takes for "now". The note prints it in the machine's zone. */
const NOW = new Date(Date.UTC(2026, 11, 1, 12));

const HOME = "/home/someone";
const CHECKOUT = `${HOME}/projects/garden`;
const CHAT = "chat-1";
const TRANSCRIPT = `${HOME}/.claude/projects/-garden/${CHAT}.jsonl`;
const NOTE = `/state/compact-notes/${CHAT}.md`;
const OWN_NOTE = `${HOME}/notes/shed.md`;
const PAINT = "Paint the shed green.";
const DOOR = "And the door.";

const typed = (minute: number, text: string) =>
  `${JSON.stringify({
    type: "user",
    uuid: `u${minute}`,
    timestamp: new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString(),
    origin: { kind: "human" },
    message: { role: "user", content: text },
  })}\n`;

function fake(files: Record<string, string> = {}) {
  const disk = new Map(Object.entries({ [TRANSCRIPT]: typed(0, PAINT), ...files }));
  const printed: string[] = [];
  /** The files written, in the order of the writes. */
  const written: string[] = [];
  const io: CompactNoteIo = {
    read(path) {
      const text = disk.get(path);
      if (text === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return text;
    },
    exists: (path) => [...disk.keys()].some((name) => name === path || name.startsWith(`${path}/`)),
    list: (dir) => {
      const inside = [...disk.keys()].filter((path) => path.startsWith(`${dir}/`));
      return [...new Set(inside.map((path) => path.slice(dir.length + 1).split("/")[0] ?? ""))].map(
        (name) => ({
          name,
          isDirectory: () => !disk.has(`${dir}/${name}`),
          isFile: () => disk.has(`${dir}/${name}`),
        })
      );
    },
    writePrivate(path, text) {
      written.push(path);
      disk.set(path, text);
    },
    appendPrivate(path, text) {
      written.push(path);
      disk.set(path, (disk.get(path) ?? "") + text);
    },
    print: (text) => void printed.push(text),
    env: { CLAUDE_CODE_SESSION_ID: CHAT },
    home: HOME,
    stateDir: "/state",
    checkout: CHECKOUT,
    now: () => NOW,
  };
  /** Run it, and give back the exit code and what this run printed. */
  const run = (...args: string[]) => {
    printed.length = 0;
    return { code: runCompactNote(args, io), output: printed.join("\n") };
  };
  return { disk, run, written, io };
}

const LOG = `/state/compact-notes/${CHAT}.log.md`;
const journal = (count: number, from = 0) =>
  Array.from(
    { length: count },
    (_, n) => `- ${String(from + n).padStart(3, "0")} ${"x".repeat(300)}\n`
  ).join("");
/** Put a text into one section of the note on the made-up disk. */
const fillSection = (disk: Map<string, string>, title: string, body: string) =>
  disk.set(
    NOTE,
    (disk.get(NOTE) ?? "").replace(`## ${title}\n`, () => `## ${title}\n\n${body}`)
  );

describe("saving", () => {
  test("Claude can still find a transcript through a symlinked project", () => {
    const { io, run, disk } = fake();
    const list = io.list;
    io.list = (dir) =>
      list(dir).map((entry) =>
        entry.name === "-garden"
          ? { ...entry, isDirectory: () => false, isFile: () => false }
          : entry
      );
    expect(run().code).toBe(0);
    expect(disk.get(NOTE)).toContain(PAINT);
  });
  test("creates the note of the chat it runs in and prints where it is, not the messages", () => {
    const { disk, run } = fake();

    const { code, output } = run();

    expect(code).toBe(0);
    expect(output).toContain(NOTE);
    expect(output).toContain(TRANSCRIPT);
    expect(output).not.toContain(PAINT);
    expect(disk.get(NOTE)).toContain(PAINT);
  });

  test("a second run adds and prints only what is new", () => {
    const { disk, run } = fake();
    run();
    disk.set(TRANSCRIPT, typed(0, PAINT) + typed(5, DOOR));

    const { output } = run();

    expect(output).toContain(DOOR);
    expect(output).not.toContain(PAINT);
    expect(disk.get(NOTE)).toContain(DOOR);
  });

  test("goes on with a note the chat keeps elsewhere, also when it is named only once", () => {
    const { disk, run } = fake({ [OWN_NOTE]: "# Shed\n\n## Limits\n\n- No red.\n" });
    run("--note", OWN_NOTE);
    disk.set(TRANSCRIPT, typed(0, PAINT) + typed(5, DOOR));

    expect(run().output).toContain(OWN_NOTE);
    expect(disk.get(NOTE)).toBe(`${OWN_NOTE}\n`);
    expect(disk.get(OWN_NOTE)).toContain("- No red.");
    expect(disk.get(OWN_NOTE)).toContain(DOOR);
  });

  test("never replaces a note by a pointer to another one", () => {
    const { disk, run } = fake({ [OWN_NOTE]: "# Shed\n" });
    run();
    const before = disk.get(NOTE) ?? "no note";

    expect(run("--note", OWN_NOTE).code).toBe(2);
    expect(disk.get(NOTE)).toBe(before);
  });

  test("refuses a note inside a repository, where the words could be committed", () => {
    const inRepo = `${HOME}/code/notes/shed.md`;
    const { disk, run } = fake({ [inRepo]: "# Shed\n", [`${HOME}/code/.git/HEAD`]: "" });

    expect(run("--note", inRepo)).toMatchObject({ code: 2 });
    expect(disk.get(inRepo)).toBe("# Shed\n");
  });

  test("a pointer to a note that is gone is an error, and no second note is started", () => {
    const { disk, run } = fake({ [NOTE]: `${OWN_NOTE}\n` });

    expect(run()).toMatchObject({ code: 2 });
    expect(disk.get(NOTE)).toBe(`${OWN_NOTE}\n`);
  });

  test("a chat without a transcript is an error, not an empty note", () => {
    const { disk, run } = fake();

    expect(run("--chat", "other").code).toBe(2);
    expect(disk.size).toBe(1);
  });

  test.each(["", "no transcript\n"])(
    "a chat's file that cannot be read is an error: %p",
    (text) => {
      const { disk, run } = fake({ [TRANSCRIPT]: text });

      expect(run().code).toBe(2);
      expect(disk.has(NOTE)).toBe(false);
    }
  );

  test("a broken copy of the chat's file is named and skipped when another one is good", () => {
    const broken = `${HOME}/.claude/projects/-another/${CHAT}.jsonl`;
    const { disk, run } = fake({ [broken]: "" });

    const { code, output } = run();

    expect(code).toBe(0);
    expect(output).toContain(`Skipped: ${broken}`);
    expect(disk.get(NOTE)).toContain(PAINT);
  });

  test("says how many messages only the note still holds, and check accepts their words", () => {
    const { disk, run } = fake();
    run();
    const filled = (disk.get(NOTE) ?? "").replace(/^(## (?!Typed).*)$/gm, (heading) =>
      heading.startsWith("## Goal") ? `${heading}\n\nMain goal: "${PAINT}"` : `${heading}\n\nNone.`
    );
    disk.set(NOTE, filled);
    disk.set(TRANSCRIPT, typed(5, DOOR));

    const { output } = run();

    expect(output).toContain("2 messages typed by the person, 1 of them new in the note.");
    expect(output).toContain("1 of them only in the note");
    expect(run("check").code).toBe(0);
    expect(disk.get(NOTE)).toContain(`| ${PAINT}`);
  });
});

describe("a chat in which the person typed nothing", () => {
  const sent = JSON.stringify({
    type: "user",
    isMeta: true,
    origin: { kind: "peer", from: "local_1", name: "Garden" },
    message: { role: "user", content: "Look after the shed." },
  });
  const notice = JSON.stringify({
    type: "user",
    origin: { kind: "task-notification" },
    message: { role: "user", content: "Worker a1 is done." },
  });
  const files = { [TRANSCRIPT]: `${sent}\n${notice}\n` };

  test("gets a note, and hears that nothing was found, where, and who opened the chat", () => {
    const { disk, run } = fake(files);

    const { code, output } = run();

    expect(code).toBe(0);
    expect(output).toContain(`The person typed nothing in ${TRANSCRIPT}.`);
    expect(output).toContain("Garden (local_1)");
    expect(disk.get(NOTE)).toContain(`None found, last looked ${messageTime(NOW.toISOString())}.`);
    expect(disk.get(NOTE)).toContain("## Limits");
  });

  test("check asks where the goal comes from, and passes once the note says so", () => {
    const { disk, run } = fake(files);
    run();
    const fill = (goal: string) =>
      (disk.get(NOTE) ?? "").replace(/^(## (?!Typed).*)$/gm, (heading) =>
        heading.startsWith("## Goal") ? `${heading}\n\n${goal}` : `${heading}\n\nNone.`
      );
    // Updating test expectation: the goal stands on the marked line `Main goal: ...` now,
    // where `via Garden: "..."` alone passed before.
    const [bare, sourced] = [
      fill("Look after the shed."),
      fill(`Main goal: via Garden: "${PAINT}"`),
    ];

    disk.set(NOTE, bare);
    expect(run("check")).toMatchObject({
      code: 1,
      output: expect.stringContaining('via <chat>: "words"'),
    });

    disk.set(NOTE, sourced);
    expect(run("check")).toMatchObject({
      code: 0,
      output: expect.stringContaining(`run: bun ${CHECKOUT}/scripts/compact-note.ts `),
    });
  });
});

describe("--since", () => {
  test("prints the messages from that time on", () => {
    const { run } = fake({ [TRANSCRIPT]: typed(0, PAINT) + typed(5, DOOR) });

    const { output } = run("--since", "2026-12-01T09:03:00Z");

    expect(output).toContain(DOOR);
    expect(output).not.toContain(PAINT);
  });

  test.each(["19:00", "2026-03-14 16:20 CET", "yesterday", "2026-13-40 10:00", ""])(
    'a time that cannot be read is an error, never "no messages": %p',
    (time) => {
      const { code, output } = fake().run("--since", time);

      expect(code).toBe(2);
      expect(output).toContain("Cannot read --since");
    }
  );

  test("a bare date means midnight here", () => {
    expect(sinceTime("2026-12-01")).toBe(new Date(2026, 11, 1).getTime());
  });
});

describe("check", () => {
  test("names what is missing and gives no command", () => {
    const { run } = fake();
    run();

    const { code, output } = run("check");

    expect(code).toBe(1);
    expect(output).toContain("Empty: Goal");
    expect(output).not.toContain("/compact ");
  });

  test("gives the goal, the counts, the note and one command", () => {
    const { disk, run } = fake();
    run();
    const filled = (disk.get(NOTE) ?? "").replace(/^(## (?!Typed).*)$/gm, (heading) =>
      heading.startsWith("## Goal") ? `${heading}\n\nMain goal: "${PAINT}"` : `${heading}\n\nNone.`
    );
    disk.set(NOTE, filled.replace("## Timers\n\nNone.", "## Timers\n\n- 18:00: close the shed"));

    const { code, output } = run("check");

    expect(code).toBe(0);
    expect(output).toContain(`Main goal: "${PAINT}"`);
    expect(output).toContain("1 timers");
    expect(output.split("\n").filter((line) => line.startsWith("/compact "))).toHaveLength(1);
    expect(output).toContain(`Note: ${NOTE}`);
  });

  test("needs a note", () => {
    expect(fake().run("check").code).toBe(2);
  });
});

describe("a list of what runs that became a journal", () => {
  test("is shortened at the next run, the log written first, and the run says so", () => {
    const { disk, run, written } = fake();
    run();
    fillSection(disk, "Running", journal(60));
    written.length = 0;

    const { output } = run();
    const [, moved = "0"] = /Moved (\d+) entries of "Running" to/.exec(output) ?? [];

    expect(Number(moved)).toBeGreaterThan(40);
    expect(output).toContain(`entries of "Running" to ${LOG}`);
    expect(written).toEqual([LOG, NOTE]);
    expect(disk.get(LOG)).toContain("- 030 ");
    expect(disk.get(NOTE)).not.toContain("- 030 ");
    expect(disk.get(NOTE)).toContain("- 000 ");
    expect(disk.get(NOTE)).toContain("- 059 ");
  });

  test("a later run adds to the log, and a run with nothing to move writes nothing", () => {
    const { disk, run, written } = fake();
    run();
    fillSection(disk, "Running", journal(60));
    run();
    const first = disk.get(LOG) ?? "";
    written.length = 0;

    run();
    const afterIdleRun = [...written];
    fillSection(disk, "Running", journal(30, 100));
    run();

    expect(afterIdleRun).toEqual([]);
    expect(first).toContain("- 030 ");
    expect(disk.get(LOG)).toStartWith(first);
    expect(disk.get(LOG)).toContain("- 110 ");
  });
});

describe("state", () => {
  test("saves like a plain run, and prints the new messages and the note's sections", () => {
    const { disk, run } = fake();
    run();
    fillSection(disk, "Limits", "- No red.\n");
    disk.set(TRANSCRIPT, typed(0, PAINT) + typed(5, DOOR));

    const { code, output } = run("state");

    expect(code).toBe(0);
    expect(output).toContain(`Note: ${NOTE}`);
    expect(output).toContain("2 messages typed by the person, 1 of them new in the note:");
    expect(output).toContain(`| typed | ${DOOR}`);
    expect(output).not.toContain(`| typed | ${PAINT}`);
    expect(disk.get(NOTE)).toContain(DOOR);
    expect(output).toContain("## Limits\n\n- No red.\n");
    expect(output.match(/^## /gm)).toHaveLength(12);
    expect(output).toContain('Not printed: "Typed by the person" (');
  });

  test("prints far less than a note with a journal holds, all of its limits, and the log", () => {
    const limits = Array.from({ length: 300 }, (_, n) => `- limit ${n}.`).join("\n");
    const { disk, run } = fake();
    run();
    fillSection(disk, "Limits", `${limits}\n`);
    fillSection(disk, "Running", journal(1200));

    const { output } = run("state");

    expect((disk.get(LOG) ?? "").length).toBeGreaterThan(360_000);
    expect(output.length).toBeLessThan(20_000);
    expect(output).toContain(limits);
    expect(output).toContain(`Log of entries moved out of "Running": ${LOG}`);
  });

  test("takes no other option", () => {
    expect(fake().run("state", "--since", "2026-12-01")).toMatchObject({
      code: 2,
      output: expect.stringContaining("Usage:"),
    });
  });
});

test("an unknown option is an error with the usage", () => {
  expect(fake().run("--sinse", "2026-12-01")).toMatchObject({
    code: 2,
    output: expect.stringContaining("Usage:"),
  });
});

describe("Codex rollouts", () => {
  const id = "019a0000-1234-7000-abcd-1234567890ab";
  const ambient = { CODEX_THREAD_ID: id };
  const relative = `sessions/2026/12/01/rollout-2026-12-01T09-00-00-${id}.jsonl`;
  const file = `${HOME}/.codex/${relative}`;
  const entry = `/state/compact-notes/${id}.md`;
  const header = JSON.stringify({ type: "session_meta", payload: { id, source: "vscode" } });
  const record = (payload: object) =>
    JSON.stringify({ type: "response_item", timestamp: NOW.toISOString(), payload });
  const excluded = "Never copy this";
  const message = record({
    type: "message",
    role: "user",
    content: [excluded, PAINT].map((text) => ({ type: "input_text", text })),
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: ["agents_md", "user.text"],
      content_item_metadata: [
        { provenance: { type: "developer" } },
        { provenance: { type: "user" } },
      ],
    },
  });
  const rollout = [
    header,
    message,
    record({ type: "function_call", arguments: excluded }),
    record({ type: "function_call_output", name: "send_message_to_thread", output: excluded }),
    record({ type: "message", role: "user", content: excluded }),
    JSON.stringify({ type: "compacted", payload: { message: excluded } }),
  ].join("\n");

  test.each(["unknown", "developer"])("keeps one send across an intervening %s part", (writer) => {
    const mixed = record({
      type: "message",
      role: "user",
      content: [PAINT, excluded, DOOR].map((text) => ({ type: "input_text", text })),
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: ["user", writer, "user"].map((type) => ({ provenance: { type } })),
      },
    });
    const { run, disk } = fake({ [file]: `${header}\n${mixed}` });
    expect(run("--chat", id).output).toContain("1 messages typed by the person");
    expect(disk.get(entry)).toContain(`| typed | ${PAINT}\n  ${DOOR}`);
    expect(disk.get(entry)).not.toContain(excluded);
  });

  test("updates a linked note once per send, even for identical sends in the same minute", () => {
    const { disk, io, run } = fake({ [file]: rollout, [OWN_NOTE]: "# Shed\n" });
    io.env = ambient;
    expect(run("--note", OWN_NOTE).code).toBe(0);
    expect(disk.get(entry)).toBe(`${OWN_NOTE}\n`);
    disk.set(file, `${rollout}\n${message}`);
    expect(run("state").output).toContain("2 messages typed by the person, 1 of them new");
    expect(run("--chat", id).output).toContain("0 of them new");
    const note = disk.get(OWN_NOTE) ?? "";
    expect(note.split(`${messageTime(NOW.toISOString())} | typed | ${PAINT}`)).toHaveLength(3);
    expect(note).not.toContain(excluded);
    disk.set(
      OWN_NOTE,
      note.replace(/^(## (?!Typed).*)$/gm, (heading) =>
        heading.startsWith("## Goal")
          ? `${heading}\n\nMain goal: "${PAINT}"`
          : `${heading}\n\nNone.`
      )
    );
    const check = run("check", "--chat", id);
    expect(check.code).toBe(0);
    expect(check.output).toContain(`bun ${CHECKOUT}/scripts/compact-note.ts state --chat ${id}`);
    expect(check.output).toContain(`${CHECKOUT}/.minsky/skills/smart-compact/SKILL.md`);
    expect(check.output).not.toContain("/compact ");
    expect(check.output).not.toContain(".claude/");
  });

  test("requires explicit selection between hosts and uses CODEX_HOME", () => {
    const { io, run, written } = fake({ [`${HOME}/custom/${relative}`]: rollout });
    io.env = { ...io.env, ...ambient, CODEX_HOME: `${HOME}/custom` };
    expect(run().code).toBe(2);
    expect(written).toEqual([]);
    expect(run("--chat", id).code).toBe(0);
    expect(run("--chat", CHAT).code).toBe(0);
    expect(written).toEqual([entry, NOTE]);
  });

  test.each([
    ["missing", {}],
    [
      "continuation only",
      { [file.replace(id, `${id}_019a0000-1234-7000-abcd-1234567890ac`)]: rollout },
    ],
    [
      "primary plus continuation",
      {
        [file]: rollout,
        [file.replace(id, `${id}_019a0000-1234-7000-abcd-1234567890ac`)]: rollout,
      },
    ],
    ["wrong header", { [file]: rollout.replace(id, CHAT) }],
    ["no header", { [file]: message }],
    ["conflicting header", { [file]: `${rollout}\n${header.replace(id, CHAT)}` }],
    ["broken", { [file]: `${header}\n{` }],
    ["duplicate", { [file]: rollout, [file.replace("T09", "T10")]: rollout }],
    ["both hosts", { [file]: rollout, [TRANSCRIPT.replace(CHAT, id)]: typed(0, DOOR) }],
    ["outside date folders", { [file.replace("/12/", "/other/")]: rollout }],
    [
      "continuation suffix",
      { [file.replace(id, `019a0000-1234-7000-abcd-1234567890ac_${id}`)]: rollout },
    ],
  ] as const)("leaves a note and its pointer untouched for %s", (_, files) => {
    const { run, written } = fake({ ...files, [OWN_NOTE]: "# Shed\n" });
    expect(run("--chat", id, "--note", OWN_NOTE).code).toBe(2);
    expect(written).toEqual([]);
  });

  test("an unreadable rollout never overwrites a linked note", () => {
    const { io, run, written } = fake({
      [file]: rollout,
      [entry]: OWN_NOTE,
      [OWN_NOTE]: "# Shed\n",
    });
    io.env = ambient;
    const read = io.read;
    io.read = (path) => {
      if (path === file) throw new Error("permission denied");
      return read(path);
    };
    expect(run("state").code).toBe(2);
    expect(written).toEqual([]);
  });

  test("an ambient Codex id never falls through to a Claude copy", () => {
    const { io, run, written } = fake({ [TRANSCRIPT.replace(CHAT, id)]: typed(0, DOOR) });
    io.env = ambient;
    expect(run().code).toBe(2);
    expect(written).toEqual([]);
  });

  test("refuses path components and incomplete Codex identities before writing", () => {
    const { run, written, io } = fake({ [file]: rollout });
    io.env = { CODEX_THREAD_ID: CHAT };
    expect(run().code).toBe(2);
    expect(run("--chat", "../bad").code).toBe(2);
    expect(written).toEqual([]);
  });
});
