/** Reading back to the first chat of a chain. The chats are made up. */
import { expect, test } from "bun:test";

import { checkChain } from "./chain";

const chat = (id: string, forkedFrom: string[] = []) => ({ id, title: "", forkedFrom });
const whys = (chats: ReturnType<typeof chat>[], stated: unknown) =>
  checkChain(chats, stated).map((row) => row.why);

test("every chat must say where it came from", () => {
  for (const stated of [null, { new: {} }, { new: { after: [] } }]) {
    expect(whys([chat("new")], stated)[0]).toContain("does not say where new");
  }
  expect(whys([chat("new")], { new: { first: "he opened it himself, with no brief" } })).toEqual(
    []
  );
});

test("a chat it took over from must have been read as well", () => {
  const stated = { new: { after: ["old"] }, old: { first: "the first chat on the garden" } };

  expect(whys([chat("new")], { new: stated.new })[0]).toContain("took over from old");
  expect(whys([chat("new"), chat("old")], stated)).toEqual([]);
});

test("a fork Codex wrote down counts, whatever the agent says", () => {
  const first = { new: { first: "no brief" } };

  expect(whys([chat("new", ["old"])], first)[0]).toContain("took over from old");
  expect(whys([chat("new", ["old"]), chat("old")], { ...first, old: first.new })).toEqual([]);
});

test("an earlier chat that no longer exists has to be named as lost", () => {
  const stated = { new: { after: ["old"], lost: "the old chat was deleted in November" } };

  expect(whys([chat("new")], stated)).toEqual([]);
});

test("an entry for a chat that was not read is a mistake", () => {
  const stated = { new: { first: "no brief" }, typo: { first: "?" } };

  expect(whys([chat("new")], stated)).toEqual([
    "chats.json names typo, which is not one of the chats read",
  ]);
});
