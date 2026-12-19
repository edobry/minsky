import { expect, test } from "bun:test";
import { slug } from "../lib/slug.js";

test("joins words", () => {
  expect(slug("Hello Big World")).toBe("hello-big-world");
});
