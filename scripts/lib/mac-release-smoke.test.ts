import { expect, test } from "bun:test";
import { checkMacService, verifyWebEntry } from "./mac-release-smoke";

test("a page cannot refer to absent files or return the HTML fallback for its script", async () => {
  const page =
    '<link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script>';
  const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  const files = ["app.css", "app.js"].map((name) => ({
    path: `dist/cockpit-web/assets/${name}`,
    sha256: digest(name),
  }));
  const read = async (path: string) => digest(path.slice("/assets/".length));
  await verifyWebEntry(page, files, read);
  await expect(verifyWebEntry(page, files.slice(1), read)).rejects.toThrow("asset");
  await expect(verifyWebEntry(page, files, async () => digest(page))).rejects.toThrow("asset");
  await expect(
    verifyWebEntry(page.replace("/assets/app.js", "//bad.invalid/app.js"), files, read)
  ).rejects.toThrow("asset");
  await expect(verifyWebEntry("<div></div>", files, read)).rejects.toThrow("entry");
});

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
