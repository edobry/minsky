import { describe, expect, test } from "bun:test";
import { publishChecked } from "../packages/domain/src/repository/pr-publication-check";
import type { ExecFn } from "../.minsky/hooks/pr-context";
import { checkProposal, parseChanges } from "./check-pr-execution-evidence";

const head = "a".repeat(40);
const base = "b".repeat(40);
const title = "Exercise both checks";
const tests = ["a.test.ts", "b.spec.tsx"];
const evidence = "## Execution evidence\nbun test a b existing\n30 pass, 0 fail across 3 files";
const plain = evidence.replace("Execution evidence", "Testing");
const stored = {
  number: 8,
  state: "open",
  title,
  body: evidence,
  changed_files: 2,
  head: { sha: head },
  base: { sha: base },
};
const files = tests.map((filename) => ({ filename, status: "added" }));
const diff = "A\0a.test.ts\0A\0b.spec.tsx\0";
const proposed = { mode: "create", head, title, body: plain };

function fixture(
  options: {
    stored?: typeof stored;
    after?: typeof stored;
    files?: unknown;
    listingFails?: boolean;
    localHead?: string;
    remoteHead?: string;
    diff?: string;
  } = {}
): ExecFn {
  let views = 0;
  return (cmd) => {
    const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
    if (cmd[1] === "remote") return ok("https://github.com/example/project.git");
    if (cmd[1] === "rev-parse") return ok(options.localHead ?? head);
    if (cmd[1] === "symbolic-ref") return ok("refs/heads/topic");
    if (cmd[1] === "ls-remote") {
      return ok(`${base}\trefs/heads/main\n${options.remoteHead ?? head}\trefs/heads/topic`);
    }
    if (cmd[1] === "merge-base") return ok("");
    if (cmd[1] === "diff") {
      expect(cmd).toContain(`${base}...${options.remoteHead ?? head}`);
      expect(cmd).toContain("-z");
      return ok(options.diff ?? diff);
    }
    if (cmd[2] === "repos/example/project/pulls/8/files") {
      if (options.listingFails) return { stdout: "", stderr: "unavailable", exitCode: 1 };
      expect(cmd).toContain("--paginate");
      return ok(JSON.stringify(options.files ?? files));
    }
    if (cmd[2] === "repos/example/project/pulls/8") {
      views++;
      return ok(
        JSON.stringify(views > 1 && options.after ? options.after : (options.stored ?? stored))
      );
    }
    throw new Error(`unexpected command ${cmd[1]}`);
  };
}

describe("before submitting the complete PR description", () => {
  const check = (proposal: unknown, exec = fixture()) => checkProposal(proposal, "/example", exec);
  test("main integration makes a modified test an addition before the PR is sent", async () => {
    const old = check(proposed, fixture({ diff: "M\0a.test.ts\0" }));
    expect(old.status).toBe("not-required");
    expect(old.preflightLine).toBeString();
    const moved = "d".repeat(40);
    const after = check(
      { ...proposed, head: moved },
      fixture({ localHead: moved, remoteHead: moved, diff: "A\0a.test.ts\0" })
    );
    expect(after.status).toBe("missing");
    expect(after.preflightLine).toBeUndefined();
    const request = {
      owner: "example",
      repo: "project",
      head: "topic",
      base: "main",
      title,
      body: `${old.preflightLine}\n${plain}`,
      draft: false,
    };
    let calls = 0;
    const submit = async (branch: string) =>
      publishChecked(
        request,
        async (ref) => (ref === "topic" ? branch : base),
        async (value) => {
          calls++;
          return value.body;
        }
      );
    await expect(submit(moved)).rejects.toThrow();
    expect(calls).toBe(0);
    expect(await submit(head)).toBe(plain);
    expect(calls).toBe(1);
  });

  test("a new PR uses the pushed branch, including both tests", () => {
    expect(check(proposed)).toMatchObject({ status: "missing", required: tests });
    expect(check({ ...proposed, body: evidence })).toMatchObject({
      status: "review",
      required: tests,
    });
    expect(check(proposed, fixture({ diff: "M\0a.test.ts\0" })).status).toBe("not-required");
  });
  test("a replacement cannot borrow the marker from the stored text or its title", () => {
    expect(check({ mode: "edit", head, number: 8, body: plain, title: evidence }).status).toBe(
      "missing"
    );
    expect(
      check(
        { mode: "edit", head, number: 8, body: evidence },
        fixture({
          stored: { ...stored, body: plain },
        })
      ).status
    ).toBe("review");
  });
  test("the final check reads the stored description, never an earlier proposal", () => {
    const current = { mode: "merge", number: 8, head };
    expect(check(current).status).toBe("review");
    expect(check(current, fixture({ stored: { ...stored, body: plain } })).status).toBe("missing");
    expect(() => check({ ...current, body: evidence })).toThrow();
  });
  test("a marker is never an attestation of a passing run", () => {
    expect(check({ ...proposed, body: "## Execution evidence" }).status).toBe("missing");
    expect(check({ ...proposed, body: "## Execution evidence\n1 fail" }).status).toBe("review");
    expect(check({ ...proposed, title: `[unverified-tests] ${title}` }).status).toBe("bypass");
  });
  test("incomplete or changing inputs stop the check", () => {
    for (const exec of [
      fixture({ listingFails: true }),
      fixture({ files: files.slice(1) }),
      fixture({ files: [files[0], files[0]] }),
      fixture({ files: [files[0], {}] }),
      fixture({ after: { ...stored, body: plain } }),
      fixture({ after: { ...stored, head: { sha: base } } }),
      fixture({ stored: { ...stored, state: "closed" } }),
    ]) {
      expect(() => check({ mode: "merge", head, number: 8 }, exec)).toThrow();
    }
    expect(() => check(proposed, fixture({ localHead: base }))).toThrow();
    expect(() => check(proposed, fixture({ remoteHead: base }))).toThrow();
    expect(() => check({ ...proposed, body: undefined })).toThrow();
    expect(() => check({ ...proposed, head: "abc" })).toThrow();
  });
  test("paths and rename origins survive the NUL-delimited diff", () => {
    const changes = "R096\0old name.ts\0scripts/new name.ts\0C100\0x.ts\0test\na.spec.ts\0";
    expect(parseChanges(changes)).toEqual([
      { filename: "scripts/new name.ts", previous_filename: "old name.ts", status: "renamed" },
      { filename: "test\na.spec.ts", previous_filename: "x.ts", status: "copied" },
    ]);
    for (const broken of ["A\0", "U\0x\0", "R100\0a\0", "M\0x", ""]) {
      expect(() => parseChanges(broken)).toThrow();
    }
  });
});
