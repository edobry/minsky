/**
 * The env-var/DEPLOY.md census, and the extractors it rests on (mt#1566).
 *
 * Two halves, deliberately separated:
 *
 *  - **Extractor unit tests** run against inline fixtures. They are where the
 *    read patterns are pinned, and they can fail for a reason you can read.
 *  - **The census** runs against the REAL `services/` tree, which is the only
 *    thing that can answer "is a newly-added env var documented". A fixture
 *    cannot drift the way the tree can — the same justification as
 *    `.minsky/hooks/hook-module-inventory.test.ts`.
 */

import { describe, test, expect } from "bun:test";
import {
  extractDirectReads,
  extractHelperReads,
  extractRegistryNames,
  extractEnvNames,
  envReadLocations,
  undocumentedNames,
  stripComments,
  auditAll,
  loadGrandfather,
  ENV_HELPER_NAMES,
} from "./check-service-env-docs";

/**
 * The grandfather list MAY ONLY SHRINK.
 *
 * This ceiling is the mechanism: raising it is a visible, deliberate edit that a
 * reviewer sees, where growing a JSON list quietly is not. Every legacy exemption
 * has a runbook entry. The check covers the read patterns it can recognize.
 */
const GRANDFATHER_CEILING = 0;

describe("extractors — literal reads, helpers and registries", () => {
  test('pattern 1: process.env.X and process.env["X"]', () => {
    const code = `const a = process.env.MINSKY_ALPHA; const b = process.env["MINSKY_BETA"];`;
    expect(extractDirectReads(code).sort()).toEqual(["MINSKY_ALPHA", "MINSKY_BETA"]);
  });

  test("pattern 2: the config helper family", () => {
    const code = `
      const p = requireEnv("REVIEWER_PROVIDER");
      const m = optionalEnv("REVIEWER_MODEL", "gpt-5");
      const t = parsePositiveIntEnv("REVIEWER_MODEL_TIMEOUT_MS", 120_000);
    `;
    expect(extractHelperReads(code).sort()).toEqual([
      "REVIEWER_MODEL",
      "REVIEWER_MODEL_TIMEOUT_MS",
      "REVIEWER_PROVIDER",
    ]);
  });

  test("pattern 2 covers every helper the module declares", () => {
    // Guards the list itself: adding a helper to ENV_HELPER_NAMES without the
    // scanner picking it up would silently narrow coverage.
    for (const helper of ENV_HELPER_NAMES) {
      expect(extractHelperReads(`${helper}("MINSKY_PROBE_VALUE")`)).toEqual(["MINSKY_PROBE_VALUE"]);
    }
  });

  test("pattern 3: names inside a *_ENV_VARS / *_ENV_VAR_NAMES registry", () => {
    const code = `
      export const RECOVERY_FLAG_ENV_VARS = [
        ["composition_convergence", "REVIEWER_COMPOSITION_CONVERGENCE_ENABLED"],
      ] as const;
      export const REVIEWER_CALLTIME_ENV_VAR_NAMES = {
        TOOLLOOP_RETRY_ON_TIMEOUT: "REVIEWER_TOOLLOOP_RETRY_ON_TIMEOUT",
      } as const;
    `;
    const found = extractRegistryNames(code);
    expect(found).toContain("REVIEWER_COMPOSITION_CONVERGENCE_ENABLED");
    expect(found).toContain("REVIEWER_TOOLLOOP_RETRY_ON_TIMEOUT");
  });

  test("pattern 3 stops at its own declaration — a later literal is not swept in", () => {
    // A literal outside the registry must not create a runbook requirement.
    const code = `
      const SOME_ENV_VARS = ["MINSKY_INSIDE"] as const;
      const somethingElse = { label: "MINSKY_OUTSIDE" };
    `;
    const found = extractRegistryNames(code);
    expect(found).toContain("MINSKY_INSIDE");
    expect(found).not.toContain("MINSKY_OUTSIDE");
  });

  test("a name mentioned only in a comment is not a read", () => {
    // Otherwise this file's own prose, and every docblock naming a var, would
    // register as a read — and worse, would make an unread var look read.
    const code = `
      /** mentions MINSKY_ONLY_PROSE in a block comment */
      // and MINSKY_ONLY_PROSE again
      const real = process.env.MINSKY_REAL_READ;
    `;
    expect(stripComments(code)).not.toContain("MINSKY_ONLY_PROSE");
    expect(extractEnvNames(code)).toEqual(["MINSKY_REAL_READ"]);
  });

  test("stripComments preserves line numbering (PR #3638 R1, BLOCKING)", () => {
    // The standalone utility must still preserve lines for its callers.
    const code = [
      "const before = 1;",
      "/*",
      " * three",
      " * lines",
      " */",
      "const after = 2;",
    ].join("\n");
    const stripped = stripComments(code);
    expect(stripped.split("\n").length).toBe(code.split("\n").length);
    // And the name still lands on its real line.
    expect(stripped.split("\n").findIndex((l) => l.includes("after"))).toBe(5);
  });

  test("a brace inside a string literal does not close a registry early", () => {
    // A quoted closing brace is data, not the end of the registry.
    const code = `const TRICKY_ENV_VARS = { a: "MINSKY_FIRST_}", b: "MINSKY_SECOND" } as const;`;
    const found = extractRegistryNames(code);
    expect(found).toContain("MINSKY_SECOND");
  });

  test("extractEnvNames unions all three patterns", () => {
    const code = `
      const DEMO_ENV_VARS = ["MINSKY_FROM_REGISTRY"] as const;
      const a = process.env.MINSKY_FROM_DIRECT;
      const b = requireEnv("MINSKY_FROM_HELPER");
    `;
    expect([...new Set(extractEnvNames(code))].sort()).toEqual([
      "MINSKY_FROM_DIRECT",
      "MINSKY_FROM_HELPER",
      "MINSKY_FROM_REGISTRY",
    ]);
  });
});

