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
const ASK_RETRO = "please run a retrospective";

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
const heredoc = (path: string, body: string): TranscriptLine =>
  call("w1", "Bash", { command: `cat > ${path} <<'EOF'\n${body}\nEOF` });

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
    expect(note).toContain("where the full version is");
    expect(note).not.toContain("missing");
  });

  test("an unlinked file that is itself incomplete gets both halves", () => {
    const closing = "The retrospective is done.";
    const artifacts = [{ kind: "file" as const, ref: WIDGET_RETRO, text: NO_VERIFICATION }];
    const note = buildNote(assess(closing, closing, artifacts));
    expect(note).toContain(WIDGET_RETRO);
    expect(note).toContain("Verification");
  });

  test("a task or memory written during the retrospective stands for the Fixes part", () => {
    const noFixes = FULL_PARTS.replace(
      /### Fixes[\s\S]*?(?=### Verification)/,
      "**Filed:** mt#9001.\n\n"
    );
    expect(buildNote(assess(noFixes, noFixes, []))).toContain("Fixes");
    const written = [
      { kind: "task" as const, ref: "mt#9001", text: "## Summary\nCompare the numbers." },
    ];
    expect(buildNote(assess(noFixes, noFixes, written))).toBeNull();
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

describe("run — the acceptance tests", () => {
  test("the live switch is on", () => {
    expect(NOTE_LIVE).toBe(true);
  });

  test("a retrospective in a file the closing message does not link: the note says so", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      heredoc(NOTES_RETRO, FULL_PARTS),
      say("Here is what went wrong, in short: the widget count came from a cached page."),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toContain(NOTES_RETRO);
    expect(outcome?.additionalContext).toContain("where the full version is");
    expect(outcome?.calibration?.["note"]).toBe("sent");
    expect(outcome?.calibration?.["unlinked_artifacts"]).toBe(1);
  });

  test("all parts in a linked file: no note", async () => {
    const lines = [
      prompt(ASK_RETRO),
      skill("s1"),
      heredoc(NOTES_RETRO, FULL_PARTS),
      say("Short version: a cached page. The full retrospective is in `2-retro-widget.md`."),
    ];
    const outcome = await run(input, ctx(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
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
    expect(outcome?.calibration?.["missing_sections"]).toEqual(["Verification"]);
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
