import { describe, test, expect, afterEach } from "bun:test";
import { homedir } from "os";
import { join } from "path";

import { getMinskyStateDirWithOverride } from "./paths";

const ORIGINAL_MINSKY_STATE_DIR = process.env.MINSKY_STATE_DIR;
const ORIGINAL_XDG_STATE_HOME = process.env.XDG_STATE_HOME;
const ORIGINAL_HOME = process.env.HOME;

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  restore("MINSKY_STATE_DIR", ORIGINAL_MINSKY_STATE_DIR);
  restore("XDG_STATE_HOME", ORIGINAL_XDG_STATE_HOME);
  restore("HOME", ORIGINAL_HOME);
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