describe("runbook tokens", () => {
  const short = ["SWEEPER_ENABLED", "SWEEPER_INTERVAL_MS"];
  const long = short.map((name) => `MERGE_STATE_${name}`);

  test("a longer setting does not document the shorter one or vice versa", () => {
    const reads = extractEnvNames(
      'process.env.SWEEPER_ENABLED; parsePositiveIntEnv("SWEEPER_INTERVAL_MS", 42);'
    );
    expect(undocumentedNames(reads, long.join(" "))).toEqual(short);
    expect(undocumentedNames(long, short.join(" "))).toEqual(long);
  });

  test("letters, digits and underscores on either side are part of the token", () => {
    for (const edge of ["_", "X", "x", "9"]) {
      const doc = short.flatMap((name) => [edge + name, name + edge]).join(" ");
      expect(undocumentedNames(short, doc)).toEqual(short);
    }
  });

  test("Markdown formatting, assignment and punctuation delimit names", () => {
    const doc = "| `SWEEPER_ENABLED` | disabled |\n- (SWEEPER_INTERVAL_MS=2000).";
    expect(undocumentedNames(short, doc)).toEqual([]);
  });
});

describe("constant keys at environment reads", () => {
  test("locations identify the first actual read even after a comment or similar name", () => {
    const code = [
      'const KEY = "APP_MODE";',
      "/* process.env[KEY]",
      "   more prose */",
      'const note = "SWEEPER_ENABLED";',
      "process.env.MERGE_STATE_SWEEPER_ENABLED;",
      "process.env[KEY];",
      "process.env[KEY];",
      'optionalEnv("SWEEPER_ENABLED");',
    ].join("\n");
    const locations = envReadLocations(code);
    expect(locations.get("APP_MODE")).toBe(6);
    expect(locations.get("SWEEPER_ENABLED")).toBe(8);
  });

  test("direct reads use a same-file constant regardless of its binding name", () => {
    const code = `
      const CHUNK = "REVIEWER_CHUNK_CONCURRENCY";
      const flagKey = "REVIEWER_SECOND_REVIEW" as const;
      export const RETRIGGER_TOKEN_ENV_VAR = "REVIEWER_RETRIGGER_TOKEN";
      const TTL: string = "REVIEWER_INFLIGHT_MARKER_TTL_MS";
      use(process.env[CHUNK], process.env[flagKey]);
      use(process.env[RETRIGGER_TOKEN_ENV_VAR], process.env[TTL]);
    `;
    expect(extractEnvNames(code).sort()).toEqual([
      "REVIEWER_CHUNK_CONCURRENCY",
      "REVIEWER_INFLIGHT_MARKER_TTL_MS",
      "REVIEWER_RETRIGGER_TOKEN",
      "REVIEWER_SECOND_REVIEW",
    ]);
  });

  test("the helper receives the class field with the process environment fallback", () => {
    const code = `
      const DISABLE_KEY = "REVIEWER_DISABLE_STALENESS_EXIT";
      function disabled(env: Record<string, string>) {
        return env[DISABLE_KEY];
      }
      class Exit {
        private readonly env: Record<string, string>;
        constructor(options) { this.env = options.env ?? (process.env as Record<string, string>); }
        check() { return disabled(this.env); }
      }
    `;
    expect(extractEnvNames(code)).toEqual(["REVIEWER_DISABLE_STALENESS_EXIT"]);
    expect(envReadLocations(code).get("REVIEWER_DISABLE_STALENESS_EXIT")).toBe(4);
    expect(extractEnvNames(code.replace("disabled(this.env)", "disabled(other)"))).toEqual([]);
    expect(extractEnvNames(code.replace("process.env", "defaults"))).toEqual([]);
  });

  test("built-in process imports keep direct and constant reads across local shadows", () => {
    for (const binding of [
      'import process from "node:process";',
      'import * as process from "node:process";',
      'import process from "process";',
      'import * as process from "process";',
      'import { default as process } from "node:process";',
      'import process = require("node:process");',
      'const process = require("node:process");',
      'const process = require("process");',
    ]) {
      const code = `
        ${binding}
        const KEY = "APP_LABEL";
        function local(process) { return process.env.OTHER_NAME; }
        use(process.env.APP_MODE, process.env["APP_TEXT"], process.env[KEY]);
      `;
      expect(extractEnvNames(code)).toEqual(["APP_MODE", "APP_TEXT", "APP_LABEL"]);
    }
  });

  test("an unrelated import named process does not supply the built-in environment", () => {
    for (const binding of [
      'import process from "./other";',
      'import * as process from "./other";',
      'import { other as process } from "node:process";',
      'import process = require("./other");',
      'const process = require("./other");',
      'const require = () => other; const process = require("process");',
    ]) {
      expect(extractEnvNames(`${binding} process.env.APP_FAKE;`)).toEqual([]);
    }
  });

  test("a local process object, a write and an unused constant are not setting reads", () => {
    const code = `
      const KEY = "APP_LABEL";
      function fake(process) {
        return [process.env[KEY], process.env.APP_TITLE, process.env["APP_TEXT"]];
      }
      delete process.env[KEY];
      process.env[KEY] = "written";
      const UNUSED = "APP_UNUSED";
    `;
    expect(extractEnvNames(code)).toEqual([]);
  });

  test("a local process parameter cannot establish a process-backed field", () => {
    const code = `
      const KEY = "APP_LABEL";
      function fromMap(env) { return env[KEY]; }
      class Labels {
        private readonly env: Record<string, string>;
        constructor(options, process) { this.env = options.env ?? process.env; }
        get() { return fromMap(this.env); }
      }
    `;
    expect(extractEnvNames(code)).toEqual([]);
  });

  test("a different class can supply an unrelated field with the same name", () => {
    const code = `
      const KEY = "LABEL_COLOR";
      function lookup(env) { return env[KEY]; }
      class Settings {
        private readonly env: Record<string, string>;
        constructor(options) { this.env = options.env ?? process.env; }
      }
      class Labels {
        private readonly env = labels;
        get() { return lookup(this.env); }
      }
    `;
    expect(extractEnvNames(code)).toEqual([]);
  });

  test("a string key alone, a shadowed key and an unrelated map are not reads", () => {
    const code = `
      const UNUSED = "APP_UNUSED";
      const KEY = "APP_LABEL";
      const env = labels;
      labels[KEY]; env[KEY];
      // process.env[KEY];
      /* process.env[UNUSED] */
      const example = "process.env[KEY]";
      function arbitrary(KEY) { return process.env[KEY]; }
      function fromMap(env) { return env[KEY]; }
      fromMap(labels);
    `;
    expect(extractEnvNames(code)).toEqual([]);
  });
});

