import { describe, expect, test } from "bun:test";
import {
  detectVisibleChatClaimWarnings,
  sentenceLooksLikeChatClaim,
  visibleMessageCouldSubstantiateClaim,
} from "./visible-chat-claim";

const DOWNSIDES_CLAIM = "the downsides were written to him in the chat at 03:14 UTC";

const PROGRESS = [
  "Still collecting the last messages for the closing line; about two minutes left before paste.",
  "Gathering word-for-word copy for principal_compose; paste check running.",
];

describe("visible-chat-claim matcher", () => {
  test("recognizes chat-delivery claims and ignores unrelated prose", () => {
    expect(sentenceLooksLikeChatClaim(DOWNSIDES_CLAIM)).toBe(true);
    expect(sentenceLooksLikeChatClaim("tests pass and the hook is registered")).toBe(false);
    expect(sentenceLooksLikeChatClaim("I will tell him in the chat tomorrow")).toBe(false);
    expect(sentenceLooksLikeChatClaim("Do not paste secrets in the chat")).toBe(false);
  });

  test("incident-shaped progress lines do not substantiate a downsides claim", () => {
    for (const line of PROGRESS) {
      expect(visibleMessageCouldSubstantiateClaim(DOWNSIDES_CLAIM, line)).toBe(false);
    }
    const warnings = detectVisibleChatClaimWarnings(DOWNSIDES_CLAIM, {
      visibleAssistantTexts: PROGRESS,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.sentence).toBe(DOWNSIDES_CLAIM);
  });

  test("a long visible answer naming downsides produces no warning", () => {
    const answer =
      "Five downsides to the network secret: exposure if logs leak, rotation cost, ".repeat(4);
    expect(visibleMessageCouldSubstantiateClaim(DOWNSIDES_CLAIM, answer)).toBe(true);
    expect(
      detectVisibleChatClaimWarnings(DOWNSIDES_CLAIM, { visibleAssistantTexts: [answer] })
    ).toHaveLength(0);
  });

  test("prose without a chat claim stays silent", () => {
    expect(
      detectVisibleChatClaimWarnings("mt#7031 is IN-PROGRESS in ws#2013.", {
        visibleAssistantTexts: PROGRESS,
      })
    ).toHaveLength(0);
  });
});
