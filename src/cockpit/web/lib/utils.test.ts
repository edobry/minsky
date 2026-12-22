import { describe, expect, test } from "bun:test";
import tailwindConfig from "../../../../tailwind.config";
import { cn } from "./utils";

/**
 * Read from the Tailwind config, not copied from it: a size added there and
 * not taught to `cn()` is treated as a text color, and fails below.
 */
const NAMED_SIZES = Object.keys(tailwindConfig.theme.extend.fontSize).map((n) => `text-${n}`);

const TEXT_COLORS = [
  "text-foreground",
  "text-muted-foreground",
  "text-secondary-foreground",
  "text-subtle",
  "text-signal-cyan",
  "text-amber-500",
  "text-primary/80",
];

const STOCK_SIZES = ["text-xs", "text-sm", "text-base", "text-2xl", "text-[10px]"];

describe("cn() with the named text sizes", () => {
  test("reads the sizes from the Tailwind config", () => {
    expect(NAMED_SIZES).toContain("text-small");
  });

  test.each(NAMED_SIZES)("%s survives a text color, in either order", (size) => {
    for (const color of TEXT_COLORS) {
      expect(cn(size, color)).toBe(`${size} ${color}`);
      expect(cn(color, size)).toBe(`${color} ${size}`);
    }
  });

  test.each(NAMED_SIZES)("%s and another named size: the later one wins", (size) => {
    for (const other of NAMED_SIZES.filter((s) => s !== size)) {
      expect(cn(size, other)).toBe(other);
    }
  });

  test.each(NAMED_SIZES)("%s and a stock size: the later one wins", (size) => {
    for (const stock of STOCK_SIZES) {
      expect(cn(size, stock)).toBe(stock);
      expect(cn(stock, size)).toBe(size);
    }
  });

  test("two text colors still conflict", () => {
    expect(cn("text-small", "text-foreground", "text-muted-foreground")).toBe(
      "text-small text-muted-foreground"
    );
  });

  // A named size sets a line height, as a stock size does, so the two are
  // treated alike.
  test("a named size replaces an earlier line height, and keeps a later one", () => {
    expect(cn("leading-none", "text-small")).toBe("text-small");
    expect(cn("text-small", "leading-none")).toBe("text-small leading-none");
  });
});
