// The form of a line in a recording. What a recording says is the business of the checks.
import { describe, expect, test } from "bun:test";
import { goldenLine, parseGoldenLine } from "./golden";

const NOTE = "// node-shim-allow:";
const COMMANDS = ["npx mocha", "npm run test"]; // node-shim-allow: what the note is for

describe("a line of a recording", () => {
  test("is plain JSON", () => {
    const entry = { args: ["bunx mocha", NOTE], outcome: { ok: true, value: "é" } };
    const line = goldenLine(entry);
    expect(JSON.parse(line)).toEqual(entry);
    expect(parseGoldenLine(line)).toEqual(entry);
  });

  test("ends in a note when it holds a command the repository keeps out of source", () => {
    for (const command of COMMANDS) {
      const entry = { args: [command], outcome: { ok: true, value: [command, NOTE] } };
      const line = goldenLine(entry);
      expect(line.startsWith(JSON.stringify(entry))).toBe(true);
      expect(line.slice(JSON.stringify(entry).length)).toStartWith(` ${NOTE} `);
      expect(parseGoldenLine(line)).toEqual(entry);
    }
  });
});
