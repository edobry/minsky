/* eslint-disable custom/no-real-fs-in-tests -- the subject is the committed short source and the
   committed rules it was compared with; an injected fs would only assert something about itself. */
/**
 * The committed short text against the committed rules. It runs with `compile.shortText` off, so
 * an always-loaded rule cannot change without someone comparing the short text with it.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import realFs from "node:fs/promises";
import { join } from "node:path";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { classifyRuleType, RuleType } from "../rules/rule-classifier";
import { assembleShortText, SHORT_TEXT_MAX_BYTES, SHORT_TEXT_SOURCE } from "./short-text";
import { findShortTextDrift, hashRuleBody, SHORT_TEXT_COMPARED } from "./short-text-drift";
import { parseShortTextScopes, SHORT_TEXT_SCOPES } from "./short-text-scopes";
import { makeAgentsMdTarget } from "./targets/agents-md";
import { makeClaudeMdTarget } from "./targets/claude-md";
import { loadAdaptedRules } from "./targets/rule-loader";
import type { MinskyCompileFsDeps } from "./types";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const read = (path: string): string => String(readFileSync(join(REPO_ROOT, path), "utf8"));
// The `./` makes the literal a path that the related-test selector can see.
const SOURCE = read("./.minsky/rules/always-loaded/short.md");

describe("findShortTextDrift", () => {
  const rules = [{ id: "made-up", content: "Body.\n" }];

  test("is silent when every body is the one compared", () => {
    expect(findShortTextDrift(rules, { "made-up": hashRuleBody("Body.") })).toEqual([]);
  });

  test("names a rule whose body changed, and says what to do", () => {
    const [problem] = findShortTextDrift(rules, { "made-up": hashRuleBody("Older body.") });

    expect(problem).toContain('"made-up" changed');
    expect(problem).toContain(SHORT_TEXT_SOURCE);
    expect(problem).toContain(SHORT_TEXT_COMPARED);
    expect(problem).toContain(hashRuleBody("Body."));
  });

  test("is enough for a reader who has never heard of the short text", () => {
    const [problem] = findShortTextDrift(rules, { "made-up": hashRuleBody("Older body.") });

    expect(problem).toContain("short, hand-written version of the always-loaded rules");
    expect(problem).toContain("compile.shortText");
    expect(problem).toContain(".minsky/rules/made-up.mdc");
    expect(problem).toContain(`"made-up": "${hashRuleBody("Body.")}"`);
  });

  test("names a rule that is not listed", () => {
    expect(findShortTextDrift(rules, {})[0]).toContain('"made-up" is not listed');
  });

  test("names a listed rule that is no longer always-loaded", () => {
    const [problem] = findShortTextDrift([], { gone: "0" });

    expect(problem).toContain('"gone" is listed');
    expect(problem).toContain("short, hand-written version of the always-loaded rules");
  });
});

describe("Mac Postgres guidance for throwaway benchmarks", () => {
  function expectServerPolicy(guide: string): void {
    // A warning elsewhere about pruning Docker says nothing about choosing a server.
    const part = guide.split(/\n\s*\n|\n- /).find((p) => p.includes("Mac Postgres servers"));
    const policy = part?.replace(/\s+/g, " ") ?? "";

    expect(policy).toContain("Run Mac Postgres servers only in Docker");
    expect(policy).toContain("private sockets");
    expect(policy).toContain("benchmarks");
    expect(policy).toContain("rehearsals");
    expect(policy).toContain("tests");
    expect(policy).toContain("scripts/lib/throwaway-postgres.ts");
    expect(policy).toContain("If Docker fails, stop");
    expect(policy).toContain("Native `psql` and `pg_dump` clients are fine");
  }

  test.each(["codex", "claude"] as const)("reaches %s in short mode", (platform) => {
    expectServerPolicy(assembleShortText(SOURCE, platform));
  });

  test.each(["AGENTS.md", "CLAUDE.md"])("reaches %s without a file or memory match", (path) => {
    expectServerPolicy(read(path));
  });

  for (const { platform, make } of [
    { platform: "codex", make: makeAgentsMdTarget },
    { platform: "claude", make: makeClaudeMdTarget },
  ] as const) {
    test(`the ${platform} target selects its full short guide when enabled`, async () => {
      // Force short mode for both clients regardless of the workspace's current selection.
      const target = make(undefined, undefined, async () => true);
      const result = await target.compile(
        { dryRun: true },
        REPO_ROOT,
        realFs as MinskyCompileFsDeps
      );
      const guide = result.content ?? "";

      expect(guide).toBe(assembleShortText(SOURCE, platform));
      expectServerPolicy(guide);
      // A preview of 136 changes for 15 approved still needs a new decision.
      expect(guide).toContain(
        "changes kind or is ~2× the approved size or more, stop and reconfirm with both counts"
      );
    });
  }

  test("ships in the project’s always-loaded database defaults", async () => {
    const rules = await loadAdaptedRules(REPO_ROOT, realFs as MinskyCompileFsDeps);
    // The generic safety rule also ships to other projects. This choice belongs to this repo.
    const defaults = rules.find((rule) => rule.id === "decision-defaults");
    if (!defaults) throw new Error("Missing decision defaults");

    expect(classifyRuleType(defaults)).toBe(RuleType.ALWAYS_APPLY);
    expectServerPolicy(defaults.content);
  });
});

describe("the committed short text", () => {
  test("gives native Codex readers the file scope list and names each moved rule", () => {
    const guide = assembleShortText(SOURCE, "codex");
    const scopes = parseShortTextScopes(read(SHORT_TEXT_SCOPES));

    expect(guide).toContain(`\`${SHORT_TEXT_SCOPES}\``);
    for (const id of Object.keys(scopes)) expect(guide).toContain(`\`${id}\``);
  });

  test("has been compared with every always-loaded rule as it is now", async () => {
    const skipped: string[] = [];
    const all = await loadAdaptedRules(REPO_ROOT, realFs as MinskyCompileFsDeps, (message) =>
      skipped.push(message)
    );
    const alwaysLoaded = all.filter((rule) => classifyRuleType(rule) === RuleType.ALWAYS_APPLY);
    const compared = JSON.parse(read(SHORT_TEXT_COMPARED)) as Record<string, string>;

    // A rule that does not load would drop out of the comparison unseen.
    expect(skipped).toEqual([]);
    const sources = readdirSync(join(REPO_ROOT, ".minsky", "rules")).filter((file) =>
      file.endsWith(".mdc")
    );
    expect(all.length).toBeGreaterThanOrEqual(sources.length);
    expect(alwaysLoaded.length).toBeGreaterThan(0);
    expect(findShortTextDrift(alwaysLoaded, compared)).toEqual([]);
  });

  test.each([
    ["claude", "CLAUDE", "CODEX"],
    ["codex", "CODEX", "CLAUDE"],
  ] as const)("assembles for %s below the byte limit", (platform, own, other) => {
    const text = assembleShortText(SOURCE, platform);
    const part = (name: string): string =>
      (SOURCE.split(`<!-- ${name} START -->\n`)[1] as string).split(`<!-- ${name} END -->`)[0] ??
      "";

    expect(text).toBe(`${MONOLITHIC_GENERATED_BANNER}\n\n${part("BASE")}${part(own)}`);
    expect(text).not.toContain(part(other));
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(SHORT_TEXT_MAX_BYTES);
  });
});
