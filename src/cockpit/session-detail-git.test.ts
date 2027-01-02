import { describe, it, expect } from "bun:test";
import { githubRepoWebBase, parseGitLog } from "./session-detail";

const GITHUB_WEB_BASE = "https://github.com/edobry/minsky";
const COMMIT_HASH_1 = "1111111222222233333334444444555555566666";
const COMMIT_HASH_2 = "abcdef1234567890abcdef1234567890abcdef12";
const COMMIT_DATE_1 = "2026-06-15T10:30:00Z";
const COMMIT_DATE_2 = "2026-06-14T08:15:00-05:00";

describe("githubRepoWebBase", () => {
  it("derives the GitHub web base from https URLs with and without .git", () => {
    expect(githubRepoWebBase(GITHUB_WEB_BASE)).toBe(GITHUB_WEB_BASE);
    expect(githubRepoWebBase(`${GITHUB_WEB_BASE}.git`)).toBe(GITHUB_WEB_BASE);
  });

  it("derives the GitHub web base from ssh URLs with and without .git", () => {
    expect(githubRepoWebBase("git@github.com:edobry/minsky")).toBe(GITHUB_WEB_BASE);
    expect(githubRepoWebBase("git@github.com:edobry/minsky.git")).toBe(GITHUB_WEB_BASE);
  });

  it("returns null for non-GitHub hosts, empty string, and undefined", () => {
    expect(githubRepoWebBase("https://gitlab.com/edobry/minsky.git")).toBeNull();
    expect(githubRepoWebBase("git@gitlab.com:edobry/minsky.git")).toBeNull();
    expect(githubRepoWebBase("")).toBeNull();
    expect(githubRepoWebBase(undefined)).toBeNull();
  });
});

describe("parseGitLog", () => {
  it("parses multiple commits including hash, shortHash, date, subject with a tab, and link", () => {
    const stdout = [
      `${COMMIT_HASH_1}\t${COMMIT_DATE_1}\tfeat: add cockpit view`,
      `${COMMIT_HASH_2}\t${COMMIT_DATE_2}\tfix:\tpreserve tabs\tin subject`,
    ].join("\n");

    expect(parseGitLog(stdout, GITHUB_WEB_BASE)).toEqual([
      {
        hash: COMMIT_HASH_1,
        shortHash: "1111111",
        date: COMMIT_DATE_1,
        subject: "feat: add cockpit view",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_1}`,
      },
      {
        hash: COMMIT_HASH_2,
        shortHash: "abcdef1",
        date: COMMIT_DATE_2,
        subject: "fix:\tpreserve tabs\tin subject",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_2}`,
      },
    ]);
  });

  it("sets url to null when repoWebBase is null", () => {
    const stdout = `${COMMIT_HASH_1}\t${COMMIT_DATE_1}\tchore: cleanup`;

    expect(parseGitLog(stdout, null)).toEqual([
      {
        hash: COMMIT_HASH_1,
        shortHash: "1111111",
        date: COMMIT_DATE_1,
        subject: "chore: cleanup",
        url: null,
      },
    ]);
  });

  it("skips malformed lines while keeping valid commits", () => {
    const stdout = [
      "not-a-commit-hash\t2026-06-15T10:30:00Z\tignored line",
      "",
      "short\t2026-06-15T10:30:00Z\ttoo short hash",
      `${COMMIT_HASH_1}\t${COMMIT_DATE_1}\tvalid commit`,
    ].join("\n");

    expect(parseGitLog(stdout, GITHUB_WEB_BASE)).toEqual([
      {
        hash: COMMIT_HASH_1,
        shortHash: "1111111",
        date: COMMIT_DATE_1,
        subject: "valid commit",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_1}`,
      },
    ]);
  });

  it("sets date to null when the committer date is unparseable", () => {
    const stdout = `${COMMIT_HASH_1}\tnot-a-date\tcommit with bad date`;

    expect(parseGitLog(stdout, GITHUB_WEB_BASE)).toEqual([
      {
        hash: COMMIT_HASH_1,
        shortHash: "1111111",
        date: null,
        subject: "commit with bad date",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_1}`,
      },
    ]);
  });

  it("falls back to '(no subject)' when subject is empty or omitted", () => {
    const stdout = [
      `${COMMIT_HASH_1}\t${COMMIT_DATE_1}\t`,
      `${COMMIT_HASH_2}\t${COMMIT_DATE_2}`,
    ].join("\n");

    expect(parseGitLog(stdout, GITHUB_WEB_BASE)).toEqual([
      {
        hash: COMMIT_HASH_1,
        shortHash: "1111111",
        date: COMMIT_DATE_1,
        subject: "(no subject)",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_1}`,
      },
      {
        hash: COMMIT_HASH_2,
        shortHash: "abcdef1",
        date: COMMIT_DATE_2,
        subject: "(no subject)",
        url: `${GITHUB_WEB_BASE}/commit/${COMMIT_HASH_2}`,
      },
    ]);
  });
});
