import { describe, expect, test } from "bun:test";
import { launchVisitCheck } from "./conductor-claude-refresh";

const HOME = "/made-up/home";
const shell = (script: string) =>
  launchVisitCheck(["/bin/sh", "-c", script], HOME, import.meta.dir);

describe("launchVisitCheck", () => {
  // The tray stops Cockpit by signalling its whole process group. A check in that group
  // dies midway, and its ledger then stays halted until someone rearms it.
  test("the check leads its own process group", async () => {
    expect(await shell(`[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ]`)).toBe(0);
  });

  test("resolves to the exit code of the check", async () => {
    expect(await shell("exit 3")).toBe(3);
  });

  test("passes the given home and working directory", async () => {
    expect(await shell(`[ "$HOME" = "${HOME}" ] && [ "$(pwd -P)" = "${import.meta.dir}" ]`)).toBe(
      0
    );
  });
});
