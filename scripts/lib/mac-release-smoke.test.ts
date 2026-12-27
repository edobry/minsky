import { expect, test } from "bun:test";
import { checkMacService } from "./mac-release-smoke";

const release = { commit: "f".repeat(40), webCommit: "f".repeat(9) };
const processInfo = { pid: 55, commit: release.commit, status: "ok" };
const web = { ...processInfo, service: "minsky-cockpit", webBundle: { commit: release.webCommit } };

test("a health reply must come from the expected process, job, and build", () => {
  expect(() => checkMacService("cockpit", 55, release, web)).not.toThrow();
  for (const changed of [
    { pid: 77 },
    { service: "minsky-mcp" },
    { commit: "a".repeat(40) },
    { status: "error" },
    { webBundle: { commit: "aaaaaaa" } },
  ]) {
    expect(() => checkMacService("cockpit", 55, release, { ...web, ...changed })).toThrow();
  }
});

test("an unreported or still scheduled job fails the isolated smoke", () => {
  const ops = { ...processInfo, service: "minsky-ops" };
  const disabled = { enabled: false, scheduled: false };
  const check = (loops: (typeof disabled)[]) =>
    checkMacService("ops", 55, release, { ...ops, loops });
  expect(() => check([])).toThrow();
  expect(() => check([{ enabled: false, scheduled: true }])).toThrow();
  expect(() => check([{ enabled: true, scheduled: false }])).toThrow();
  expect(() => check([disabled, {} as typeof disabled])).toThrow();
  expect(() => check([disabled])).not.toThrow();
});
