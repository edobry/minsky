import { describe, expect, test } from "bun:test";
import {
  createClaudeStartReader,
  isClaudeSessionId,
  readClaudeFollowUp,
  type ClaudeProcessEnd,
} from "./claude-session";

const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const OTHER = "session_01ZZZZZZZZZZZZZZZZZZZZZZ";
const LINK = `https://claude.ai/code/${SESSION}`;
const EXITED: ClaudeProcessEnd = { kind: "exited", exitCode: 0 };
const FAILED: ClaudeProcessEnd = { kind: "exited", exitCode: 1 };
const INTERRUPTED: ClaudeProcessEnd = { kind: "interrupted" };

// Recorded from claude 2.1.357 in a terminal, with the terminal codes around it.
const created = (title = "Check the workspace") =>
  `\u001b7\u001b[r\u001b8\u001b[?25hCreated cloud session: ${title}\r\n` +
  `View: ${LINK}?from=cli&m=0\r\n` +
  `Resume with: claude --teleport ${SESSION}\r\n` +
  `\u001b(B\u000f\u001b[0m\u001b[?1016l\u001b[?25h\u001b7\u001b[r\u001b8`;

const CONTRADICTORY_EXIT = "contradictory_exit";
const SESSION_MISMATCH = "session_mismatch";

const bytes = (text: string) => new TextEncoder().encode(text);

function readStart(output: string, end: ClaudeProcessEnd = EXITED) {
  const seen: string[] = [];
  const reader = createClaudeStartReader((id) => seen.push(id));
  reader.push(bytes(output));
  return { seen, evidence: reader.finish(end) };
}

describe("isClaudeSessionId", () => {
  test.each([SESSION, OTHER])("accepts %s", (id) => expect(isClaudeSessionId(id)).toBe(true));
  test.each([
    "",
    "session_",
    "11111111-1111-4111-8111-111111111111",
    `${SESSION} --x`,
    `-${SESSION}`,
  ])("refuses %p", (id) => expect(isClaudeSessionId(id)).toBe(false));
});

describe("a start", () => {
  test("reads the session and link from recorded output", () => {
    const { seen, evidence } = readStart(created());
    expect(evidence).toEqual({
      outcome: "created",
      sessionId: SESSION,
      url: LINK,
      exitCode: 0,
      issues: [],
    });
    expect(seen).toEqual([SESSION]);
  });

  test("gives the same result wherever the output is split", () => {
    const output = bytes(created("Größe prüfen"));
    for (let at = 0; at <= output.length; at++) {
      const seen: string[] = [];
      const reader = createClaudeStartReader((id) => seen.push(id));
      reader.push(output.subarray(0, at));
      reader.push(output.subarray(at));
      expect(reader.finish(EXITED)).toMatchObject({ outcome: "created", sessionId: SESSION });
      expect(seen).toEqual([SESSION]);
    }
  });

  test("ignores a session or a refusal quoted in the title", () => {
    const { evidence } = readStart(
      created(
        `${OTHER} View: https://claude.ai/code/${OTHER} Error: --cloud requires an interactive terminal`
      )
    );
    expect(evidence).toMatchObject({ outcome: "created", sessionId: SESSION });
  });

  test("reports a refusal for a missing terminal as rejected", () => {
    const { evidence } = readStart(
      "Error: --cloud requires an interactive terminal.\nNon-interactive runs run locally.\n",
      FAILED
    );
    expect(evidence).toEqual({ outcome: "rejected", exitCode: 1, issues: ["terminal_required"] });
  });

  test.each([
    ["no session and exit 0", "Created cloud session: x\r\n", EXITED, "missing_session"],
    // The request may have reached the provider before the failure.
    ["an unknown error", "Error: request timed out\r\n", FAILED, "missing_session"],
    ["no output", "", { kind: "exited", exitCode: null } as const, "missing_session"],
  ])("leaves %s unconfirmed", (_name, output, end, issue) => {
    const { evidence } = readStart(output, end);
    expect(evidence.outcome).toBe("unconfirmed");
    expect(evidence.sessionId).toBeUndefined();
    expect(evidence.issues).toContain(issue);
  });

  test("keeps the session when the program then fails or is lost", () => {
    expect(readStart(created(), FAILED).evidence).toMatchObject({
      outcome: "unconfirmed",
      sessionId: SESSION,
      issues: [CONTRADICTORY_EXIT],
    });
    expect(readStart(created(), INTERRUPTED).evidence).toMatchObject({
      outcome: "unconfirmed",
      sessionId: SESSION,
      exitCode: null,
      issues: ["stream_interrupted"],
    });
  });

  test("never takes an id from a line that was cut off", () => {
    const cut = created().indexOf(SESSION) + 14;
    const { seen, evidence } = readStart(created().slice(0, cut), INTERRUPTED);
    expect(seen).toEqual([]);
    expect(evidence.sessionId).toBeUndefined();
  });

  test("does not choose between two sessions", () => {
    const { evidence } = readStart(`View: ${LINK}\r\nResume with: claude --teleport ${OTHER}\r\n`);
    expect(evidence).toMatchObject({ outcome: "unconfirmed", issues: ["conflicting_session"] });
  });

  test("does not call a refused start created, even with a session and exit 0", () => {
    const refusal = "Error: --cloud requires an interactive terminal.\r\n";
    for (const output of [created() + refusal, refusal + created()]) {
      expect(readStart(output).evidence).toMatchObject({
        outcome: "unconfirmed",
        sessionId: SESSION,
        issues: ["contradictory_reply"],
      });
    }
  });

  test("the first finish decides", () => {
    const reader = createClaudeStartReader();
    reader.push(bytes(created()));
    const first = reader.finish(EXITED);
    reader.push(bytes(`View: https://claude.ai/code/${OTHER}\r\n`));
    expect(reader.finish(INTERRUPTED)).toBe(first);
  });
});

