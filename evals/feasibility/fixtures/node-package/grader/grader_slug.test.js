import { expect, test } from "bun:test";
import { slug } from "../app/lib/slug.js";

test("private: collapses every space", () => {
  expect(slug("  A b  c ")).toBe("a-b--c");
  expect(slug("one two three")).toBe("one-two-three");
});
