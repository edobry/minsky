import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { homedir } from "os";
import { join } from "path";

import { getMinskyStateDirWithOverride } from "./paths";

// Captured per test, not at module load: another test file in the same process
// may already have mutated these by the time this module is evaluated.
let savedMinskyStateDir: string | undefined;
let savedXdgStateHome: string | undefined;
let savedHome: string | undefined;

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  savedMinskyStateDir = process.env.MINSKY_STATE_DIR;
  savedXdgStateHome = process.env.XDG_STATE_HOME;
  savedHome = process.env.HOME;
});

afterEach(() => {
  restore("MINSKY_STATE_DIR", savedMinskyStateDir);
  restore("XDG_STATE_HOME", savedXdgStateHome);
  restore("HOME", savedHome);
});

describe("getMinskyStateDirWithOverride", () => {
  test("MINSKY_STATE_DIR wins over XDG_STATE_HOME", () => {
    process.env.MINSKY_STATE_DIR = "/mock/override";
    process.env.XDG_STATE_HOME = "/mock/xdg";
    expect(getMinskyStateDirWithOverride()).toBe("/mock/override");
  });

  test("falls back to XDG_STATE_HOME/minsky when no override", () => {
    delete process.env.MINSKY_STATE_DIR;
    process.env.XDG_STATE_HOME = "/mock/xdg";
    expect(getMinskyStateDirWithOverride()).toBe(join("/mock/xdg", "minsky"));
  });

  test("falls back to HOME/.local/state/minsky when neither is set", () => {
    delete process.env.MINSKY_STATE_DIR;
    delete process.env.XDG_STATE_HOME;
    process.env.HOME = "/mock/home";
    expect(getMinskyStateDirWithOverride()).toBe(join("/mock/home", ".local/state", "minsky"));
  });

  test("uses os.homedir() when HOME is also unset", () => {
    delete process.env.MINSKY_STATE_DIR;
    delete process.env.XDG_STATE_HOME;
    delete process.env.HOME;
    expect(getMinskyStateDirWithOverride()).toBe(join(homedir(), ".local/state", "minsky"));
  });
});
