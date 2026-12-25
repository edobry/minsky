#!/usr/bin/env bun
// Tests for the deploy-verification PreToolUse merge gate (mt#2353).

import { describe, expect, test, afterEach } from "bun:test";
import {
  FLAKE_IS_A_BLOCKER_GUIDANCE,
  elideNegatedDeferrals,
  hasDeployVerification,
  hasNoDeployImpactTag,
  checkDeployVerification,
  couldBlockUnreadList,
  isOverrideSet,
  OVERRIDE_ENV_VAR,
  hasUsabilityClaim,
  hasRebuildReinstallAck,
  checkUsabilityClaim,
  isUsabilityClaimOverrideSet,
  USABILITY_CLAIM_OVERRIDE_ENV_VAR,
} from "./require-deploy-verification-before-merge";
import type { PrFile } from "./require-execution-evidence-before-merge";

const INFRA_INDEX = "infra/index.ts";
const REVIEWER_RAILWAY_JSON = "services/reviewer/railway.json";
const SECTION_HEADING = "## Deploy verification:";
const DEPLOY_CHANGE_TITLE = "feat: deploy change";
const NO_SECTION_BODY = "## Summary\nno section";
const f = (filename: string): PrFile => ({ filename, status: "modified" });
const DEPLOY_FILES: PrFile[] = [f(INFRA_INDEX), f(REVIEWER_RAILWAY_JSON)];
// mt#3523 widened isDeploySurfaceFile to services/reviewer/** application
// source, and mt#4013 to root src/** (both are real workflow trigger
// paths), so neither is a valid non-deploy fixture. scripts/** and docs/**
// are outside every deploy workflow's paths: block.
const NON_DEPLOY_FILES: PrFile[] = [f("scripts/app.ts"), f("docs/architecture.md")];

// mt#4013: root src/** is a minsky-mcp deploy surface (bundled into the
// image; a live workflow trigger). A representative src/** file, exercised
// directly against THIS gate below, so the widened classification is pinned
// at the consumer that blocks merges — not only in the map's own tests.
const ROOT_SRC_FILE: PrFile[] = [f("src/mcp/tools/example.ts")];

/** The marker under test, extracted so the fence cases below share one spelling. */
const DV_MARKER = "Deploy verification:";

describe("hasDeployVerification — fence awareness (mt#3530)", () => {
  // Found by sweeping the marker-scanner family, not reported: this blocking gate
  // had the identical defect `hasExecutionEvidence` had. Same paired assertions —
  // quoted-only must fail, the normal shape must still pass.
  test("does NOT count a marker whose only occurrence is inside a code fence", () => {
    const body = [
      "## Summary",
      "",
      "Example shape for reviewers:",
      "",
      "```markdown",
      DV_MARKER,
      "  deployment_wait-for-latest -> SUCCESS",
      "```",
      "",
      "(example only)",
    ].join("\n");
    expect(hasDeployVerification(body)).toBe(false);
  });

  // PR #2533 R1. The content scan used to break on ANY heading-like line, including a
  // `#` comment inside the fenced output. On THIS gate that is exploitable rather than
  // merely untidy: the deferral-text check (mt#2353 Recurrence 3) runs on the collected
  // content, so truncating at a fenced `#` HIDES a deferral that follows it — and a
  // deferral-only section then satisfies a blocking gate.
  //
  // This case discriminates: unfixed -> true (deferral unseen, gate accepts),
  // fixed -> false (deferral seen, gate correctly refuses). Verified both ways.
  test("a deferral hidden after a `#` comment inside the fence is still detected", () => {
    const body = [
      "## Deploy",
      "",
      DV_MARKER,
      "",
      "```bash",
      "# note",
      "will verify later",
      "```",
    ].join("\n");
    expect(hasDeployVerification(body)).toBe(false);
  });

  test("still counts a real marker with its output fenced BENEATH it", () => {
    const body = [
      "## Deploy",
      "",
      DV_MARKER,
      "",
      "```",
      "deployment_wait-for-latest -> SUCCESS (minsky-reviewer)",
      "```",
    ].join("\n");
    expect(hasDeployVerification(body)).toBe(true);
  });
});

