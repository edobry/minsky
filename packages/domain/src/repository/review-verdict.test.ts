import { describe, test, expect } from "bun:test";
import { reviewedHeadFromBody, reviewerHeadMarker } from "./review-verdict";

describe("reviewedHeadFromBody", () => {
  const sha = "a".repeat(40);
  const marker = reviewerHeadMarker(sha);

  test("reads the marker in the first line", () => {
    expect(reviewedHeadFromBody(marker)).toBe(sha);
    expect(reviewedHeadFromBody(`${marker}\r\ntext`)).toBe(sha);
  });

  test("answers null without a whole marker in the first line", () => {
    for (const body of [
      null,
      undefined,
      "",
      "text",
      `text\n${marker}`,
      `${marker} text`,
      reviewerHeadMarker("abc123"),
    ]) {
      expect(reviewedHeadFromBody(body)).toBeNull();
    }
  });
});
