/** Run via: bun run test:components AskInChatAnswer */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import type { InChatAnswer } from "@minsky/domain/ask/types";

import { AskInChatAnswer } from "./AskInChatAnswer";

afterEach(cleanup);

const answer: InChatAnswer = {
  chat: "0a1b2c3d-chat",
  at: "2026-01-05T10:10:00.000Z",
  lineId: "line-10",
  quote: "red",
  message: "Make it red, please.",
  recordedBy: "com.anthropic.claude-code:conv:recorder",
  title: "Which colour for the door",
  question: "Paint the door red or keep it green?",
  options: [
    { label: "Red", value: "red" },
    { label: "Keep green", value: "green" },
  ],
  option: "red",
  questionShownBefore: true,
  saidBefore: "Red or green for the door?",
};

describe("AskInChatAnswer", () => {
  test("shows the question as it stood and his words side by side", () => {
    render(<AskInChatAnswer answer={answer} />);
    const question = screen.getByTestId("ask-in-chat-question").textContent;
    expect(question).toContain("Paint the door red or keep it green?");
    expect(question).toContain("Recorded as: Red");
    const words = screen.getByTestId("ask-in-chat-words").textContent;
    expect(words).toContain("Make it red, please.");
    expect(words).toContain("Quoted by the recorder: “red”");
    expect(screen.queryByTestId("ask-in-chat-not-shown")).toBeNull();
  });

  test("says when a long message or what the chat said was shortened", () => {
    render(<AskInChatAnswer answer={answer} />);
    expect(screen.queryByTestId("ask-in-chat-cut")).toBeNull();
    cleanup();
    render(<AskInChatAnswer answer={{ ...answer, messageCut: true, saidBeforeCut: true }} />);
    expect(screen.getByTestId("ask-in-chat-cut").textContent).toContain("Shortened");
    expect(screen.getByText(/the beginning is left out/)).toBeTruthy();
  });

  test("a numbered reply shows the part that answered this ask, and the whole message below", () => {
    const numbered: InChatAnswer = {
      ...answer,
      quote: "yes",
      message: "1. yes\n2. make it red\n3. no",
      part: {
        number: 2,
        text: "make it red",
        question: "Paint the door red or keep it green? (ask#412)",
      },
    };
    render(<AskInChatAnswer answer={numbered} />);
    const part = screen.getByTestId("ask-in-chat-part");
    expect(part.textContent).toContain("Part 2 of his numbered reply");
    expect(part.textContent).toContain("make it red");
    expect(part.textContent).toContain("Paint the door red or keep it green? (ask#412)");
    const whole = screen.getByTestId("ask-in-chat-whole");
    expect(whole.textContent).toContain("His whole message");
    expect(whole.textContent).toContain("1. yes\n2. make it red\n3. no");
    // 4 is DOCUMENT_POSITION_FOLLOWING: the whole message stands after the part.
    expect(part.compareDocumentPosition(whole) & 4).toBe(4);
  });

  test("an answer that was one message shows no part", () => {
    render(<AskInChatAnswer answer={answer} />);
    expect(screen.queryByTestId("ask-in-chat-part")).toBeNull();
    expect(screen.getByTestId("ask-in-chat-whole").textContent).toContain("Make it red, please.");
    expect(screen.getByTestId("ask-in-chat-whole").textContent).not.toContain("His whole message");
  });

  test("says when the chat had not shown the question just before", () => {
    render(<AskInChatAnswer answer={{ ...answer, questionShownBefore: false }} />);
    expect(screen.getByTestId("ask-in-chat-not-shown").textContent).toContain(
      "Question not shown just before"
    );
  });
});
