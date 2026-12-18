import { describe, test, expect } from "bun:test";
import { sessionStartCallerDir } from "./session-start-caller-dir";

const SESSION_DIR = "/fixture/state/sessions/s1/cockpit-tray";

describe("sessionStartCallerDir (mt#5417)", () => {
  test("MCP: no caller location, even when the daemon's PWD is a session dir", () => {
    expect(
      sessionStartCallerDir({ interface: "mcp" }, { PWD: SESSION_DIR }, () => SESSION_DIR)
    ).toBeUndefined();
  });

  test("no context (an in-daemon caller): no caller location", () => {
    expect(
      sessionStartCallerDir(undefined, { PWD: SESSION_DIR }, () => SESSION_DIR)
    ).toBeUndefined();
  });

  test("CLI: the shell PWD, so a CLI caller inside a session is still refused", () => {
    expect(sessionStartCallerDir({ interface: "cli" }, { PWD: SESSION_DIR }, () => "/x")).toBe(
      SESSION_DIR
    );
  });

  test("CLI without PWD: falls back to cwd", () => {
    expect(sessionStartCallerDir({ interface: "cli" }, {}, () => "/from/cwd")).toBe("/from/cwd");
  });
});
