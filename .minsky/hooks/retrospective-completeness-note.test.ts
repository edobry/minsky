/* eslint-disable custom/no-real-fs-in-tests -- "at most one note per retrospective" is a property of the real per-session store roundtrip (turn-end-scan-store.ts writes JSON files); these tests run it in an isolated mkdtemp dir, the precedent turn-end-retro-scan.test.ts set */
// The note the completeness check sends (mt#6093): when it speaks, what it
// says, and that it says it once. Every transcript here is made up.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assess,
  buildNote,
  buildNotes,
  closingTextOf,
  hasSection,
  NOTE_LIVE,
  parseTriageLevel,
  run,
} from "./retrospective-completeness-detector";
import type { TranscriptLine } from "./transcript";

const FULL_PARTS = `## Retrospective: the widget count was reported wrong

### Triage
Process failure — a required check was skipped.

### Incident
The count was off by one.

### Agent error (cognitive)
Verification Error.

### Failure mode: verification gap
Nothing compared the two numbers.

### Root cause
The count came from a cached page.

### Recurrence check
No earlier instance found.

### Fixes
1. **check** [tier: CI check]: compare the two numbers.

### Verification
Yes, the comparison would have failed.
`;

const NO_VERIFICATION = FULL_PARTS.replace(/### Verification[\s\S]*$/, "");

const COMPRESSED = `**Correction noted**: verification error, I quoted a stale widget count.
**Fix**: the count is corrected in the report.
**Memory saved**: no — a one-off.`;

const WIDGET_RETRO = "/tmp/widget-retro.md";
const NOTES_RETRO = "/tmp/notes/2-retro-widget.md";
const SAY_WHERE = "where the full version is";
const ASK_RETRO = "please run a retrospective";
const MISSING = "missing_sections";

let uuid = 0;
function prompt(text: string): TranscriptLine {
  uuid += 1;
  return {
    type: "user",
    uuid: `prompt-${uuid}`,
    message: { role: "user", content: text },
  } as unknown as TranscriptLine;
}
function say(text: string): TranscriptLine {
  return {
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  } as unknown as TranscriptLine;
}
function call(id: string, name: string, input: Record<string, unknown>): TranscriptLine {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  } as unknown as TranscriptLine;
}
const skill = (id: string): TranscriptLine => call(id, "Skill", { skill: "retrospective" });
/** A write call with the result that says what became of it. */
function write(
  id: string,
  name: string,
  args: Record<string, unknown>,
  result: unknown = { success: true }
): TranscriptLine[] {
  const content = typeof result === "string" ? result : JSON.stringify(result);
  return [
    call(id, name, args),
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    } as unknown as TranscriptLine,
  ];
}
const heredoc = (path: string, body: string): TranscriptLine[] =>
  write("w1", "Bash", { command: `cat > ${path} <<'EOF'\n${body}\nEOF` }, "");

const input = {
  transcript_path: "/unused.jsonl",
  session_id: "note-test",
} as unknown as Parameters<typeof run>[0];
const ctx = (lines: TranscriptLine[]): Parameters<typeof run>[1] =>
  ({ transcriptLines: lines }) as unknown as Parameters<typeof run>[1];

let storeDir: string;
beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), "mt6093-retro-note-"));
});
afterEach(() => {
  rmSync(storeDir, { recursive: true, force: true });
});