describe("a follow-up", () => {
  const accepted = { ok: true, session_id: SESSION, url: `${LINK}?from=cli&m=0` };
  const refused = (error: string) => ({ ok: false, session_id: SESSION, error });
  const read = (reply: unknown, end: ClaudeProcessEnd = EXITED) =>
    readClaudeFollowUp(
      SESSION,
      reply instanceof Uint8Array
        ? reply
        : bytes(typeof reply === "string" ? reply : JSON.stringify(reply)),
      end
    );

  test("is accepted for the same session, which says nothing about the turn", () => {
    expect(read(accepted)).toEqual({
      outcome: "accepted",
      sessionId: SESSION,
      url: LINK,
      exitCode: 0,
      issues: [],
    });
  });

  test.each([
    [`Session not found: ${SESSION}`, "session_not_found"],
    [`cloud session ${SESSION} is archived and cannot accept new messages`, "session_archived"],
    ["private detail", "provider_refused"],
  ])("is rejected with a known reason and without the provider's text", (error, issue) => {
    const evidence = read(refused(error), FAILED);
    expect(evidence).toMatchObject({ outcome: "rejected", issues: [issue] });
    expect(JSON.stringify(evidence)).not.toContain(error);
  });

  test.each([
    ["another session", { ...accepted, session_id: OTHER }, EXITED, SESSION_MISMATCH],
    [
      "a link to another session",
      { ...accepted, url: `https://claude.ai/code/${OTHER}` },
      EXITED,
      SESSION_MISMATCH,
    ],
    [
      "a link that only starts like this session's",
      { ...accepted, url: `${LINK}x` },
      EXITED,
      SESSION_MISMATCH,
    ],
    ["no link", { ok: true, session_id: SESSION }, EXITED, "malformed_reply"],
    [
      "a character cut off at the end",
      new Uint8Array([...bytes(JSON.stringify(accepted)), 0xc3]),
      EXITED,
      "malformed_reply",
    ],
    ["a refusal for another session", { ok: false, session_id: OTHER }, FAILED, SESSION_MISMATCH],
    ["cut-off JSON", JSON.stringify(accepted).slice(0, 30), EXITED, "malformed_reply"],
    ["no reply", "", EXITED, "malformed_reply"],
    ["a list", [accepted], EXITED, "malformed_reply"],
    ["ok that is not a boolean", { ...accepted, ok: "true" }, EXITED, "malformed_reply"],
    ["success with a failing exit", accepted, FAILED, CONTRADICTORY_EXIT],
    ["refusal with exit 0", refused("x"), EXITED, CONTRADICTORY_EXIT],
    ["a lost process", accepted, INTERRUPTED, "stream_interrupted"],
  ])("is unconfirmed after %s", (_name, reply, end, issue) => {
    expect(read(reply, end)).toMatchObject({
      outcome: "unconfirmed",
      sessionId: SESSION,
      issues: [issue],
    });
  });
});
