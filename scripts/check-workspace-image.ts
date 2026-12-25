#!/usr/bin/env bun
/**
 * bun --no-install scripts/check-workspace-image.ts <prepared-ref> <target-ref>
 * For trust checks and required setup see docs/workspace-image-check.md.
 * Reports input equality for the same local repository and the running Bun profile.
 * Exit 0 for a comparison (read candidate), 2 for invalid input or a failed Git read.
 */
import {
  compareWorkspaceImageInputs,
  MINSKY_INSTALL,
  type ReadGit,
} from "@minsky/domain/session/workspace-image-inputs";

const readGit: ReadGit = async (args, input) => {
  const child = Bun.spawn(
    ["git", "--no-lazy-fetch", "--no-replace-objects", "--no-optional-locks", ...args],
    {
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    }
  );
  const [stdout, stderr, code] = await Promise.all([
    Bun.readableStreamToArrayBuffer(child.stdout),
    Bun.readableStreamToArrayBuffer(child.stderr),
    child.exited,
  ]);
  if (code !== 0 || stderr.byteLength) throw new Error("Git read failed or was ambiguous");
  return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
};

const profile = {
  install: MINSKY_INSTALL,
  platform: process.platform,
  arch: process.arch,
  bunVersion: Bun.version,
};
const refs = Bun.argv.slice(2);
const [source, target] = refs;
if (refs.length !== 2 || !source || !target) {
  console.log(JSON.stringify({ candidate: false, reason: "expected-two-revisions" }));
  process.exitCode = 2;
} else {
  const repository = process.cwd();
  const verdict = await compareWorkspaceImageInputs(
    { ...profile, repository, ref: source },
    { ...profile, repository, ref: target },
    readGit
  );
  console.log(JSON.stringify({ ...verdict, profile }));
  if (verdict.reason === "invalid-revision" || verdict.reason === "git-read-failed") {
    process.exitCode = 2;
  }
}