describe("how a part is recognised", () => {
  test("a bold lead-in counts like a heading", () => {
    expect(hasSection("**Incident.** The count was off.", "Incident")).toBe(true);
    expect(hasSection("**Root cause, one level down.** A cache.", "Root cause")).toBe(true);
    expect(hasSection("- **Fix** — corrected.", "Fixes")).toBe(true);
  });

  test("a combined heading counts for both parts", () => {
    const text = "### Agent error / failure mode\nVerification Error; enforcement gap.";
    expect(hasSection(text, "Agent error")).toBe(true);
    expect(hasSection(text, "Failure mode")).toBe(true);
  });

  test("two bold labels on one line both count", () => {
    const text = "**Agent error —** Assumption Error. **Structural gap —** none enforced it.";
    expect(hasSection(text, "Agent error")).toBe(true);
    expect(hasSection(text, "Failure mode")).toBe(true);
  });

  test("the question the Failure mode part answers counts as that part", () => {
    expect(hasSection("**Why nothing caught it.** No check reads it.", "Failure mode")).toBe(true);
    expect(hasSection("**Why the guard missed it.** Out of scope.", "Failure mode")).toBe(true);
    expect(hasSection("**Why it matters.** It was caught late.", "Failure mode")).toBe(false);
  });

  test("the error type named 'Verification Error' is not the Verification part", () => {
    expect(
      hasSection("### Agent error\n**Verification Error.** I did not look.", "Verification")
    ).toBe(false);
  });

  test("the question the Verification part answers counts as that part", () => {
    expect(hasSection("**Would this have prevented it?** Yes.", "Verification")).toBe(true);
  });

  test("an Escalation part shows the recurrence check ran", () => {
    expect(hasSection("### Escalation\n**Family**: widget-miscount", "Recurrence check")).toBe(
      true
    );
  });

  test("a word in a sentence is still not a part", () => {
    expect(hasSection("The root cause is unclear and the incident is open.", "Root cause")).toBe(
      false
    );
    expect(hasSection("The root cause is unclear and the incident is open.", "Incident")).toBe(
      false
    );
  });
});

describe("how the triage level is read", () => {
  test("a level stated on a bold line or inline is read", () => {
    expect(parseTriageLevel("**Triage:** Process failure — a skipped step.")).toBe("process");
    expect(parseTriageLevel("**Retrospective — triage: repeated failure.**")).toBe("repeated");
  });

  test("the compressed form is the minor level", () => {
    expect(parseTriageLevel(COMPRESSED)).toBe("minor");
  });

  test("the declared level counts, not a more severe one it rules out", () => {
    expect(
      parseTriageLevel("### Triage\nMinor correction — a one-off, not a process failure.")
    ).toBe("minor");
    expect(parseTriageLevel("### Triage\nProcess failure — not a repeated failure.")).toBe(
      "process"
    );
    expect(parseTriageLevel("**Triage:** not a minor correction; a process failure.")).toBe(
      "process"
    );
  });

  test("a minor level that rules out a higher one asks for nothing more", () => {
    const text = "### Triage\nMinor correction — a one-off, not a process failure.";
    expect(buildNote(assess(text, text, []))).toBeNull();
  });

  test("the Triage label is read before an earlier mention of the word in prose", () => {
    const text =
      "Step 0.5 triage decides whether a repeated failure needs escalation.\n\n" +
      "### Triage\nProcess failure — a skipped step.";
    expect(parseTriageLevel(text)).toBe("process");
  });

  test("an early mention of the word does not swallow the heading behind it", () => {
    const filler = "x".repeat(270);
    const text = `I ran triage first. ${filler}\n### Triage\n${"y".repeat(40)} Minor correction.`;
    expect(parseTriageLevel(text)).toBe("minor");
  });

  test("a stated higher level wins over the compressed form", () => {
    expect(parseTriageLevel(`Triage: Repeated failure.\n\n${COMPRESSED}`)).toBe("repeated");
  });
});