describe("hasDeployVerification (mt#2353)", () => {
  test("true for a heading with content on following lines", () => {
    const body = `## Summary\nfoo\n\n${SECTION_HEADING}\nRan deployment_wait-for-latest → SUCCESS; /health 200.\n`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test("true for inline content on the heading line", () => {
    expect(
      hasDeployVerification("Deploy verification: deployment_wait-for-latest returned SUCCESS")
    ).toBe(true);
  });

  test("false for the negation 'No Deploy verification:'", () => {
    expect(hasDeployVerification("No Deploy verification: needed for this change")).toBe(false);
  });

  test("false when the marker has no following content", () => {
    expect(hasDeployVerification(`${SECTION_HEADING}\n\n## Next section\nbody`)).toBe(false);
  });

  test("false when the marker is only inside an HTML comment", () => {
    expect(hasDeployVerification(`<!-- ${SECTION_HEADING} ran it -->\nreal body`)).toBe(false);
  });

  test("false when there is no marker at all", () => {
    expect(hasDeployVerification("## Summary\njust a normal PR body")).toBe(false);
  });

  // Deferral-text-is-not-evidence (mt#2353 Recurrence 3).
  test("false for a deferral-only section ('deferred to §10 post-merge')", () => {
    expect(
      hasDeployVerification(
        `${SECTION_HEADING}\nDeferred to §10 post-merge; target not deployed yet.`
      )
    ).toBe(false);
  });

  test("false for 'will verify later' / 'to be verified' deferrals", () => {
    expect(hasDeployVerification("Deploy verification: will verify it later once deployed")).toBe(
      false
    );
    expect(hasDeployVerification(`${SECTION_HEADING}\nTo be verified after the deploy.`)).toBe(
      false
    );
    expect(
      hasDeployVerification(`${SECTION_HEADING}\nNot yet deployed — pending deployment.`)
    ).toBe(false);
  });

  test("true for a concrete post-merge COMMITMENT that names the action (not a punt)", () => {
    const body = `${SECTION_HEADING}\nWill run deployment_wait-for-latest after merge and confirm SUCCESS + runtime started.`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test("falls through to a later genuine section when an earlier one is a deferral", () => {
    const body = `${SECTION_HEADING}\ndeferred for now\n\n${SECTION_HEADING}\nRan deployment_wait-for-latest -> SUCCESS; /health 200.`;
    expect(hasDeployVerification(body)).toBe(true);
  });
});

/**
 * A NEGATED "defer" is a commitment, not a punt (mt#4041).
 *
 * `DEFERRAL_PATTERN` had no notion of polarity, so a section that committed to
 * the verification was rejected whenever it said what it would NOT do — and
 * this guard's own deny message recommends exactly that phrasing ("NOT a
 * license to defer"), so the careful author was the one who got blocked. Four
 * merges across two sessions (PR #2916 twice; the mt#4022 session twice,
 * mem#981).
 */
describe("hasDeployVerification — negated deferral is a commitment (mt#4041)", () => {
  /**
   * The section from PR #2916, verbatim, that this gate rejected twice. Kept
   * as the literal text rather than a paraphrase: a paraphrase would let the
   * regression pass while the real sentence still failed.
   */
  const PR_2916_SECTION = `${SECTION_HEADING}
This PR touches \`packages/domain/**\` and \`src/adapters/**\`, which the minsky-mcp image bundles — a
deploy surface (root \`src\` is a deploy trigger per mt#4013).

I will run \`mcp__minsky__deployment_wait-for-latest\` immediately after merge, with \`notBefore\` set
to the merge timestamp so a pre-merge deployment cannot satisfy it, and confirm it returns SUCCESS
with the runtime started. A tool or auth flake is a blocker to reconnect
and retry through, not grounds to defer.`;

  test("accepts the exact PR #2916 section that was rejected", () => {
    expect(hasDeployVerification(PR_2916_SECTION)).toBe(true);
  });

  test("NEGATIVE CONTROL: the pre-fix reject-list, run without elision, refuses that same section", () => {
    // The whole defect was that this text reaches DEFERRAL_PATTERN unelided.
    // Asserting the raw pattern still matches it — while the gate now accepts
    // it — is what shows the fix is the elision and not a weakened reject-list.
    expect(/\bdefer(?:red|ring|s)?\b/i.test(PR_2916_SECTION)).toBe(true);
    expect(/\bdefer(?:red|ring|s)?\b/i.test(elideNegatedDeferrals(PR_2916_SECTION))).toBe(false);
  });

  test("accepts the phrasing this guard's OWN deny message recommends", () => {
    // Criterion 3: the message must not steer authors into the trip-wire.
    // Uses the exported constant, so a future reword of the message is checked
    // here rather than discovered by the next blocked merge.
    const body = `${SECTION_HEADING}\nWill run deployment_wait-for-latest after merge. ${FLAKE_IS_A_BLOCKER_GUIDANCE}`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test.each([
    "not a license to defer",
    "not grounds to defer",
    "never deferred",
    "rather than defer",
    "instead of deferring",
    "this is not a deferral",
    "won't defer",
    "will not defer this",
    "cannot defer the check",
  ])("accepts a commitment carrying the disclaimer %p", (disclaimer) => {
    const body = `${SECTION_HEADING}\nWill run deployment_wait-for-latest after merge and confirm SUCCESS — ${disclaimer}.`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test("STILL rejects a real deferral that merely contains the word 'not'", () => {
    // The narrowing must not become a loophole: this is the mt#2353
    // Recurrence-3 sentence, and it carries a negation ("not-yet-deployed")
    // that a clause-level negation check would have wrongly excused.
    expect(
      hasDeployVerification(`${SECTION_HEADING}\nDeferred to §10 because not-yet-deployed.`)
    ).toBe(false);
  });

  test("STILL rejects a deferral sitting after a disclaimer in the same section", () => {
    // The elision is bounded to three words so it cannot swallow a sentence
    // and launder a later punt.
    expect(
      hasDeployVerification(
        `${SECTION_HEADING}\nThis is not a deferral in spirit, but verification is deferred to a follow-up PR.`
      )
    ).toBe(false);
  });

  test("elision blanks the span rather than deleting it, so words cannot fuse", () => {
    // Whitespace is deliberately NOT normalized: the residual only ever feeds a
    // regex test, and collapsing it would be one more transformation to reason
    // about. What matters is that "it," and "now" stay separate tokens.
    expect(elideNegatedDeferrals("run it, not a license to defer now")).toBe("run it,   now");
    expect(elideNegatedDeferrals("run it, not a license to defer now")).not.toContain("it,now");
  });
});

describe("hasDeployVerification (mt#2353) — continued", () => {
  // --- Heading-form marker acceptance, no colon required (mt#2648) ---

  test("true for '## Deploy verification' heading with NO colon", () => {
    const body = `## Summary\nfoo\n\n## Deploy verification\nRan deployment_wait-for-latest -> SUCCESS.\n`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test("true for heading form at any level (h1-h6), colon optional", () => {
    expect(hasDeployVerification("# Deploy verification\nRan deployment_wait-for-latest.")).toBe(
      true
    );
    expect(
      hasDeployVerification("###### Deploy verification\nRan deployment_wait-for-latest.")
    ).toBe(true);
  });

  test("true for heading form case-insensitively with no colon", () => {
    expect(hasDeployVerification("## deploy verification\nSUCCESS confirmed.")).toBe(true);
  });

  test("indented next heading is a section boundary (empty section still blocks)", () => {
    const body = `## Deploy verification\n   ## Next Section\nprose\n`;
    expect(hasDeployVerification(body)).toBe(false);
  });

  test("true for heading form indented up to 3 spaces (CommonMark), false at 4+", () => {
    expect(hasDeployVerification("   ## Deploy verification\nRan it.")).toBe(true);
    // 4+ spaces is a CommonMark code block, not a heading
    expect(hasDeployVerification("    ## Deploy verification\nRan it.")).toBe(false);
  });

  test("still requires a colon for the non-heading plain-label form (unchanged)", () => {
    const body = `## Summary\nfoo\n\nDeploy verification\nRan it.\n`;
    expect(hasDeployVerification(body)).toBe(false);
  });

  test("false for negation in heading-form-without-colon: '## No Deploy verification'", () => {
    const body = `## Summary\nfoo\n\n## No Deploy verification\nNot needed for this change.\n`;
    expect(hasDeployVerification(body)).toBe(false);
  });

  test("false for a deferral-only section in heading-form-without-colon", () => {
    const body = `## Deploy verification\nDeferred to §10 post-merge; not yet deployed.`;
    expect(hasDeployVerification(body)).toBe(false);
  });
});

describe("hasNoDeployImpactTag (mt#2353)", () => {
  test("true when the title carries [no-deploy-impact] (even mid-title)", () => {
    expect(hasNoDeployImpactTag("fix(mt#2353): [no-deploy-impact] comment-only tweak")).toBe(true);
  });

  test("false for an ordinary title", () => {
    expect(hasNoDeployImpactTag("feat(mt#2353): change the deploy config")).toBe(false);
  });
});

describe("checkDeployVerification (mt#2353)", () => {
  test("silent (not blocked) when no deploy surface is touched", () => {
    const r = checkDeployVerification(NON_DEPLOY_FILES, "feat: x", "body");
    expect(r.blocked).toBe(false);
    expect(r.deploySurfaceFiles).toEqual([]);
  });

  test("BLOCKS a deploy-surface PR with no Deploy verification: section", () => {
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, NO_SECTION_BODY);
    expect(r.blocked).toBe(true);
    expect(r.deploySurfaceFiles).toEqual([INFRA_INDEX, REVIEWER_RAILWAY_JSON]);
    expect(r.reason).toContain(DV_MARKER);
    expect(r.reason).toContain("deployment_wait-for-latest");
  });

  test("error message names the accepted marker forms (mt#2648)", () => {
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, NO_SECTION_BODY);
    expect(r.reason).toContain("Accepted marker forms");
    expect(r.reason).toContain("## Deploy verification");
  });

  test("allows a deploy-surface PR that has the Deploy verification: section", () => {
    const body = `${SECTION_HEADING}\nRan deployment_wait-for-latest → SUCCESS.`;
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(false);
  });

  test("mt#4013: BLOCKS a root-src/** PR with no Deploy verification: section (widened surface reaches this gate)", () => {
    const r = checkDeployVerification(ROOT_SRC_FILE, DEPLOY_CHANGE_TITLE, NO_SECTION_BODY);
    expect(r.blocked).toBe(true);
    expect(r.deploySurfaceFiles).toEqual(["src/mcp/tools/example.ts"]);
    expect(r.reason).toContain(DV_MARKER);
  });

  test("mt#4013: allows a root-src/** PR that carries the Deploy verification: section", () => {
    const body = `${SECTION_HEADING}\nRan deployment_wait-for-latest → SUCCESS.`;
    const r = checkDeployVerification(ROOT_SRC_FILE, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(false);
  });

  test("allows a deploy-surface PR with heading-form section with no colon (mt#2648)", () => {
    const body = `## Deploy verification\nRan deployment_wait-for-latest → SUCCESS.`;
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(false);
  });

  test("BLOCKS a deploy-surface PR whose section only DEFERS (deferral-is-not-evidence)", () => {
    const body = `${SECTION_HEADING}\nDeferred to §10 post-merge; not yet deployed.`;
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(true);
  });

  // mt#2809 regression (integration level): reproduces the EXACT payload
  // shape `fetchPrFiles` returns in production — every non-renamed file
  // carries a literal `previous_filename: null` (see the PrFile doc comment
  // in ./pr-context and the deploy-surface-detector.test.ts regression for
  // the jq-projection root cause). Before the fix, `checkDeployVerification`
  // -> `findDeploySurfaceFiles` -> `isDeploySurfaceFile(f.previous_filename)`
  // threw `TypeError: null is not an object (evaluating 'filename.replace')`
  // on this exact shape, which is what every real `session_pr_merge`
  // attempt's file list looks like — hence the observed 8/8 and 10/10 crash
  // rate. This test proves the gate now produces a real verdict instead of a
  // stack trace.
  describe("mt#2809 regression: real verdict on the crashing payload shape", () => {
    const nullPrevFile = (filename: string, status: PrFile["status"] = "modified"): PrFile =>
      ({ filename, status, previous_filename: null }) as unknown as PrFile;

    const crashingFiles: PrFile[] = [
      nullPrevFile("scripts/app.ts"),
      nullPrevFile(REVIEWER_RAILWAY_JSON),
      nullPrevFile("README.md", "added"),
    ];

    test("BLOCKS with a real reason (not a throw) when no Deploy verification: section is present", () => {
      // A throw here (the pre-fix behavior) fails the test on its own; the
      // assertions below confirm it's a REAL verdict, not just "didn't crash".
      const r = checkDeployVerification(crashingFiles, DEPLOY_CHANGE_TITLE, NO_SECTION_BODY);
      expect(r.blocked).toBe(true);
      expect(r.deploySurfaceFiles).toEqual([REVIEWER_RAILWAY_JSON]);
      expect(r.reason).toContain(DV_MARKER);
    });

    test("ALLOWS with a real verdict when the crashing payload also carries a Deploy verification section", () => {
      const body = `${SECTION_HEADING}\nRan deployment_wait-for-latest → SUCCESS; /health 200.`;
      const r = checkDeployVerification(crashingFiles, DEPLOY_CHANGE_TITLE, body);
      expect(r.blocked).toBe(false);
      expect(r.deploySurfaceFiles).toEqual([REVIEWER_RAILWAY_JSON]);
    });
  });

  test("allows (with warning) under the [no-deploy-impact] title bypass", () => {
    const r = checkDeployVerification(DEPLOY_FILES, "fix: [no-deploy-impact] comment", "body");
    expect(r.blocked).toBe(false);
    expect(r.bypassDetected).toBe(true);
    expect(r.deploySurfaceFiles.length).toBeGreaterThan(0);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("[no-deploy-impact] bypass");
    expect(r.warnings[0]).toContain(`${r.deploySurfaceFiles.length} deploy-surface file(s)`);
  });
});

describe("PR body claims of no deploy impact (mt#4913)", () => {
  const tag = "[no-deploy-impact]";
  const schema = "packages/domain/src/storage/schemas/ask-schema.ts";
  const files = [
    f(schema),
    f("scripts/backfill-ask-project-ids.test.ts"),
    f("scripts/backfill-ask-project-ids.ts"),
  ];
  // PR #3575 quoted the tag. Removing only its backticks turns discussion into a claim.
  const quoted = [
    `${DV_MARKER} not applicable — \`${tag}\`. \`isDeploySurfaceFile\` returns false for`,
    "all three changed paths (`scripts/**`, and a schema file that only gains an `export` keyword on an",
    "existing const).",
  ].join("\n");
  const asserted = quoted.replace(`\`${tag}\``, tag);
  const commitment = `${DV_MARKER} After merge, check /health for the deployed revision.`;

  test("rejects the unquoted claim and names the schema that contradicts it", () => {
    const result = checkDeployVerification(files, DEPLOY_CHANGE_TITLE, asserted);

    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(tag);
    expect(result.reason).toContain(schema);
    expect(result.deploySurfaceFiles).toEqual([schema]);
  });

  test("allows the quoted tag from PR #3575", () => {
    expect(checkDeployVerification(files, DEPLOY_CHANGE_TITLE, quoted).blocked).toBe(false);
  });

  test("allows an ordinary commitment for the same schema", () => {
    expect(checkDeployVerification(files, DEPLOY_CHANGE_TITLE, commitment).blocked).toBe(false);
  });

  test("allows a claim when no file touches deployment", () => {
    expect(checkDeployVerification(NON_DEPLOY_FILES, DEPLOY_CHANGE_TITLE, tag).blocked).toBe(false);
  });

  test("keeps the explicit title bypass and its warning even with a body claim", () => {
    const result = checkDeployVerification(files, `${tag} comment only`, asserted);

    expect(result.blocked).toBe(false);
    expect(result.bypassDetected).toBe(true);
    expect(result.warnings).toHaveLength(1);
  });

  test("checks claims outside a valid verification section and names every affected file", () => {
    const body = `${commitment}\n\n## Notes\n${tag}`;
    const result = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);

    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(INFRA_INDEX);
    expect(result.reason).toContain(REVIEWER_RAILWAY_JSON);
  });

  test("ignores examples in fences and hidden template comments", () => {
    const body = [`<!-- ${tag} -->`, "```md", tag, "```", commitment].join("\n");

    expect(checkDeployVerification(files, DEPLOY_CHANGE_TITLE, body).blocked).toBe(false);
  });

  // A span closes on the same run length. A fence can close with a longer run of the
  // same character. Neither kind of example may change how a later claim is read.
  test.each([
    ["double backticks", `\`\`${tag}\`\``],
    ["an embedded backtick", `\`\`a \` ${tag}\`\``],
    ["a shorter fence inside a longer one", `\`\`\`\`md\n\`\`\`\n${tag}\n\`\`\`\``],
    ["a mismatched fence", `~~~\n\`\`\`\n${tag}\n~~~`],
    ["an unterminated fence", `~~~md\n${tag}`],
    ["an inline comment", `Example <!-- ${tag} --> only`],
    ["a multiline comment", `<!--\n${tag}\n-->`],
  ])("ignores a tag inside %s", (_example, markdown) => {
    const body = `${commitment}\n\n${markdown}`;

    expect(checkDeployVerification(files, DEPLOY_CHANGE_TITLE, body).blocked).toBe(false);
    expect(couldBlockUnreadList(DEPLOY_CHANGE_TITLE, body)).toBe(false);
  });

  test.each([
    ["a longer backtick closer", `\`\`\`md\nexample\n\`\`\`\`\n${tag}`],
    ["a longer tilde closer", `~~~md\nexample\n~~~~\n${tag}`],
    ["unmatched inline delimiters", `Text \` ${tag} \`\``],
    ["a quoted comment opener", `\`\`\`\n<!--\n\`\`\`\n${tag}\n<!-- note -->`],
    ["separately quoted comment markers", `\`<!--\` ${tag} \`-->\``],
    ["a link label", `${tag}(https://example.org)`],
  ])("rejects a visible claim with %s", (_example, markdown) => {
    const body = `${commitment}\n\n${markdown}`;
    const result = checkDeployVerification(files, DEPLOY_CHANGE_TITLE, body);

    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(schema);
    expect(couldBlockUnreadList(DEPLOY_CHANGE_TITLE, body)).toBe(true);
  });

  test("requires the file list for a body claim unless the title bypasses the check", () => {
    expect(couldBlockUnreadList(DEPLOY_CHANGE_TITLE, asserted)).toBe(true);
    expect(couldBlockUnreadList(DEPLOY_CHANGE_TITLE, quoted)).toBe(false);
    expect(couldBlockUnreadList(tag, asserted)).toBe(false);
  });

  test("identifies a deploy file renamed out of the deploy surface", () => {
    const filename = "docs/archived-schema.md";
    const renamed: PrFile = { filename, status: "renamed", previous_filename: schema };
    const result = checkDeployVerification([renamed], DEPLOY_CHANGE_TITLE, asserted);

    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(schema);
    expect(result.reason).toContain(filename);
  });
});

describe("isOverrideSet (mt#2353)", () => {
  afterEach(() => {
    delete process.env[OVERRIDE_ENV_VAR];
  });

  test("false when unset", () => {
    delete process.env[OVERRIDE_ENV_VAR];
    expect(isOverrideSet()).toBe(false);
  });

  test("true for 1/true/yes", () => {
    process.env[OVERRIDE_ENV_VAR] = "1";
    expect(isOverrideSet()).toBe(true);
    process.env[OVERRIDE_ENV_VAR] = "true";
    expect(isOverrideSet()).toBe(true);
    process.env[OVERRIDE_ENV_VAR] = "yes";
    expect(isOverrideSet()).toBe(true);
  });

  test("false for other truthy-looking values", () => {
    process.env[OVERRIDE_ENV_VAR] = "0";
    expect(isOverrideSet()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Gap A: build-surface usability-claim check (mt#2545)
// ---------------------------------------------------------------------------

const TRAY_MAIN_RS = "cockpit-tray/src-tauri/src/main.rs";
const TRAY_CARGO_TOML = "cockpit-tray/src-tauri/Cargo.toml";
const BUILD_FILES: PrFile[] = [f(TRAY_MAIN_RS)];
const NON_BUILD_FILES: PrFile[] = [f("src/app.ts"), f("services/reviewer/src/server.ts")];
const USABILITY_CLAIM_TITLE = "feat: add tray deep-link handler";
const USABILITY_CLAIM_BODY = "## Summary\nIt's live — you can use it now.";
const USABILITY_CLAIM_WITH_ACK_BODY =
  "## Summary\nIt's live — you can use it now.\n\nRequires a tray rebuild + reinstall via " +
  "cockpit-tray/scripts/install-local.sh before this is usable.";
const NO_CLAIM_BODY =
  "## Summary\nAdds a new menu item to the tray app.\n\n## Testing\ncargo test green.";

describe("hasUsabilityClaim (mt#2545 Gap A)", () => {
  test("true for 'it's live' / 'you can use it now'", () => {
    expect(hasUsabilityClaim("It's live — you can use it now.")).toBe(true);
  });

  test("true for 'ready to use'", () => {
    expect(hasUsabilityClaim("The new handler is ready to use.")).toBe(true);
  });

  test("true for 'usable now'", () => {
    expect(hasUsabilityClaim("The tray app is usable now.")).toBe(true);
  });

  test("true for the canonical 'go ahead and test' phrasing", () => {
    expect(hasUsabilityClaim("Merged — go ahead and test whenever you like.")).toBe(true);
  });

  test("false when no claim phrase is present", () => {
    expect(hasUsabilityClaim(NO_CLAIM_BODY)).toBe(false);
  });

  test("false for a bare generic 'test it' / 'use it' with no qualifying claim phrase", () => {
    // "test it" / "use it" alone are deliberately excluded (R1 BLOCKING 2) — too
    // generic to be a genuine altitude-4 usability assertion; e.g. a caveat
    // asking the reviewer to verify, not a claim the feature is ready.
    expect(hasUsabilityClaim("You should test it locally before merging.")).toBe(false);
    expect(hasUsabilityClaim("Please use it carefully in staging first.")).toBe(false);
  });

  test("false for a negated claim ('not ready to use')", () => {
    expect(hasUsabilityClaim("The handler is not ready to use yet.")).toBe(false);
  });

  // R1 BLOCKING 3: the negation guard previously only matched an IMMEDIATE
  // same-line prefix ("not " directly before the claim) and missed an
  // intervening word, punctuation, or a line wrap between the negation and
  // the claim. These lock in the windowed-lookback fix.
  test("false for 'not yet ready to use' (intervening word breaks an immediate-prefix check)", () => {
    expect(hasUsabilityClaim("This feature is not yet ready to use.")).toBe(false);
  });

  test("false for a negation separated from the claim by punctuation", () => {
    expect(hasUsabilityClaim("It is NOT, in any real sense, ready to use.")).toBe(false);
    expect(hasUsabilityClaim("Not — repeat, not — usable now.")).toBe(false);
  });

  test("false for a negation on the line before a wrapped claim", () => {
    expect(hasUsabilityClaim("This build is\nnot ready to use.")).toBe(false);
  });

  test("false for common negative-auxiliary phrasings ('isn't', 'won't', 'can't')", () => {
    expect(hasUsabilityClaim("It isn't ready to use yet.")).toBe(false);
    expect(hasUsabilityClaim("This won't be usable now — needs a rebuild.")).toBe(false);
  });

  test("true when a negated claim is followed by a genuine, non-negated claim elsewhere", () => {
    // The windowed guard only voids the SPECIFIC match it's adjacent to — a
    // later, separate, non-negated claim elsewhere in the body still fires.
    expect(
      hasUsabilityClaim("The old handler is not ready to use.\n\nThe new one is ready to use.")
    ).toBe(true);
  });

  test("false when the claim is only inside an HTML comment", () => {
    expect(hasUsabilityClaim("<!-- it's live -->\nreal body with no claim")).toBe(false);
  });
});

describe("hasRebuildReinstallAck (mt#2545 Gap A)", () => {
  test("true when both rebuild and reinstall terms are present", () => {
    expect(
      hasRebuildReinstallAck("Requires a tray rebuild + reinstall via install-local.sh.")
    ).toBe(true);
  });

  test("true regardless of order or proximity", () => {
    expect(
      hasRebuildReinstallAck("Reinstall the app after this merges.\n\nA rebuild is required first.")
    ).toBe(true);
  });

  test("false when only one term is present", () => {
    expect(hasRebuildReinstallAck("Requires a rebuild before use.")).toBe(false);
    expect(hasRebuildReinstallAck("Reinstall the app to pick this up.")).toBe(false);
  });

  test("false when neither term is present", () => {
    expect(hasRebuildReinstallAck(NO_CLAIM_BODY)).toBe(false);
  });

  // NON-BLOCKING 1: punctuation/format/mixed-case variants of the acknowledgment.
  test("true for hyphenated forms ('re-build' / 're-install')", () => {
    expect(hasRebuildReinstallAck("Needs a re-build and a re-install to pick this up.")).toBe(true);
  });

  test("true for mixed/upper case ('REBUILD' / 'ReInstall')", () => {
    expect(hasRebuildReinstallAck("REBUILD the app, then ReInstall it.")).toBe(true);
  });

  test("true across punctuation (comma, ampersand, exclamation)", () => {
    expect(hasRebuildReinstallAck("Rebuild & reinstall required!")).toBe(true);
    expect(hasRebuildReinstallAck("Steps: 1) rebuild, 2) reinstall.")).toBe(true);
  });

  test("true for inflected forms ('rebuilding'/'rebuilt' + 'reinstalling'/'reinstalled')", () => {
    expect(hasRebuildReinstallAck("After rebuilding and reinstalling, verify the menu item.")).toBe(
      true
    );
    expect(hasRebuildReinstallAck("Once rebuilt and reinstalled, the handler is live.")).toBe(true);
  });
});

describe("checkUsabilityClaim (mt#2545 Gap A)", () => {
  test("(1) BLOCKS a build-surface PR with a usability claim and no rebuild ack", () => {
    const r = checkUsabilityClaim(BUILD_FILES, USABILITY_CLAIM_TITLE, USABILITY_CLAIM_BODY);
    expect(r.blocked).toBe(true);
    expect(r.buildSurfaceFiles).toEqual([TRAY_MAIN_RS]);
    expect(r.reason).toContain("claim-confidence.mdc");
    expect(r.reason).toContain("rebuild");
    expect(r.reason).toContain("reinstall");
  });

  test("(2) ALLOWS a build-surface PR with a usability claim AND a rebuild + reinstall ack", () => {
    const r = checkUsabilityClaim(
      BUILD_FILES,
      USABILITY_CLAIM_TITLE,
      USABILITY_CLAIM_WITH_ACK_BODY
    );
    expect(r.blocked).toBe(false);
    expect(r.buildSurfaceFiles).toEqual([TRAY_MAIN_RS]);
  });

  test("(3) passes a non-build-surface PR regardless of body content", () => {
    const r = checkUsabilityClaim(NON_BUILD_FILES, USABILITY_CLAIM_TITLE, USABILITY_CLAIM_BODY);
    expect(r.blocked).toBe(false);
    expect(r.buildSurfaceFiles).toEqual([]);
  });

  test("(4) passes a build-surface PR with no usability claim", () => {
    const r = checkUsabilityClaim(BUILD_FILES, USABILITY_CLAIM_TITLE, NO_CLAIM_BODY);
    expect(r.blocked).toBe(false);
    expect(r.buildSurfaceFiles).toEqual([TRAY_MAIN_RS]);
  });

  test("multiple build-surface files are all reported", () => {
    const r = checkUsabilityClaim(
      [f(TRAY_MAIN_RS), f(TRAY_CARGO_TOML)],
      USABILITY_CLAIM_TITLE,
      USABILITY_CLAIM_BODY
    );
    expect(r.blocked).toBe(true);
    expect(r.buildSurfaceFiles).toEqual([TRAY_MAIN_RS, TRAY_CARGO_TOML]);
  });

  // R1 BLOCKING 1: [no-deploy-impact] must NOT bypass this HARD block — a tray
  // build-surface file IS a deploy/build surface, so the tag would be
  // semantically wrong here and would let the block be trivially skipped. The
  // tag stays scoped to the Railway checkDeployVerification check only.
  test("[no-deploy-impact] title tag does NOT bypass this check (still BLOCKS)", () => {
    const r = checkUsabilityClaim(
      BUILD_FILES,
      "fix: [no-deploy-impact] comment tweak",
      USABILITY_CLAIM_BODY
    );
    expect(r.blocked).toBe(true);
    expect(r.bypassDetected).toBe(false);
    expect(r.reason).toContain("[no-deploy-impact]");
  });

  test("the deny reason names the dedicated override env var, not [no-deploy-impact]", () => {
    const r = checkUsabilityClaim(BUILD_FILES, USABILITY_CLAIM_TITLE, USABILITY_CLAIM_BODY);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("MINSKY_SKIP_USABILITY_CLAIM_CHECK");
  });
});

describe("isUsabilityClaimOverrideSet (mt#2545 Gap A)", () => {
  afterEach(() => {
    delete process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR];
  });

  test("false when unset", () => {
    delete process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR];
    expect(isUsabilityClaimOverrideSet()).toBe(false);
  });

  test("true for 1/true/yes", () => {
    process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR] = "1";
    expect(isUsabilityClaimOverrideSet()).toBe(true);
    process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR] = "true";
    expect(isUsabilityClaimOverrideSet()).toBe(true);
    process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR] = "yes";
    expect(isUsabilityClaimOverrideSet()).toBe(true);
  });

  test("false for other truthy-looking values", () => {
    process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR] = "0";
    expect(isUsabilityClaimOverrideSet()).toBe(false);
  });
});

describe("hasDeployVerification — tracked deferral marker (mt#5869)", () => {
  // The section of PR #4257 as first written, which the gate refused.
  const PR_4257_SECTION = `## Deploy verification

Deploy verification: \`src/mcp/server.ts\` runs in the local MCP server, which restarts itself through this exit, so check it after the merge.

1. The first restart after the merge still uses the old code. Check that \`http://127.0.0.1:48765/health\` shows a new start time and the merge commit.
2. The next change on \`main\` to a server source file is the first restart through the new code. Check the start time and commit again. If the server stays on the old commit for more than two minutes after a tool call, \`minsky mcp restart --execute\` recovers it and this PR should be reverted.

[at3-deferred: mt#5856] Acceptance test 3 (the running server restarts itself after a merge) can only run after the merge.`;

  test("accepts PR #4257's original section", () => {
    expect(hasDeployVerification(PR_4257_SECTION)).toBe(true);
  });

  // Commitments as merged PRs wrote them, each with the marker added.
  test.each([
    "After merge, wait for the deployment of the merge commit and confirm its build identity.",
    "After the merge, whoever merges waits for the service deployment created after the merge time, checks that it names the merge commit, and checks health.",
    "After the merge, check that each deployed service builds from the merge commit and that its health endpoint answers with its own service name.",
    "After merge: `deployment_wait-for-latest` for each service with `notBefore` set to the merge time.",
    "Deploy verification: after merge, the hosted MCP service is checked with `deployment_wait-for-latest` for the merge commit and its `/health` identity.",
  ])("accepts a concrete commitment beside a marker: %s", (commitment) => {
    const body = `${SECTION_HEADING}\n${commitment}\n\n[sc1-deferred: mt#1] runs after the merge.`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test("accepts the word 'deferred' when another sentence names the check", () => {
    const body = `${SECTION_HEADING}\nAcceptance test 3 is deferred to mt#1. After merge, run\ndeployment_wait-for-latest and confirm SUCCESS.`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test.each([
    "deferred, see [at3-deferred: mt#1]",
    "[at3-deferred: mt#1]",
    "[at3-deferred: mt#1] Acceptance test 3 can only run after the merge.",
    "Deferred to mt#1: run deployment_wait-for-latest then.",
    "Verification is deferred. We will not run deployment_wait-for-latest.",
    "Deferred. Someone should check /health.",
    "Deferred. Will check /health later.",
    "Deferred. See https://example.com/plan.",
    "Deferred.\n\n```\nrun deployment_wait-for-latest after merge\n```",
  ])("refuses a section that only puts the check off: %s", (section) => {
    expect(hasDeployVerification(`${SECTION_HEADING}\n${section}`)).toBe(false);
  });

  // A line that puts the check off covers the list or paragraph it introduces (mt#6067).
  test.each([
    "Deferred to mt#1:\n- Run `deployment_wait-for-latest` after merge\n- Check `/health`",
    "Deferred to mt#1:\n\n- Run `deployment_wait-for-latest` after merge\n- Check `/health`",
    "To be verified:\n\n1. Check /health returns 200",
    "**Deferred to mt#1:**\n\n* Run deployment_wait-for-latest after merge",
    "Deferred to mt#1:\n\nRun deployment_wait-for-latest after merge.",
    "Deferred to mt#1:\n\n| Check | Result |\n| --- | --- |\n| Run deployment_wait-for-latest after merge | open |",
    "Deferred to mt#1:\n- AT 3\n\n  More about it.\n- Run deployment_wait-for-latest after merge",
    "- Deferred to mt#1:\n  - Run deployment_wait-for-latest after merge",
    "- Deferred to mt#1:\n- Run deployment_wait-for-latest after merge",
    "Verification is deferred.\n\nWe will not do this:\n- run deployment_wait-for-latest after merge",
    "Deferred to mt#1:\n\nThe checks:\n- Run deployment_wait-for-latest after merge",
    "Deferred to mt#1\n- Run deployment_wait-for-latest after merge",
    "Deferred to mt#1, i.e. `deployment_wait-for-latest` after merge.",
    // A put-off label with no subject of its own can only mean the list below it.
    "Deferred to mt#1.\n- Run deployment_wait-for-latest after merge",
    "**Deferred to mt#1**\n\n- Run deployment_wait-for-latest after merge",
    "Deferred (mt#1).\n\n- Run deployment_wait-for-latest after merge",
    "The deploy verification is deferred to mt#1.\n\n- Run deployment_wait-for-latest after merge",
    "To be verified.\n- Run deployment_wait-for-latest after merge",
    "- Deferred to mt#1.\n  - Run deployment_wait-for-latest after merge",
    "Acceptance test 3 is deferred to mt#1\n— run deployment_wait-for-latest after merge",
    "Deferred.\n\nIn a separate task:\n- Run deployment_wait-for-latest after merge",
  ])("refuses a check listed under a line that puts it off: %s", (section) => {
    expect(hasDeployVerification(`${SECTION_HEADING}\n${section}`)).toBe(false);
  });

  const LIST_MARKERS = [
    ...["-", "*", "+", "•", "–", "1.", "1)", "(1)", "a)", "a.", "(a)", "ii)", "[ ]", "[x]"],
    ...["- [ ]", "1. [ ]", "**1.**"],
  ];

  test.each(LIST_MARKERS)("refuses a postponed list and accepts a planned one: %s", (marker) => {
    const items = [
      `${marker} Acceptance test 3`,
      `${marker} Run deployment_wait-for-latest after merge`,
    ];
    for (const separator of ["\n", "\n\n"]) {
      const list = items.join(separator);
      const verdict = (above: string) =>
        hasDeployVerification(`${SECTION_HEADING}\n${above}${separator}${list}`);
      expect(verdict("Deferred to mt#1:")).toBe(false);
      expect(verdict("Deferred to mt#1.")).toBe(false);
      expect(verdict("Acceptance test 4 is deferred to mt#1. After merge:")).toBe(true);
    }
  });

  test.each([
    "After merge (not before):",
    "What cannot run before the merge:",
    "No migration needed",
    "This may take a few minutes:",
    "What should answer after the merge:",
    "Post-merge follow-up:",
  ])("a negation or a modal verb above the list does not refuse it: %s", (above) => {
    const body = `${SECTION_HEADING}\n[at3-deferred: mt#1]\n\n${above}\n- Run deployment_wait-for-latest after merge`;
    expect(hasDeployVerification(body)).toBe(true);
  });

  test.each([
    "Acceptance test 3 is deferred to mt#1.\n\nAfter merge:\n- Run `deployment_wait-for-latest`\n- Check `/health`",
    "Acceptance test 3 is deferred to mt#1. After merge:\n\n1. Run deployment_wait-for-latest",
    "Deferred to mt#1:\n- Acceptance test 3\n\nAfter merge, run deployment_wait-for-latest.",
    "Deferred to mt#1:\n- Acceptance test 3\n\nAfter merge:\n- Run deployment_wait-for-latest",
    "- Deferred to mt#1: acceptance test 3\n- Run deployment_wait-for-latest after merge",
    "- Deferred to mt#1\n- Run deployment_wait-for-latest after merge",
    "- Deferred to mt#1:\n  - Acceptance test 3\n- Run deployment_wait-for-latest after merge",
    "- After merge:\n  - Run deployment_wait-for-latest\n- Acceptance test 3 is deferred to mt#1",
    "Not a license to defer:\n- Run deployment_wait-for-latest after merge",
    "[at3-deferred: mt#1]\n\n- Run deployment_wait-for-latest after merge",
    "Acceptance test 3 is deferred to mt#1.\n- Run deployment_wait-for-latest after merge",
    "Acceptance test 3 is deferred to mt#1\n\n- Run deployment_wait-for-latest after merge",
    "Deferred: acceptance test 3.\n- Run deployment_wait-for-latest after merge",
  ])("accepts a check that the put-off line does not introduce: %s", (section) => {
    expect(hasDeployVerification(`${SECTION_HEADING}\n${section}`)).toBe(true);
  });

  test("the refusal says a section was found and quotes the words", () => {
    const body = "Deploy verification: deferred, see [at3-deferred: mt#1]";
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain('found and refused: it puts the check off ("deferred")');
    expect(r.reason).not.toContain("has no deploy-verification section");
  });

  test("the refusal of a listed check points at the line that introduces it", () => {
    const body = `${SECTION_HEADING}\nDeferred to mt#1:\n- Run deployment_wait-for-latest after merge`;
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("not under a line that puts it off");
  });

  test("the refusal quotes the marker when it is the only put-off text", () => {
    const body = "Deploy verification: [at3-deferred: mt#1]";
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, body);
    expect(r.reason).toContain('("[at3-deferred: mt#1]")');
  });

  test("the refusal for an absent section still says there is none", () => {
    const r = checkDeployVerification(DEPLOY_FILES, DEPLOY_CHANGE_TITLE, NO_SECTION_BODY);
    expect(r.reason).toContain("has no deploy-verification section");
  });
});
