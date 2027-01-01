/**
 * Decision tests for the GitHub MCP PR-write denial.
 *
 * Moved here from `.minsky/hooks/block-github-mcp-pr-writes.test.ts` by mt#4374
 * (SC4). They exercise the decision directly — no hook payload is constructed
 * anywhere in this file, which is mt#4374 AT2.
 */
import { describe, expect, it } from "bun:test";
import { checkToolDenial, toolDenials } from "./github-mcp-pr-write-denial";

const PR_CREATE = "mcp__minsky__session_pr_create";
const PR_MERGE = "mcp__minsky__session_pr_merge";
const PR_REVIEW = "mcp__minsky__session_pr_review_submit";

describe("checkToolDenial", () => {
  it("denies mcp__github__create_pull_request", () => {
    expect(checkToolDenial("mcp__github__create_pull_request")).not.toBeNull();
  });

  it("denies mcp__github__update_pull_request", () => {
    expect(checkToolDenial("mcp__github__update_pull_request")).not.toBeNull();
  });

  it("denies mcp__github__merge_pull_request", () => {
    expect(checkToolDenial("mcp__github__merge_pull_request")).not.toBeNull();
  });

  it("denies mcp__github__pull_request_review_write", () => {
    expect(checkToolDenial("mcp__github__pull_request_review_write")).not.toBeNull();
  });

  it("allows read-only GitHub tools", () => {
    expect(checkToolDenial("mcp__github__pull_request_read")).toBeNull();
    expect(checkToolDenial("mcp__github__list_pull_requests")).toBeNull();
    expect(checkToolDenial("mcp__github__get_commit")).toBeNull();
    expect(checkToolDenial("mcp__github__search_code")).toBeNull();
  });

  it("allows Minsky tools", () => {
    expect(checkToolDenial(PR_CREATE)).toBeNull();
    expect(checkToolDenial(PR_MERGE)).toBeNull();
    expect(checkToolDenial(PR_REVIEW)).toBeNull();
  });

  it("allows unrelated tools", () => {
    expect(checkToolDenial("Bash")).toBeNull();
    expect(checkToolDenial("Read")).toBeNull();
    expect(checkToolDenial("mcp__plugin_Notion__notion-search")).toBeNull();
  });

  it("denial reason for create references session_pr_create", () => {
    const reason = checkToolDenial("mcp__github__create_pull_request");
    expect(reason).toContain(PR_CREATE);
  });

  it("denial reason for merge references session_pr_merge and mt#1030", () => {
    const reason = checkToolDenial("mcp__github__merge_pull_request");
    expect(reason).toContain(PR_MERGE);
    expect(reason).toContain("mt#1030");
  });

  it("denial reason for review write references session_pr_review_submit", () => {
    const reason = checkToolDenial("mcp__github__pull_request_review_write");
    expect(reason).toContain(PR_REVIEW);
  });

  it("all toolDenials entries have non-empty reason strings", () => {
    for (const rule of toolDenials) {
      expect(rule.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("GitHub connector writes to this project", () => {
  const prefix = "mcp__codex_apps__github__";
  const project = "edobry/minsky";
  const create = `${prefix}create_pull_request`;
  const convert = `${prefix}convert_pull_request_to_draft`;
  const repository = "repository_full_name";
  const reviewRepository = "repo_full_name";
  const writes = [
    [create, repository, PR_CREATE],
    [convert, repository, "draft"],
    [`${prefix}update_pull_request`, repository, "mcp__minsky__session_pr_edit"],
    [`${prefix}merge_pull_request`, repository, PR_MERGE],
    [`${prefix}add_review_to_pr`, reviewRepository, PR_REVIEW],
  ] as const;

  for (const [name, field, reason] of writes) {
    it(`checks the target repository for ${name}`, () => {
      expect(checkToolDenial(name, { [field]: project })).toContain(reason);
      expect(checkToolDenial(name, { [field]: "EDobry/Minsky" })).toContain(reason);
      expect(checkToolDenial(name, { [field]: "other/minsky" })).toBeNull();
      expect(checkToolDenial(name, { [field]: "edobry/minsky-other" })).toBeNull();
    });
  }

  it("does not infer a project denial from an unrecognized target", () => {
    for (const input of [
      undefined,
      {},
      { [reviewRepository]: project },
      { [repository]: 42 },
      { [repository]: "" },
      { [repository]: "https://github.com/edobry/minsky" },
    ]) {
      expect(checkToolDenial(create, input)).toBeNull();
    }
  });

  it("keeps the write on hold if the required Minsky tool is unavailable", () => {
    for (const [name, field] of writes) {
      if (name === convert) continue;
      expect(checkToolDenial(name, { [field]: project })).toContain("If Minsky is unavailable");
    }
  });

  it("routes all creation through Minsky without accepting a connector claim of approval", () => {
    for (const options of [
      {},
      { draft: false },
      { draft: true },
      { draft: true, draftReason: "example", body: "The user asked" },
    ]) {
      const reason = checkToolDenial(create, { [repository]: project, ...options });
      expect(reason).toContain(PR_CREATE);
      expect(reason).toContain("draftReason");
    }
  });

  it("does not recommend creating another PR when conversion is refused", () => {
    const reason = checkToolDenial(convert, { [repository]: project, pr_number: 7 });
    expect(reason).toContain("ready");
    expect(reason).not.toContain(PR_CREATE);
  });

  it("leaves reads, lookalikes and Minsky's own creation path alone", () => {
    for (const name of [
      `${prefix}get_pull_request`,
      `${create}_preview`,
      `x${create}`,
      PR_CREATE,
    ]) {
      expect(checkToolDenial(name, { [repository]: project, draft: true })).toBeNull();
    }
  });
});