describe("assess and buildNote", () => {
  test("a complete retrospective in chat needs no note", () => {
    expect(buildNote(assess(FULL_PARTS, FULL_PARTS, []))).toBeNull();
  });

  test("a missing part is named", () => {
    const note = buildNote(assess(NO_VERIFICATION, NO_VERIFICATION, []));
    expect(note).toContain("Verification");
    expect(note).not.toContain("Root cause");
  });

  test("a linked file supplies the parts the chat leaves out", () => {
    const closing = `Short version above; all parts are in ${WIDGET_RETRO}.`;
    const artifacts = [{ kind: "file" as const, ref: WIDGET_RETRO, text: FULL_PARTS }];
    expect(buildNote(assess(closing, closing, artifacts))).toBeNull();
  });

  test("an unlinked file is found and the note asks to say where it is", () => {
    const closing = "The retrospective is done. Here is the short version.";
    const artifacts = [{ kind: "file" as const, ref: WIDGET_RETRO, text: FULL_PARTS }];
    const note = buildNote(assess(closing, closing, artifacts));
    expect(note).toContain(WIDGET_RETRO);
    expect(note).toContain(SAY_WHERE);
    expect(note).not.toContain("missing");
  });

  test("an unlinked file that is itself incomplete gets both halves", () => {
    const closing = "The retrospective is done.";
    const artifacts = [{ kind: "file" as const, ref: WIDGET_RETRO, text: NO_VERIFICATION }];
    const note = buildNote(assess(closing, closing, artifacts));
    expect(note).toContain(WIDGET_RETRO);
    expect(note).toContain("Verification");
  });

  test("a new task spec with its own headings is not taken for the retrospective", () => {
    const closing = "Retrospective done, prose only.";
    const artifacts = [
      {
        kind: "task" as const,
        ref: "mt#9001",
        text: "## Summary\nx\n## Root cause\ny\n## Scope\nz",
      },
    ];
    const note = buildNote(assess(closing, closing, artifacts));
    expect(note).not.toContain("mt#9001");
    expect(note).toContain("Triage");
  });
});

