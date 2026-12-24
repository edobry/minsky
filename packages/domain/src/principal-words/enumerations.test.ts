import { describe, expect, test } from "bun:test";

import { enumerationsIn, mayAskSomething } from "./enumerations";

describe("enumerationsIn", () => {
  test.each([
    ["1.", "1. Sand it\n2. Paint it"],
    ["1)", "1) Sand it\n2) Paint it"],
    ["1:", "1: Sand it\n2: Paint it"],
    ["(1)", "(1) Sand it\n(2) Paint it"],
    ["(1) inside a line", "To decide: (1) sand the door, (2) paint the gate."],
    ["1) inside a line, with no space", "To decide: 1)sand it, 2)paint it."],
    ["(1) in bold, in a list", "- **(1)** Sand it\n- **(2)** Paint it"],
    ["[1]", "[1] Sand it\n[2] Paint it"],
    ["#1", "#1 Sand it\n#2 Paint it"],
    ["1 -", "1 - Sand it\n2 - Paint it"],
    ["Q1", "Q1 Sand it\nQ2 Paint it"],
    ["Q1: after a sentence", "Two things. Q1: sand it. Q2: paint it."],
    ["Q1: inside a line", "To decide Q1: sand it Q2: paint it"],
    ["Question 1", "**Question 1** Sand it\n\n**Question 2** Paint it"],
    ["Question 1 as a heading", "### Question 1\nSand it\n### Question 2\nPaint it"],
    ["Option A", "Option A sands it.\nOption B paints it."],
    ["a)", "a) Sand it\nb) Paint it"],
    ["(a)", "Either (a) sand it or (b) paint it."],
    ["A.", "A. Sand it\nB. Paint it"],
    ["A:", "> A: Sand it\n> B: Paint it"],
    ["(i)", "(i) Sand it\n(ii) Paint it"],
    ["first, second", "First, sand it. Second, paint it."],
    ["the first, the second", "The first is sand.\nThe second is paint."],
    ["a keycap", "1\uFE0F\u20E3 Sand it\n2\uFE0F\u20E3 Paint it"],
    ["a circled number", "\u2460 Sand it\n\u2461 Paint it"],
    ["that goes on from 3", "(3) Sand it\n(4) Paint it"],
  ])("%s with the next one is an enumeration", (_style, text) => {
    expect(enumerationsIn(text).length).toBeGreaterThan(0);
    expect(mayAskSomething(text)).toBe(true);
  });

  test.each([
    ["no marker", "Take your time."],
    ["one marker alone", "(1) Sand it"],
    ["markers of two styles", "(1) Sand it\nb) Paint it"],
    ["no next number", "(1) Sand it\n(3) Paint it"],
    ["decimals, times and versions", "It took 1.5 hours, from 3:30 to 4:30, for v1.2 and v2.3."],
    ["ids of asks and tasks", "ask#401 is open. ask#402 is open. mt#11 waits. mt#12 waits."],
    ["a letter that is a word", "A door. I paint it."],
    ["an order inside a sentence", "I sanded the first door and then the second one."],
  ])("%s is none", (_what, text) => {
    expect(enumerationsIn(text)).toEqual([]);
    expect(mayAskSomething(text)).toBe(false);
  });

  test("each style is named once, so a second style in one text is seen", () => {
    expect(enumerationsIn("1. Sand it\n2. Paint it\n3. Oil it")).toHaveLength(1);
    expect(enumerationsIn("1. Sand it\n2. Paint it: a) red b) green")).toHaveLength(2);
    expect(enumerationsIn("1. Sand it: 1) now 2) later\n2. Paint it")).toHaveLength(2);
  });

  test("a question mark anywhere may ask something", () => {
    expect(mayAskSomething("Shall I go on? I am ready.")).toBe(true);
    expect(mayAskSomething("Shall I go on\uFF1F")).toBe(true);
  });

  test("a long text without line breaks is read quickly", () => {
    const start = performance.now();
    enumerationsIn(`${" ".repeat(50_000)}${"(".repeat(50_000)}${"word 1 ".repeat(20_000)}`);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
