/* eslint-disable custom/no-real-fs-in-tests -- the subject is a small file two processes share; each test has a temporary folder of its own. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNewMessage } from "./antigravity-new-message";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "antigravity-message-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const says = (lastUserInput: string | undefined) => ({
  lastUserInput,
  artifactDirectoryPath: folder,
});

describe("a new message of the person", () => {
  test("is new once, however many model calls follow", () => {
    expect(isNewMessage(says("Fix the test."))).toBe(true);
    expect(isNewMessage(says("Fix the test."))).toBe(false);
    expect(isNewMessage(says("Fix the test."))).toBe(false);
  });

  test("the next message is new, also when it repeats an earlier one", () => {
    for (const text of ["First.", "Second.", "First."]) {
      expect(isNewMessage(says(text))).toBe(true);
    }
  });

  test("no text is no message", () => {
    expect(isNewMessage(says(undefined))).toBe(false);
    expect(isNewMessage(says("  \n"))).toBe(false);
  });

  test("the words of the person are not written down", () => {
    isNewMessage(says("My secret plan."));
    const kept = readdirSync(join(folder, "scratch")).map((name) =>
      String(readFileSync(join(folder, "scratch", name)))
    );
    expect(kept).toHaveLength(1);
    expect(kept.join("")).not.toContain("secret");
  });

  // Without a place to remember it, every model call of the turn would count as a new message.
  test("nothing is new where it cannot be remembered", () => {
    expect(isNewMessage({ lastUserInput: "Fix it." })).toBe(false);
    const file = join(folder, "a-file");
    writeFileSync(file, "");
    expect(isNewMessage({ lastUserInput: "Fix it.", artifactDirectoryPath: file })).toBe(false);
  });

  test("nor where the memory is there and cannot be read", () => {
    isNewMessage(says("First."));
    const scratch = join(folder, "scratch");
    const [name] = readdirSync(scratch) as [string];
    rmSync(join(scratch, name));
    mkdirSync(join(scratch, name));
    expect(isNewMessage(says("Second."))).toBe(false);
  });
});