describe("the Fixes part and what the retrospective wrote", () => {
  const withoutFixes = (instead: string): string =>
    FULL_PARTS.replace(/### Fixes[\s\S]*?(?=### Verification)/, `${instead}\n\n`);
  const SPEC = "## Summary\nCompare the two numbers.\n\n## Success Criteria\n- [ ] A check fails.";
  const RECURRENCE_ENTRY = "**R4 (made-up date):** the widget count was wrong again.";

  test("a write by itself does not stand for Fixes", () => {
    const chat = withoutFixes("A task was filed for this.");
    const written = [{ kind: "task" as const, ref: "mt#9001", text: SPEC }];
    expect(buildNote(assess(chat, chat, written))).toContain("Fixes");
  });

  test("a Success Criteria heading on an existing task is not Fixes", () => {
    const chat = withoutFixes("**Filed:** mt#9001.");
    const written = [{ kind: "task" as const, ref: "mt#9001", text: SPEC }];
    expect(buildNote(assess(chat, chat, written))).toContain("Fixes");
  });

  test("a task created by the retrospective and named at the end stands for Fixes", () => {
    const chat = withoutFixes("**Filed:** mt#9001.");
    const written = [{ kind: "task" as const, ref: "mt#9001", text: SPEC, created: true }];
    expect(buildNote(assess(chat, chat, written))).toBeNull();
  });

  test("a created task the closing message does not name does not stand for Fixes", () => {
    const chat = withoutFixes("Filed mt#9001 along the way.");
    const written = [{ kind: "task" as const, ref: "mt#9001", text: SPEC, created: true }];
    expect(buildNote(assess(chat, "Done.", written))).toContain("Fixes");
  });

  test("a linked file with its own Fix label stands for Fixes", () => {
    const closing = withoutFixes(`The change is described in ${WIDGET_RETRO}.`);
    const written = [
      { kind: "file" as const, ref: WIDGET_RETRO, text: "### Fixes\nThe page is not cached." },
    ];
    expect(buildNote(assess(closing, closing, written))).toBeNull();
  });

  test("a linked memory with its own Fix label stands for Fixes", () => {
    const chat = withoutFixes("Recorded as mem#9002.");
    const written = [
      { kind: "memory" as const, ref: "mem#9002", text: "**Fix:** the page is no longer cached." },
    ];
    expect(buildNote(assess(chat, chat, written))).toBeNull();
  });

  test("a memory and a criterion on one task are not a fix, linked or not", () => {
    // The shape this family's record names as a failure: only instance-level writes.
    const chat = withoutFixes("Saved mem#9002 and added a criterion to mt#9001.");
    const written = [
      { kind: "memory" as const, ref: "mem#9002", text: "The count came from a cached page." },
      { kind: "task" as const, ref: "mt#9001", text: "- [ ] The count is read live." },
    ];
    const note = buildNote(assess(chat, chat, written));
    expect(note).toContain("Fixes");
    expect(note).not.toContain("Verification");
  });

  test("a recurrence entry on a linked memory is not a fix", () => {
    const chat = withoutFixes("Appended to mem#9002.");
    const written = [{ kind: "memory" as const, ref: "mem#9002", text: RECURRENCE_ENTRY }];
    expect(buildNote(assess(chat, chat, written))).toContain("Fixes");
  });

  // The shape a real `tasks_spec_patch` call has: one `content` field, the
  // heading repeated as the anchor, the new line, and the marker lines.
  const ADDED_CRITERION = [
    "// ... existing code ...",
    "## Success Criteria",
    "",
    "- [ ] The count is read live.",
    "// ... existing code ...",
  ].join("\n");
  const patch = (args: Record<string, unknown>, result?: unknown) =>
    write("t1", "mcp__minsky__tasks_spec_patch", { taskId: "mt#9001", ...args }, result);
  const runWith = async (writes: TranscriptLine[], closing: string) => {
    const lines = [prompt(ASK_RETRO), skill("s1"), ...writes, say(withoutFixes(closing))];
    return run(input, ctx(lines), storeDir);
  };

  test("run: a memory and a criterion added to an existing task are not a fix", async () => {
    const outcome = await runWith(
      [
        ...write(
          "m1",
          "mcp__minsky__memory_create",
          { name: "n", content: "A cached page." },
          { id: "11111111-2222-4333-8444-555555555555", shortId: "mem#9002" }
        ),
        ...patch({ content: ADDED_CRITERION }),
      ],
      "Saved mem#9002 and added a criterion to mt#9001."
    );
    expect(outcome?.calibration?.[MISSING]).toEqual(["Fixes"]);
    expect(outcome?.additionalContext).toContain("Fixes");
  });

  test("run: a task the retrospective created and names at the end is its fix", async () => {
    const outcome = await runWith(
      write(
        "c1",
        "mcp__minsky__tasks_create",
        { title: "Read the count live", spec: "## Summary\nRead it live." },
        { success: true, taskId: "mt#9004" }
      ),
      "Filed mt#9004."
    );
    expect(outcome?.additionalContext).toBeUndefined();
  });

  const FIX_LINE = "**Fix:** the count is read live.";
  const notCarriedOut: Array<[string, Record<string, unknown>, unknown]> = [
    ["refused", { content: FIX_LINE }, { success: false, error: "Nothing was saved." }],
    ["previewed", { content: FIX_LINE, dryRun: true }, { success: true, dryRun: true }],
  ];
  for (const [what, args, result] of notCarriedOut) {
    test(`run: a ${what} write lends nothing`, async () => {
      const outcome = await runWith(patch(args, result), "Recorded on mt#9001.");
      expect(outcome?.calibration?.[MISSING]).toEqual(["Fixes"]);
    });
  }

  test("run: the same write, carried out, is a fix", async () => {
    const outcome = await runWith(patch({ content: FIX_LINE }), "Recorded on mt#9001.");
    expect(outcome?.additionalContext).toBeUndefined();
  });
});

describe("run — the acceptance tests", () => {
  test("the live switch is on", () => {
    expect(NOTE_LIVE).toBe(true);
  });

  test("a retrospective in a file the closing message does not link: the note says so", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      ...heredoc(NOTES_RETRO, FULL_PARTS),
      say("Here is what went wrong, in short: the widget count came from a cached page."),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toContain(NOTES_RETRO);
    expect(outcome?.additionalContext).toContain(SAY_WHERE);
    expect(outcome?.calibration?.["note"]).toBe("sent");
    expect(outcome?.calibration?.["unlinked_artifacts"]).toBe(1);
  });

  test("all parts in a linked file: no note", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      ...heredoc(NOTES_RETRO, FULL_PARTS),
      say("Short version: a cached page. The full retrospective is in `2-retro-widget.md`."),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
  });

  test("a file named only mid-turn is not linked by the closing message", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      say("Writing the full version to `2-retro-widget.md` now."),
      ...heredoc(NOTES_RETRO, FULL_PARTS),
      say("Short version: the widget count came from a cached page."),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toContain(SAY_WHERE);
    expect(outcome?.additionalContext).toContain(NOTES_RETRO);
    expect(outcome?.calibration?.["unlinked_artifacts"]).toBe(1);
  });

  test("the closing message is the text after the last tool call", () => {
    const lines = [
      say("first"),
      call("t1", "Bash", { command: "ls" }),
      say("second"),
      say("third"),
    ];
    expect(closingTextOf(lines)).toBe("second\nthird");
    expect(closingTextOf([say("only"), call("t1", "Bash", { command: "ls" })])).toBe("");
  });

  test("the compressed form at the minor level: no note", async () => {
    const lines = [prompt("that count is wrong"), skill("s1"), say(COMPRESSED)];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
  });

  test("Verification missing: one note naming it, none later for the same retrospective", async () => {
    const lines = [prompt(ASK_RETRO), skill("s1"), say(NO_VERIFICATION)];
    const first = await run(input, ctx(lines), storeDir);
    expect(first?.additionalContext).toContain("Verification");
    expect(first?.calibration?.["note"]).toBe("sent");

    const again = await run(input, ctx(lines), storeDir);
    expect(again?.additionalContext).toBeUndefined();
    expect(again?.calibration?.["note"]).toBe("already-sent");

    // The agent adds the part in its next turn, under a retrospective-shaped
    // heading and with no new skill call: still the same retrospective.
    const followUp = [
      ...lines,
      prompt("ok"),
      say("### Root cause\nRestated.\n\n### Verification\nYes."),
    ];
    const later = await run(input, ctx(followUp), storeDir);
    expect(later?.additionalContext).toBeUndefined();
  });

  test("a second retrospective in the same chat gets its own note", async () => {
    const first = [prompt("retro one"), skill("s1"), say(NO_VERIFICATION)];
    await run(input, ctx(first), storeDir);
    const second = [...first, prompt("retro two"), skill("s2"), say(NO_VERIFICATION)];
    const outcome = await run(input, ctx(second), storeDir);
    expect(outcome?.additionalContext).toContain("Verification");
  });
});

