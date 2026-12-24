import { describe, it, expect } from "bun:test";
import { checkoutResultMessage, mergeResultMessage } from "./git-result-messages";

const CLEAN = { conflicts: false };
const DETAILS = "tracked.txt conflicts";
const CONFLICT = { conflicts: true, conflictDetails: DETAILS };

describe("what git merge and git checkout report (mt#6163)", () => {
  it("a clean preview says that nothing was done", () => {
    expect(mergeResultMessage(CLEAN, true)).toBe(
      "Preview: no conflicts found. Nothing was merged."
    );
    expect(checkoutResultMessage(CLEAN, true)).toBe(
      "Preview: no uncommitted changes would be lost. Nothing was switched."
    );
  });

  it("a preview never says completed", () => {
    for (const message of [
      mergeResultMessage(CLEAN, true),
      mergeResultMessage(CONFLICT, true),
      mergeResultMessage({ conflicts: true }, true),
      checkoutResultMessage(CLEAN, true),
      checkoutResultMessage(CONFLICT, true),
      checkoutResultMessage({ conflicts: true }, true),
    ]) {
      expect(message).not.toContain("completed");
    }
  });

  it("a preview with conflicts gives their details", () => {
    expect(mergeResultMessage(CONFLICT, true)).toBe(DETAILS);
    expect(checkoutResultMessage(CONFLICT, true)).toBe(DETAILS);
  });

  it("a real run keeps its texts", () => {
    expect(mergeResultMessage(CLEAN, false)).toBe("Merge completed successfully");
    expect(mergeResultMessage(CLEAN, undefined)).toBe("Merge completed successfully");
    expect(checkoutResultMessage(CLEAN, false)).toBe("Checkout completed successfully");
    expect(mergeResultMessage(CONFLICT, false)).toBe(DETAILS);
  });
});
