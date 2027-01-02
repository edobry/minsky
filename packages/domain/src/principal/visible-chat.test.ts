import { describe, expect, test } from "bun:test";
import { parseLastMessages, verifyLastMessages, visibleAssistantTexts } from "./visible-chat";

const VISIBLE = "The five downsides are these, written out in full for the principal.";
const INVENTED = "Invented answer that never reached the chat, only the reasoning channel.";
const DOWNSIDES_QUESTION = "Are there any downsides?";

describe("parseLastMessages", () => {
  test("reads optional timestamps, mixed roles and multiline entries", () => {
    const parsed = parseLastMessages(
      `[03:58] Person: ${DOWNSIDES_QUESTION}\n` +
        "[03:59] Assistant: first line\nsecond line\n" +
        "Person: thanks"
    );
    expect(parsed.map((entry) => [entry.position, entry.role, entry.text])).toEqual([
      [1, "user", DOWNSIDES_QUESTION],
      [2, "assistant", "first line\nsecond line"],
      [3, "user", "thanks"],
    ]);
  });
});

describe("visibleAssistantTexts", () => {
  test("keeps assistant text blocks, including a block beside a tool call", () => {
    const texts = visibleAssistantTexts([
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: VISIBLE },
            { type: "tool_use", name: "Read" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: INVENTED }] },
      },
      { type: "user", message: { content: [{ type: "text", text: "quoted user text" }] } },
    ]);
    expect(texts).toEqual([VISIBLE]);
  });
});

describe("verifyLastMessages", () => {
  test("withholds an invented assistant entry and does not keep its text", () => {
    const lastMessages =
      `Person: ${DOWNSIDES_QUESTION}\n` + `Assistant: ${INVENTED}\n` + "Person: thanks";
    const verified = verifyLastMessages(lastMessages, { status: "checked", texts: [VISIBLE] });
    expect(verified.check).toEqual({
      evidence: "checked",
      withheldAssistantPositions: [2],
    });
    expect(verified.forWriter).not.toContain(INVENTED);
    expect(verified.forWriter).toContain(DOWNSIDES_QUESTION);
    expect(verified.forWriter).toContain("thanks");
  });

  test("keeps a verified multiline assistant entry", () => {
    const answer = "Line one of the answer.\nLine two of the answer.";
    const verified = verifyLastMessages(`Assistant: ${answer}`, {
      status: "checked",
      texts: [answer],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([]);
    expect(verified.forWriter).toContain(answer);
  });

  test("unavailable evidence withholds assistant entries and does not certify them", () => {
    const verified = verifyLastMessages(`Assistant: ${VISIBLE}`, {
      status: "unavailable",
      reason: "no conversation",
    });
    expect(verified.check).toEqual({
      evidence: "unavailable",
      withheldAssistantPositions: [1],
    });
    expect(verified.forWriter).not.toContain(VISIBLE);
  });

  test("non-standard assistant labels are verified, not skipped as user", () => {
    const verified = verifyLastMessages(`Agent: ${INVENTED}`, {
      status: "checked",
      texts: [],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([1]);
  });

  test("an unknown speaker label is verified as assistant, not passed through", () => {
    const verified = verifyLastMessages(`Claude: ${INVENTED}`, {
      status: "checked",
      texts: [],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([1]);
    expect(verified.forWriter).not.toContain(INVENTED);
  });

  test("a decorated assistant label is verified as assistant", () => {
    const verified = verifyLastMessages(`**Assistant:** ${INVENTED}`, {
      status: "checked",
      texts: [],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([1]);
    expect(verified.forWriter).not.toContain(INVENTED);
  });

  test("an unknown speaker label after a Person entry is not treated as user text", () => {
    const verified = verifyLastMessages(`Person: ${DOWNSIDES_QUESTION}\nClaude: ${INVENTED}`, {
      status: "checked",
      texts: [],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([2]);
    expect(verified.forWriter).toContain(DOWNSIDES_QUESTION);
    expect(verified.forWriter).not.toContain(INVENTED);
  });

  test("unlabelled text is withheld and reported rather than passed through", () => {
    const verified = verifyLastMessages(INVENTED, {
      status: "checked",
      texts: [],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([1]);
    expect(verified.forWriter).not.toContain(INVENTED);
  });

  test("a Note line inside a verified assistant answer stays part of that answer", () => {
    const answer = "The export is done.\nNote: not checked on the largest account.";
    const verified = verifyLastMessages(`Assistant: ${answer}`, {
      status: "checked",
      texts: [answer],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([]);
    expect(verified.forWriter).toContain(answer);
  });

  test("a short unrelated progress line does not certify a longer claim", () => {
    const verified = verifyLastMessages(`Assistant: ${VISIBLE}`, {
      status: "checked",
      texts: ["Checking the paste now."],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([1]);
  });

  test("repeated assistant lines each need their own visible block", () => {
    const verified = verifyLastMessages(`Assistant: ${VISIBLE}\nAssistant: ${VISIBLE}`, {
      status: "checked",
      texts: [VISIBLE],
    });
    expect(verified.check.withheldAssistantPositions).toEqual([2]);
  });
});