describe("run — several retrospectives in one turn", () => {
  test("an incomplete first one is named although the last is complete", async () => {
    const lines = [
      prompt("retro both"),
      skill("s1"),
      say(NO_VERIFICATION),
      skill("s2"),
      say(FULL_PARTS),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toContain("Verification");
    expect(outcome?.calibration?.["retrospectives"]).toBe(2);
    expect(outcome?.calibration?.["incomplete"]).toBe(1);

    const again = await run(input, ctx(lines), storeDir);
    expect(again?.additionalContext).toBeUndefined();
    expect(again?.calibration?.["note"]).toBe("already-sent");
  });

  test("two incomplete ones are both named in one note, once", async () => {
    const noRootCause = FULL_PARTS.replace(/### Root cause[\s\S]*?(?=### Recurrence check)/, "");
    const lines = [
      prompt("retro both"),
      skill("s1"),
      say(NO_VERIFICATION),
      skill("s2"),
      say(noRootCause),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    const note = outcome?.additionalContext ?? "";
    expect(note).toContain("Verification");
    expect(note).toContain("Root cause");
    expect(note.length).toBeLessThanOrEqual(560);
    expect((await run(input, ctx(lines), storeDir))?.additionalContext).toBeUndefined();
  });

  test("a later one is still judged after an earlier one was noted", async () => {
    const first = [prompt("retro both"), skill("s1"), say(NO_VERIFICATION)];
    await run(input, ctx(first), storeDir);
    const both = [...first, skill("s2"), say(NO_VERIFICATION)];
    const outcome = await run(input, ctx(both), storeDir);
    expect(outcome?.additionalContext).toContain("Verification");
    expect(outcome?.additionalContext).not.toContain("retrospectives");
  });

  test("the longest note for several stays under the declared size", async () => {
    const lines: TranscriptLine[] = [prompt("retro many")];
    for (let i = 0; i < 6; i++) lines.push(skill(`s${i}`), say("prose only, nothing labelled"));
    const outcome = await run(input, ctx(lines), storeDir);
    const note = outcome?.additionalContext ?? "";
    expect(note.length).toBeGreaterThan(0);
    expect(note.length).toBeLessThanOrEqual(560);
    expect(outcome?.calibration?.["incomplete"]).toBe(6);
  });
});

describe("run — it must not disturb the chat", () => {
  test("a retrospective still being worked on is not judged", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      say("Checking the earlier cases first."),
      call("t9", "Bash", { command: "ls" }),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.calibration?.["note"]).toBe("withheld-in-progress");

    // Nothing was marked, so the finished retrospective is still judged.
    const done = [...lines, say(NO_VERIFICATION)];
    expect((await run(input, ctx(done), storeDir))?.additionalContext).toContain("Verification");
  });

  test("without a session id the finding is recorded and no note is sent", async () => {
    const lines = [prompt(ASK_RETRO), skill("s1"), say(NO_VERIFICATION)];
    const anonymous = { transcript_path: "/unused.jsonl" } as unknown as Parameters<typeof run>[0];
    const outcome = await run(anonymous, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.calibration?.[MISSING]).toEqual(["Verification"]);
  });

  test("a store that cannot be written does not throw", async () => {
    const blocked = join(storeDir, "not-a-directory");
    writeFileSync(blocked, "x");
    const lines = [prompt(ASK_RETRO), skill("s1"), say(NO_VERIFICATION)];
    const outcome = await run(input, ctx(lines), join(blocked, "store"));
    expect(outcome?.additionalContext).toContain("Verification");
  });

  test("the longest note stays under the size its registration declares", () => {
    const allMissing = buildNote(assess("prose only", "prose only", [])) ?? "";
    expect(allMissing.length).toBeGreaterThan(0);
    expect(allMissing.length).toBeLessThanOrEqual(560);

    // All nine parts: no level stated, and a family count that asks for Escalation.
    const nine = "prose only; this is R5 of the family";
    const everyPart = buildNote(assess(nine, nine, [])) ?? "";
    expect(everyPart).toContain("Escalation");
    expect(everyPart.length).toBeLessThanOrEqual(560);
    const several = buildNotes(
      [1, 2, 3, 4, 5, 6].map((position) => ({ position, assessment: assess(nine, nine, []) }))
    );
    expect((several ?? "").length).toBeLessThanOrEqual(560);

    // The other form at its longest: a very long path, and parts absent even there.
    const longPath = `/${"very-long-directory-name/".repeat(20)}retro.md`;
    const partial = "### Incident\nx\n### Root cause\ny\n### Fixes\nz";
    const unlinked = buildNote(
      assess("prose only", "prose only", [{ kind: "file", ref: longPath, text: partial }])
    );
    expect(unlinked).toContain("retro.md");
    expect((unlinked ?? "").length).toBeLessThanOrEqual(560);
  });
});
