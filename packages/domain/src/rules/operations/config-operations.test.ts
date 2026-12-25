/**
 * mt#4866 SC1 — `rules enable|disable` must reject an id that names nothing.
 *
 * Pre-fix behaviour, reproduced live 2026-09-04 at `d667c9634`:
 *
 *     disableRule(ws, "no-such-rule-xyz")
 *       -> {"enabled":[],"disabled":["no-such-rule-xyz"]}
 *
 * and `.minsky/config.yaml` gained:
 *
 *     rules:
 *       presets: []
 *       enabled: []
 *       disabled:
 *         - no-such-rule-xyz
 *
 * `enableRule`/`disableRule` pushed and filtered string arrays with no lookup
 * against any rule source. Combined with the resolver defect fixed in the same
 * task (SC6), that config then resolved to ZERO active rules — so the first
 * `rules disable` a user ran on a fresh project silently deselected everything.
 */
/* eslint-disable custom/no-real-fs-in-tests -- `readRulesSelectionConfig` /
 * `writeRulesSelectionConfig` hardcode `import fs from "fs/promises"` and
 * `RuleService` takes a workspace PATH and reads it directly; neither has an
 * injectable fs seam on this path. Giving them a real scratch workspace is
 * therefore the honest fixture and needs no module patching at all — strictly
 * better than a spyOn per `testing-standards.mdc §Testable Design`. Same
 * rationale and shape as the sibling `crud-operations.test.ts`: mkdtemp() under
 * the OS tmpdir plus afterEach cleanup, which avoids the shared-state and
 * parallel-run races the rule guards against. Extracting an fs seam would change
 * exported signatures with live consumers, which RFC Phase 0 does not scope. */

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  enableRule,
  disableRule,
  readRulesSelectionConfig,
  writeRulesSelectionConfig,
} from "./config-operations";
import { ValidationError } from "../../errors/index";
import { RULE_CORPUS_DIR_ENV } from "../corpus";

const REAL_RULE_ID = "a-real-local-rule";
// mt#4974 SC6 re-pointed id validation from the retired template registry to the
// shipped corpus. The two CASES these fixtures cover are unchanged — a rule init
// writes, and a rule that ships without being written — so only the ids moved.
const SCAFFOLDED_RULE_ID = "key-workflows";
// A rule that ships in the corpus but is NOT scaffolded (tier `opinionated`), so
// it is selectable without ever appearing on disk. This is the same shape the
// seventh template used to have, now the default for 13 of the 17 shipped rules.
const SHIPPED_BUT_UNSCAFFOLDED_ID = "git-safety";
const UNKNOWN_ID = "no-such-rule-xyz";

let scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  scratchDirs = [];
});

/**
 * A workspace carrying one real `.minsky/rules/*.mdc` source and a config file
 * with no `rules:` block — the shape a freshly-initialized project has.
 */
async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mt4866-config-ops-"));
  scratchDirs.push(dir);

  await mkdir(join(dir, ".minsky", "rules"), { recursive: true });
  await writeFile(
    join(dir, ".minsky", "rules", `${REAL_RULE_ID}.mdc`),
    [
      "---",
      `name: ${REAL_RULE_ID}`,
      "description: A rule that exists on disk.",
      "---",
      "",
      "Body.",
    ].join("\n"),
    "utf8"
  );
  await writeFile(join(dir, ".minsky", "config.yaml"), "tasks:\n  backend: minsky\n", "utf8");
  return dir;
}

async function readConfigYaml(dir: string): Promise<string> {
  return String(await readFile(join(dir, ".minsky", "config.yaml"), "utf8"));
}

/**
 * Run `disableRule` with an unknown id against a project that knows exactly
 * `knownCount` ids: the one local rule plus a corpus of `knownCount - 1`. The
 * shipped corpus is larger than the preview, so only the documented corpus
 * override can reach these sizes.
 */
