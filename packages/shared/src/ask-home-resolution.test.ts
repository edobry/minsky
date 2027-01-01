import { describe, expect, test } from "bun:test";

import { ASK_HOME_RESOLUTION_PATH_KEY, readAskHomeResolutionPath } from "./ask-home-resolution";

describe("readAskHomeResolutionPath", () => {
  test("reads inline and workspace from metadata only", () => {
    expect(readAskHomeResolutionPath({ [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" })).toBe("inline");
    expect(readAskHomeResolutionPath({ [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" })).toBe(
      "workspace"
    );
    expect(readAskHomeResolutionPath({})).toBe("unknown");
    expect(readAskHomeResolutionPath({ [ASK_HOME_RESOLUTION_PATH_KEY]: "maybe" })).toBe("unknown");
    expect(readAskHomeResolutionPath(null)).toBe("unknown");
  });
});
