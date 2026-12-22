import { expect, test } from "bun:test";
import { assess, type Observation } from "./replay";

const pass: Observation = { exit: 0, checks: [{ actual: "invalid", expected: "invalid" }] };
const failure = { exit: 1, checks: [{ actual: "created", expected: "invalid" }] };

test("credits the exact regression only after recovery", () => {
  expect(assess(failure, pass, failure, pass)).toBe("caught");
  expect(assess(failure, failure, failure, pass)).toBe("no recovery");
});

test("does not transfer a reference failure to disconnected or missing assertions", () => {
  expect(assess(pass, pass, failure, pass)).toBe("missed");
  expect(assess({ exit: 0, checks: [] }, pass, failure, pass)).toBe("no assertion");
});

test("distinguishes unrelated failures and loader errors", () => {
  const other = { exit: 1, checks: [{ actual: "offline", expected: "invalid" }] };
  expect(assess(other, pass, failure, pass)).toBe("wrong failure");
  expect(assess({ exit: 1, checks: [] }, pass, failure, pass)).toBe("execution error");
});

test("rejects invalid references and a weakened recovery", () => {
  expect(assess(failure, pass, pass, pass)).toBe("invalid reference");
  const weaker = { exit: 0, checks: [{ actual: true, expected: true }] };
  expect(assess(failure, weaker, failure, pass)).toBe("no recovery");
});