async function unknownIdMessage(knownCount: number): Promise<string> {
  const dir = await makeWorkspace();
  const corpusDir = await mkdtemp(join(tmpdir(), "mt5757-corpus-"));
  scratchDirs.push(corpusDir);
  for (let i = 1; i < knownCount; i++) {
    const body = `---\nname: corpus-${i}\ndescription: Corpus rule.\n---\n\nBody.\n`;
    await writeFile(join(corpusDir, `corpus-${i}.mdc`), body, "utf8");
  }

  const previous = process.env[RULE_CORPUS_DIR_ENV];
  process.env[RULE_CORPUS_DIR_ENV] = corpusDir;
  try {
    await disableRule(dir, UNKNOWN_ID);
  } catch (error) {
    if (error instanceof ValidationError) return error.message;
    throw error;
  } finally {
    if (previous === undefined) delete process.env[RULE_CORPUS_DIR_ENV];
    else process.env[RULE_CORPUS_DIR_ENV] = previous;
  }
  throw new Error("disableRule accepted an unknown id");
}

describe("unknown rule id preview", () => {
  it("adds a total only when the preview leaves ids out", async () => {
    const all = await unknownIdMessage(8);
    const cut = await unknownIdMessage(9);

    expect(all).toContain("corpus-7");
    expect(all).not.toContain("total)");
    expect(cut).toContain("(9 total)");
  });
});

describe("rules selection id validation (mt#4866 SC1)", () => {
  it("disableRule rejects an unknown id and names it", async () => {
    const dir = await makeWorkspace();
    await expect(disableRule(dir, UNKNOWN_ID)).rejects.toThrow(ValidationError);
    await expect(disableRule(dir, UNKNOWN_ID)).rejects.toThrow(UNKNOWN_ID);
  });

  it("enableRule rejects an unknown id and names it", async () => {
    const dir = await makeWorkspace();
    await expect(enableRule(dir, UNKNOWN_ID)).rejects.toThrow(ValidationError);
    await expect(enableRule(dir, UNKNOWN_ID)).rejects.toThrow(UNKNOWN_ID);
  });

  // The half that actually cost something before the fix: the id was PERSISTED.
  it("the config file is not written when the id is rejected", async () => {
    const dir = await makeWorkspace();
    const before = await readConfigYaml(dir);

    await expect(disableRule(dir, UNKNOWN_ID)).rejects.toThrow(ValidationError);

    expect(await readConfigYaml(dir)).toBe(before);
    expect(await readConfigYaml(dir)).not.toContain(UNKNOWN_ID);
    // No `rules:` block was created either — rejection must not initialize one.
    expect(await readConfigYaml(dir)).not.toContain("rules:");
  });

  it("accepts a rule that exists on disk, and persists it", async () => {
    const dir = await makeWorkspace();
    const result = await disableRule(dir, REAL_RULE_ID);

    expect(result.disabled).toContain(REAL_RULE_ID);
    expect(await readConfigYaml(dir)).toContain(REAL_RULE_ID);
    expect((await readRulesSelectionConfig(dir)).disabled).toContain(REAL_RULE_ID);
  });

  // A user may decline a rule `init` is about to scaffold, or one they deleted by
  // hand. Neither appears in listRules, so validating against on-disk sources
  // alone would reject both as typos.
  it("accepts a scaffoldable rule id that is not on disk", async () => {
    const dir = await makeWorkspace();
    const result = await disableRule(dir, SCAFFOLDED_RULE_ID);
    expect(result.disabled).toContain(SCAFFOLDED_RULE_ID);
  });

  it("accepts a shipped rule id that init does not scaffold (mt#4974 SC5)", async () => {
    const dir = await makeWorkspace();
    const result = await enableRule(dir, SHIPPED_BUT_UNSCAFFOLDED_ID);
    expect(result.enabled).toContain(SHIPPED_BUT_UNSCAFFOLDED_ID);
  });

  // A workspace with no `.minsky/rules/` at all is the pre-init case, not a
  // failure: corpus ids still validate, unknown ids still reject.
  it("validates against corpus ids when no rules directory exists yet", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt4866-config-ops-bare-"));
    scratchDirs.push(dir);

    await expect(disableRule(dir, UNKNOWN_ID)).rejects.toThrow(ValidationError);
    const result = await disableRule(dir, SCAFFOLDED_RULE_ID);
    expect(result.disabled).toContain(SCAFFOLDED_RULE_ID);
  });
});

