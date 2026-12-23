/** Run via: bun run test:components AskInChatAnswer */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import { AskInChatAnswer, type InChatAnswerView } from "./AskInChatAnswer";

afterEach(cleanup);

const answer: InChatAnswerView = {
  chat: "0a1b2c3d-chat",
  at: "2026-01-05T10:10:00.000Z",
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

  test("says when the chat had not shown the question just before", () => {
    render(<AskInChatAnswer answer={{ ...answer, questionShownBefore: false }} />);
    expect(screen.getByTestId("ask-in-chat-not-shown").textContent).toContain(
      "Question not shown just before"
    );
  });
});
