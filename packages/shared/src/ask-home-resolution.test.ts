import { describe, expect, test } from "bun:test";

import {
  ASK_HOME_RESOLUTION_PATH_KEY,
  askHasWorkspaceDestination,
  readAskHomeResolutionPath,
  withHomeResolutionMetadata,
} from "./ask-home-resolution";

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

  test("withHomeResolutionMetadata stamps inline and workspace", () => {
    expect(withHomeResolutionMetadata({ keep: true }, "workspace")).toEqual({
      keep: true,
      [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace",
    });
    expect(withHomeResolutionMetadata(undefined, undefined)).toBeUndefined();
  });

  test("askHasWorkspaceDestination reads parent or cited session", () => {
    expect(askHasWorkspaceDestination({ parentSessionId: "ws-1" })).toBe(true);
    expect(askHasWorkspaceDestination({ contextRefs: [{ kind: "session", ref: "ws-2" }] })).toBe(
      true
    );
    expect(askHasWorkspaceDestination({ contextRefs: [{ kind: "task", ref: "mt#1" }] })).toBe(
      false
    );
  });
});