/** The second writer of `.minsky/config.yaml`, which may hold `mcp.auth.token` (mt#6055). */
describe("rules selection: what the writer does with the settings file", () => {
  const SECRET = "zz-secret-value-zz";

  it("prints no warning that quotes the file", async () => {
    const dir = await makeWorkspace();
    await writeFile(join(dir, ".minsky", "config.yaml"), `token: !${SECRET} value\n`, "utf8");
    const printed: string[] = [];
    const listen = (warning: Error) => printed.push(String(warning));
    process.on("warning", listen);
    try {
      await disableRule(dir, REAL_RULE_ID);
      // `emitWarning` delivers on a later tick.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("warning", listen);
    }
    expect(printed.join("\n")).not.toContain(SECRET);
  });

  it("refuses to overwrite a file it cannot parse, and quotes none of it", async () => {
    const dir = await makeWorkspace();
    const broken = `tasks:\n  backend: minsky\ntoken: ${SECRET}: oops\n`;
    await writeFile(join(dir, ".minsky", "config.yaml"), broken, "utf8");

    const refusal = await disableRule(dir, REAL_RULE_ID).then(
      () => "",
      (error: unknown) => String(error)
    );

    expect(refusal).toContain("was not changed");
    expect(refusal).not.toContain(SECRET);
    expect(await readConfigYaml(dir)).toBe(broken);
  });
});

describe("rules selection: a first read that fails (mt#6005)", () => {
  const STORED = "rules:\n  enabled:\n    - git-safety\n  disabled:\n    - key-workflows\n";

  /** Fails like a file that is briefly unreadable; the writer's own read then works. */
  const failingRead = {
    readFile: async (): Promise<string> => {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    },
  };

  for (const [name, change] of [
    ["enableRule", enableRule],
    ["disableRule", disableRule],
  ] as const) {
    it(`${name} overwrites nothing and says why`, async () => {
      const dir = await makeWorkspace();
      await writeFile(join(dir, ".minsky", "config.yaml"), STORED, "utf8");

      const refusal = await change(dir, REAL_RULE_ID, failingRead).then(
        () => "",
        (error: unknown) => String(error)
      );

      expect(await readConfigYaml(dir)).toBe(STORED);
      expect(refusal).toContain("was not changed");
      expect(refusal).toContain("EBUSY");
      expect(refusal).toContain("config.yaml");
    });
  }

  for (const root of ["- a\n", "just text\n", "false\n"]) {
    it(`refuses a config file whose root is ${JSON.stringify(root)}`, async () => {
      const dir = await makeWorkspace();
      await writeFile(join(dir, ".minsky", "config.yaml"), root, "utf8");

      const refusal = await disableRule(dir, REAL_RULE_ID).then(
        () => "",
        (error: unknown) => String(error)
      );

      expect(refusal).toContain("was not changed");
      expect(await readConfigYaml(dir)).toBe(root);
    });
  }

  for (const block of [
    "rules:\n  - git-safety\n",
    "rules: all\n",
    "rules: false\n",
    "rules:\n  disabled: key-workflows\n",
    "rules:\n  enabled:\n    name: git-safety\n",
    "rules:\n  presets:\n    - 7\n",
  ]) {
    it(`refuses the rules block ${JSON.stringify(block)}`, async () => {
      const dir = await makeWorkspace();
      await writeFile(join(dir, ".minsky", "config.yaml"), block, "utf8");

      const refusal = await disableRule(dir, REAL_RULE_ID).then(
        () => "",
        (error: unknown) => String(error)
      );

      expect(refusal).toContain("was not changed");
      expect(await readConfigYaml(dir)).toBe(block);
    });
  }

  it("fills a rules block whose lists are left empty", async () => {
    const dir = await makeWorkspace();
    await writeFile(join(dir, ".minsky", "config.yaml"), "rules:\n  disabled:\n", "utf8");

    await disableRule(dir, REAL_RULE_ID);

    expect((await readRulesSelectionConfig(dir)).disabled).toEqual([REAL_RULE_ID]);
  });

  it("refuses a config path that cannot be read, and names it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt6005-config-ops-"));
    scratchDirs.push(dir);
    const configPath = join(dir, ".minsky", "config.yaml");
    await mkdir(configPath, { recursive: true });

    const refusal = await writeRulesSelectionConfig(dir, {
      presets: [],
      enabled: [],
      disabled: [],
    }).then(
      () => "",
      (error: unknown) => String(error)
    );

    expect(refusal).toContain("was not changed");
    expect(refusal).toContain(configPath);
  });
});
