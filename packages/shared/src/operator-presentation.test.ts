import { describe, expect, test } from "bun:test";
import {
  OPERATOR_PRESENTATION_METADATA_KEY,
  assertOperatorPresentationMetadata,
  readOperatorPresentation,
} from "./operator-presentation";

describe("readOperatorPresentation", () => {
  test("returns links when metadata is valid", () => {
    const metadata = {
      [OPERATOR_PRESENTATION_METADATA_KEY]: {
        readLinks: [{ label: "Designs", href: "https://example.com/visual.html" }],
      },
    };
    expect(readOperatorPresentation(metadata)).toEqual({
      readLinks: [{ label: "Designs", href: "https://example.com/visual.html" }],
    });
  });

  test("rejects non-http hrefs", () => {
    const metadata = {
      [OPERATOR_PRESENTATION_METADATA_KEY]: {
        readLinks: [{ label: "X", href: "javascript:alert(1)" }],
      },
    };
    expect(readOperatorPresentation(metadata)).toBeUndefined();
  });
});

describe("assertOperatorPresentationMetadata", () => {
  test("passes when key is absent", () => {
    expect(() => assertOperatorPresentationMetadata({})).not.toThrow();
  });

  test("throws when shape is wrong", () => {
    expect(() =>
      assertOperatorPresentationMetadata({
        [OPERATOR_PRESENTATION_METADATA_KEY]: { readLinks: [] },
      })
    ).toThrow(/operatorPresentation/);
  });
});
