/**
 * AnswerChoice — the choice store and the keyboard path (mt#5804).
 *
 * The two pages' own tests cover sending, backing out and refreshes through the
 * real surfaces. Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import { AnswerChoice, useAnswerChoices } from "./AnswerChoice";

afterEach(cleanup);

const ASK = {
  id: "ask-1",
  kind: "direction.decide" as const,
  options: [
    { label: "North", value: "n" },
    { label: "South", value: "s" },
  ],
};

function Harness({ sent, busy = false }: { sent: string[]; busy?: boolean }) {
  const choices = useAnswerChoices();
  return (
    <AnswerChoice
      options={ASK.options.map((o, i) => ({
        letter: i === 0 ? "A" : "B",
        name: o.label,
        content: o.label,
      }))}
      question="Where should the export run?"
      chosen={choices.chosen(ASK)}
      onChoose={(letter) => choices.choose(ASK, letter)}
      onCancel={() => choices.clear(ASK.id)}
      onSend={(letter) => sent.push(letter)}
      busy={busy}
      sending={false}
      layout={(group) => group}
    />
  );
}

const option = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

describe("AnswerChoice", () => {
  test("the options are one group, so a second choice moves the first", () => {
    const sent: string[] = [];
    render(<Harness sent={sent} />);
    expect(
      screen.getByRole("radiogroup", { name: "Answer to: Where should the export run?" })
    ).toBeDefined();
    expect(option("North").name).toBe(option("South").name);

    fireEvent.click(option("North"));
    fireEvent.click(option("South"));

    expect(option("North").checked).toBe(false);
    expect(option("South").checked).toBe(true);
    expect(screen.getByText("Answering: Where should the export run?")).toBeDefined();
    expect(sent).toEqual([]);
  });

  test("Escape from the options backs out and leaves focus on what had been chosen", () => {
    const sent: string[] = [];
    render(<Harness sent={sent} />);
    fireEvent.click(option("South"));

    fireEvent.keyDown(option("South"), { key: "Escape" });

    expect(option("South").checked).toBe(false);
    expect(document.activeElement).toBe(option("South"));
    expect(screen.queryByRole("button")).toBeNull();
    expect(sent).toEqual([]);
  });

  test("Enter on an option sends nothing", () => {
    const sent: string[] = [];
    render(<Harness sent={sent} />);
    fireEvent.click(option("North"));

    fireEvent.keyDown(option("North"), { key: "Enter" });

    expect(sent).toEqual([]);
  });
});