describe("census over the real services/ tree", () => {
  const grandfather = loadGrandfather();
  const reports = auditAll(grandfather);

  test("the census actually found services to audit", () => {
    // Without this, an empty walk (wrong root, changed layout) would make every
    // assertion below pass vacuously — the check would report on nothing.
    expect(reports.length).toBeGreaterThan(0);
    expect(reports.some((r) => r.hasDeployDoc)).toBe(true);
    // Any service reading anything is enough to prove the walk reached source.
    // An earlier `> 10` coupled this to today's counts (PR #3638 R1,
    // NON-BLOCKING) — it would fail on a legitimate cleanup that removed env
    // vars, which is the direction this whole task is trying to encourage.
    expect(reports.some((r) => r.read.length > 0)).toBe(true);
  });

  test("no service reads an env var that is undocumented and ungrandfathered", () => {
    const failing = reports.flatMap((r) => r.failing.map((n) => `${r.service}: ${n}`));
    expect(failing).toEqual([]);
  });

  test("the grandfather list may only shrink", () => {
    const total = Object.values(grandfather.names).flat().length;
    expect(total).toBeLessThanOrEqual(GRANDFATHER_CEILING);
  });

  test("no grandfathered name is already documented — the list carries no dead weight", () => {
    // The other half of shrink-only: documenting a var in DEPLOY.md without
    // removing it from the list would leave the count overstating the debt, and
    // the ceiling would stop being a real bound.
    const stale = reports.flatMap((r) => r.staleGrandfathered.map((n) => `${r.service}: ${n}`));
    expect(stale).toEqual([]);
  });

  test("a service with a Dockerfile and no DEPLOY.md is reported, not silently skipped", () => {
    // `services/cockpit` is that case today. The assertion is about the SHAPE of
    // the report rather than about cockpit specifically: whatever the set is, a
    // deployable service without a runbook must be visible on the report and
    // must not manufacture per-var failures against a file that does not exist.
    for (const r of reports.filter((r) => r.hasDockerfile && !r.hasDeployDoc)) {
      expect(r.failing).toEqual([]);
      expect(r.hasDeployDoc).toBe(false);
    }
  });
});
