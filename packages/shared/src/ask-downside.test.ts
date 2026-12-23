import { describe, expect, test } from "bun:test";

import {
  ASK_DOWNSIDE_LABEL,
  ASK_DOWNSIDE_METADATA_KEY,
  askDownsideLine,
  readAskDownside,
} from "./ask-downside";

describe("readAskDownside", () => {
  test("returns the trimmed text stored under the key", () => {
    expect(readAskDownside({ [ASK_DOWNSIDE_METADATA_KEY]: "  The old key stops working.  " })).toBe(
      "The old key stops working."
    );
  });

  test("returns undefined for missing, empty or non-text values and for non-objects", () => {
    expect(readAskDownside({})).toBeUndefined();
    expect(readAskDownside({ [ASK_DOWNSIDE_METADATA_KEY]: "   " })).toBeUndefined();
    expect(readAskDownside({ [ASK_DOWNSIDE_METADATA_KEY]: 3 })).toBeUndefined();
    expect(readAskDownside(null)).toBeUndefined();
    expect(readAskDownside(undefined)).toBeUndefined();
    expect(readAskDownside("text")).toBeUndefined();
  });
});

describe("askDownsideLine", () => {
  test("puts the label before the downside", () => {
    expect(askDownsideLine({ [ASK_DOWNSIDE_METADATA_KEY]: "The backup is gone for good." })).toBe(
      `${ASK_DOWNSIDE_LABEL}: The backup is gone for good.`
    );
  });

  test("is undefined when the ask carries no downside", () => {
    expect(askDownsideLine({ other: 1 })).toBeUndefined();
  });
});
