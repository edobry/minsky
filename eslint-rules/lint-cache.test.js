import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Linter } from "eslint";
import { freshImportChecks, loadLintConfig, workspaceSnapshot } from "./lint-cache";

const ROOT = "/repo";
const FILE = "src/example.js";
const GOOD = "const x = 1;";
const BAD = "alert(1);";
const UNRESOLVED = "import/no-unresolved";

function fixture() {
  const state = {
    config: [{ rules: { "no-alert": "warn" } }],
    shared: "registration",
    nested: "format",
    snapshot: "",
  };
  const deps = {
    root: ROOT,
    loadConfig: async () => state.config,
    sharedKey: () => state.shared,
    directoryKey: () => state.nested,
    readSnapshot: () => state.snapshot,
    writeSnapshot: (snapshot) => {
      state.snapshot = snapshot;
    },
    onExit: (callback) => {
      state.finish = callback;
    },
  };
  async function start() {
    const config = await loadLintConfig(deps);
    const linter = new Linter({ cwd: ROOT });
    return {
      verify(text, filename = FILE) {
        const messages = linter.verify(text, config, { filename: `${ROOT}/${filename}` });
        return { messages, suppressed: linter.getSuppressedMessages() };
      },
      processor: config.find((block) => block.processor)?.processor,
      finish: state.finish,
    };
  }
  async function seed(text = GOOD) {
    const run = await start();
    const findings = run.verify(text);
    run.finish(0);
    return findings;
  }
  return { state, deps, start, seed };
}

const FORMAT = "prettier/prettier";
const INLINE = "/* eslint-disable no-alert */ alert(1);";

function formatting({ imports = true, level = "warn" } = {}) {
  const run = fixture();
  const { state } = run;
  const formatted = [];
  const prettier = {
    meta: { fixable: "code", schema: [{ type: "object" }] },
    create(context) {
      return {
        Program(node) {
          formatted.push(context.filename);
          const end = context.sourceCode.text.length;
          if (context.sourceCode.text.endsWith(" ")) {
            context.report({
              node,
              message: "Trailing space",
              fix: (fixer) => fixer.removeRange([end - 1, end]),
            });
          }
        },
      };
    },
  };
  const resolve = {
    create: (context) => ({
      Program(node) {
        if (state.missing) context.report({ node, message: "Missing target" });
      },
    }),
  };
  const plugins = {
    prettier: { rules: { prettier } },
    import: { rules: { "no-unresolved": resolve } },
  };
  state.config.push({ plugins, rules: { [FORMAT]: level } });
  if (imports) state.config.push({ rules: { [UNRESOLVED]: "error" } });
  return { ...run, formatted };
}

const LOCAL = "local/rename";
const OLD = "oldName";
const REASON = "published name";
const SUPPRESSED = `/* eslint-disable ${LOCAL} -- ${REASON} */
const ${OLD} = 1;
/* eslint-enable ${LOCAL} */`;

function localChecks(options = { imports: false }) {
  const run = formatting(options);
  const visits = [];
  const rename = {
    meta: { fixable: "code", hasSuggestions: true },
    create(context) {
      return {
        Program: () => visits.push(context.filename),
        Identifier(node) {
          if (node.name !== OLD) return;
          context.report({
            node,
            message: "Use a new name",
            fix: (fixer) => fixer.replaceText(node, "newName"),
            suggest: [{ desc: "Alternative", fix: (fixer) => fixer.replaceText(node, "alias") }],
          });
        },
      };
    },
  };
  run.state.config.push({
    plugins: { local: { rules: { rename } } },
    rules: { [LOCAL]: "error" },
  });
  return { ...run, visits };
}

describe("verified local results", () => {
  test("replays suppression reasons, locations, fixes and suggestions on consecutive hits", async () => {
    const { seed, visits } = localChecks();
    const first = await seed(SUPPRESSED);
    expect(first.messages).toEqual([]);
    expect(first.suppressed).toMatchObject([
      {
        ruleId: LOCAL,
        line: 2,
        column: 7,
        fix: { text: "newName" },
        suggestions: [{ fix: { text: "alias" } }],
        suppressions: [{ kind: "directive", justification: REASON }],
      },
    ]);
    expect(await seed(SUPPRESSED)).toEqual(first);
    expect(await seed(SUPPRESSED)).toEqual(first);
    expect(visits).toHaveLength(1);
  });

  test("reuses empty reports when ESLint appears only in ordinary text", async () => {
    const { seed, visits } = localChecks();
    const source = 'const tool = "ESLint";';
    expect(await seed(source)).toEqual({ messages: [], suppressed: [] });
    expect(await seed(source)).toEqual({ messages: [], suppressed: [] });
    expect(visits).toHaveLength(1);
  });

  test("a consumer editing a replay cannot change the next report", async () => {
    const { seed, start } = localChecks();
    const expected = await seed(SUPPRESSED);
    const run = await start();
    const first = run.verify(SUPPRESSED);
    first.suppressed[0].suppressions[0].justification = "edited";
    expect(run.verify(SUPPRESSED)).toEqual(expected);
  });

  test("preserves order, severity and multiple reasons for line suppressions", async () => {
    const { seed, visits } = localChecks();
    const source = `// eslint-disable-next-line ${LOCAL} -- one
const ${OLD} = 1;
alert(${OLD}); // eslint-disable-line no-alert, ${LOCAL} -- two`;
    const expected = await seed(source);
    expect(expected.messages).toEqual([]);
    expect(expected.suppressed).toMatchObject([
      { ruleId: LOCAL, severity: 2, suppressions: [{ justification: "one" }] },
      { ruleId: "no-alert", severity: 1, suppressions: [{ justification: "two" }] },
      { ruleId: LOCAL, severity: 2, suppressions: [{ justification: "two" }] },
    ]);
    expect(await seed(source)).toEqual(expected);
    expect(visits).toHaveLength(1);
  });

  test("rechecks settings outside the supported directives", async () => {
    const { seed, visits } = localChecks();
    const source = `/* global something */\n${SUPPRESSED}`;
    const first = await seed(source);
    expect(first.suppressed).toHaveLength(1);
    expect(await seed(source)).toEqual(first);
    expect(visits).toHaveLength(2);
  });

  test("keeps a suppressed formatter fix live even with no import checks", async () => {
    const { seed, formatted } = localChecks();
    const source = `/* eslint-disable ${FORMAT} */\n${SUPPRESSED} `;
    const first = await seed(source);
    expect(first.suppressed).toContainEqual(
      expect.objectContaining({ ruleId: FORMAT, fix: expect.objectContaining({ text: "" }) })
    );
    expect(await seed(source)).toEqual(first);
    expect(formatted).toHaveLength(2);
  });

  test("keeps inline rule settings live when an unchanged file loses its import", async () => {
    const { seed, state, visits } = localChecks();
    const input = `/* eslint ${UNRESOLVED}: "error" */\n${SUPPRESSED}`;
    const original = await seed(input);
    expect(original.messages).toEqual([]);
    expect(original.suppressed).toHaveLength(1);
    state.missing = true;
    const changed = await seed(input);
    expect(changed.messages).toMatchObject([{ ruleId: UNRESOLVED, severity: 2 }]);
    expect(changed.suppressed).toEqual(original.suppressed);
    expect(visits).toHaveLength(2);
  });

  test("rechecks configured imports even with only directive-suppressed findings", async () => {
    const { seed, state } = localChecks({ imports: true });
    const first = await seed(SUPPRESSED);
    expect(first.messages).toEqual([]);
    state.missing = true;
    const second = await seed(SUPPRESSED);
    expect(second.messages).toMatchObject([{ ruleId: UNRESOLVED }]);
    expect(second.suppressed).toEqual(first.suppressed);
  });

  test("cannot hide a visible warning, a new error or an unused disable", async () => {
    const { seed, visits } = localChecks();
    await seed(SUPPRESSED);
    const warning = `${SUPPRESSED}\n${BAD}`;
    for (const result of [await seed(warning), await seed(warning)]) {
      expect(result.messages).toMatchObject([{ ruleId: "no-alert", severity: 1 }]);
      expect(result.suppressed).toHaveLength(1);
    }
    expect((await seed(`${SUPPRESSED}\n${OLD};`)).messages).toMatchObject([
      { ruleId: LOCAL, severity: 2 },
    ]);
    expect((await seed(SUPPRESSED.replace(OLD, "other"))).messages).toMatchObject([
      { ruleId: null },
    ]);
    expect(visits).toHaveLength(5);
  });

  test("requires identical bytes, path, directory settings and shared inputs", async () => {
    const { seed, start, state, visits } = localChecks();
    const original = await seed(SUPPRESSED);
    expect(await seed(SUPPRESSED)).toEqual(original);
    const check = await start();
    check.verify(SUPPRESSED, "src/renamed.js");
    check.verify(`\uFEFF${SUPPRESSED}`);
    check.verify(SUPPRESSED.replace(REASON, "another reason"));
    expect(visits).toHaveLength(4);
    state.nested = "changed";
    expect(await seed(SUPPRESSED)).toEqual(original);
    state.shared = "upgraded";
    expect(await seed(SUPPRESSED)).toEqual(original);
    expect(visits).toHaveLength(6);
  });

  const edit = { text: "newName", range: [0, 1] };
  test.each([
    ["fix text", { fix: { ...edit, text: 42 } }],
    ["short fix range", { fix: { ...edit, range: [10] } }],
    ["reversed fix range", { fix: { ...edit, range: [1, 0] } }],
    ["fractional offset", { fix: { ...edit, range: [0, 0.5] } }],
    ["out-of-bounds fix", { fix: { ...edit, range: [0, SUPPRESSED.length + 1] } }],
    ["suggestions list", { suggestions: "invalid" }],
    ["missing suggestion fix", { suggestions: [{ desc: "rename" }] }],
    ["suggestion description", { suggestions: [{ desc: null, fix: edit }] }],
    ["suggestion offset", { suggestions: [{ desc: "rename", fix: { ...edit, range: [-2, 1] } }] }],
    ["suggestion ID", { suggestions: [{ messageId: 1, desc: "rename", fix: edit }] }],
    ["message ID", { messageId: 12 }],
    ["node type", { nodeType: [] }],
    ["location", { line: 0 }],
    ["end location", { endColumn: "invalid" }],
  ])("rechecks a checksum-valid report with malformed %s", async (_label, invalid) => {
    const { seed, visits, state } = localChecks();
    const expected = await seed(SUPPRESSED);
    const [, entry] = state.snapshot.split("\n");
    const [key, json] = entry.split("\t");
    const report = JSON.parse(json);
    Object.assign(report[0], invalid);
    const body = `${key}\t${JSON.stringify(report)}`;
    const checksum = createHash("sha256").update(body).digest("hex");
    state.snapshot = `${checksum}\n${body}`;

    expect(await seed(SUPPRESSED)).toEqual(expected);
    expect(await seed(SUPPRESSED)).toEqual(expected);
    expect(visits).toHaveLength(2);
  });

  test("rechecks a damaged snapshot and preserves the last good result after failures", async () => {
    const { seed, state, visits, start } = localChecks();
    const original = await seed(SUPPRESSED);
    state.snapshot += "damaged";
    expect(await seed(SUPPRESSED)).toEqual(original);
    const failed = await start();
    failed.verify(BAD);
    failed.finish(1);
    const racing = await start();
    racing.verify(GOOD);
    state.nested = "changed";
    racing.finish(0);
    state.nested = "format";
    expect(await seed(SUPPRESSED)).toEqual(original);
    expect(visits).toHaveLength(4);
  });

  test("an overlapping publisher cannot attach an earlier suppression to edited source", async () => {
    const { start, seed } = localChecks();
    const original = await start();
    const edited = await start();
    const next = SUPPRESSED.replace(REASON, "edited");
    const first = original.verify(SUPPRESSED);
    const second = edited.verify(next);
    expect(second.suppressed).not.toEqual(first.suppressed);
    edited.finish(0);
    original.finish(0);
    expect(await seed(next)).toEqual(second);
  });
});

describe("independent Prettier results", () => {
  test("reuses clean formatting through repeated import checks that can start failing", async () => {
    const { seed, start, state, formatted } = formatting();
    await seed();
    await seed();
    state.missing = true;
    const { verify } = await start();
    expect(verify(GOOD).messages).toMatchObject([{ ruleId: UNRESOLVED, severity: 2 }]);
    expect(formatted).toEqual([`${ROOT}/${FILE}`]);
  });

  test("still reports suppressed findings when only formatting is reusable", async () => {
    const { seed, formatted } = formatting({ imports: false });
    const first = await seed(INLINE);
    expect(first.suppressed).toMatchObject([{ ruleId: "no-alert" }]);
    expect(await seed(INLINE)).toEqual(first);
    expect(formatted).toHaveLength(1);
  });

  test.each([GOOD, "/* eslint-disable prettier/prettier */ const x = 1;"])(
    "recomputes the formatter warning and fix, even when suppressed in %s",
    async (source) => {
      const { seed, formatted } = formatting();
      const input = `${source} `;
      const first = await seed(input);
      expect([...first.messages, ...first.suppressed]).toMatchObject([
        { ruleId: FORMAT, severity: 1, fix: { text: "" } },
      ]);
      expect(await seed(input)).toEqual(first);
      expect(formatted).toHaveLength(2);
    }
  );

  test("requires the same filename, bytes including BOM, and formatting inputs", async () => {
    const { seed, start, state, formatted } = formatting();
    await seed();
    const { verify } = await start();
    verify(GOOD);
    verify(GOOD, "src/moved.js");
    verify(`\uFEFF${GOOD}`);
    expect(verify(`${GOOD} `).messages).toMatchObject([{ ruleId: FORMAT }]);
    expect(formatted).toHaveLength(4);
    state.nested = "changed";
    await seed();
    state.shared = "replacement";
    await seed();
    state.snapshot += "damaged";
    await seed();
    expect(formatted).toHaveLength(7);
  });

  test("a failed run or mid-run change cannot publish clean formatting", async () => {
    const { seed, start, state, formatted } = formatting();
    const failed = await start();
    failed.verify(GOOD);
    failed.finish(1);
    const pending = await start();
    pending.verify(GOOD);
    state.nested = "different";
    pending.finish(0);
    state.nested = "format";
    await seed();
    expect(formatted).toHaveLength(3);
  });

  test("leaves executable config and inline or configured rule options to Prettier", async () => {
    const { seed, state, formatted } = formatting({ imports: false });
    const options = '/* eslint prettier/prettier: ["warn", {"semi": false}] */ const x = 1;';
    await seed(options);
    await seed(options);
    state.nested = undefined;
    await seed(INLINE);
    await seed(INLINE);
    expect(formatted).toHaveLength(4);
    const configured = formatting({ imports: false, level: ["warn", { plugins: ["external"] }] });
    await configured.seed();
    await configured.seed();
    expect(configured.formatted).toHaveLength(2);
  });
});

describe("workspace lint cache", () => {
  test("each native cache run invalidates only blocks with active import rules", () => {
    const ordinary = { rules: { [UNRESOLVED]: ["off"], "no-alert": 2 } };
    const settings = { "import/resolver": { typescript: true } };
    const imports = {
      files: ["**/*.ts"],
      ignores: ["**/*.test.ts"],
      rules: { [UNRESOLVED]: ["error", { commonjs: true }] },
      settings,
    };
    const config = [ordinary, imports];
    const first = freshImportChecks(config, "first");
    const second = freshImportChecks(config, "second");
    expect(first[0]).toEqual(ordinary);
    expect(first[0]).toEqual(second[0]);
    expect(first[1]).toMatchObject(imports);
    expect(first[1].settings).not.toEqual(second[1].settings);
    expect(imports.settings).toEqual({ "import/resolver": { typescript: true } });
  });

  test("reuses a clean file that the import check excludes, even inside its package", async () => {
    const { state, start } = fixture();
    let calls = 0;
    const visit = {
      create() {
        return { Program: () => calls++ };
      },
    };
    state.config = [
      {
        plugins: { local: { rules: { visit } }, import: { rules: { visit } } },
        rules: { "local/visit": "error" },
      },
      { files: ["src/**/*.js"], ignores: ["**/*.test.js"], rules: { "import/visit": 2 } },
    ];
    for (const expected of [3, 5]) {
      const run = await start();
      expect(run.verify(GOOD).messages).toEqual([]);
      expect(run.verify(GOOD, "src/example.test.js").messages).toEqual([]);
      run.finish(0);
      expect(calls).toBe(expected);
    }
  });

  test.each([".cache", ".cache/minsky-eslint", ".cache/minsky-eslint/clean"])(
    "refuses to follow a symlink at %s",
    (link) => {
      const touched = [];
      const io = {
        lstatSync: (path) => ({
          isSymbolicLink: () => path === `${ROOT}/${link}`,
        }),
        readFileSync: (path) => touched.push(path),
        writeFileSync: (path) => touched.push(path),
        mkdirSync: (path) => touched.push(path),
      };
      const store = workspaceSnapshot(ROOT, io, () => "temp");
      expect(store.readSnapshot()).toBeUndefined();
      store.writeSnapshot("data");
      expect(touched).toEqual([]);
    }
  );

  test("a failed rename discards the partial file and leaves the last complete set intact", () => {
    const clean = `${ROOT}/.cache/minsky-eslint/clean`;
    const files = new Map([[clean, "complete"]]);
    const io = {
      lstatSync: () => undefined,
      mkdirSync() {},
      writeFileSync: (path, data) => files.set(path, data),
      renameSync() {
        throw new Error("read only");
      },
      rmSync: (path) => files.delete(path),
    };
    const store = workspaceSnapshot(ROOT, io, () => "temp");
    expect(() => store.writeSnapshot("new")).toThrow("read only");
    expect([...files]).toEqual([[clean, "complete"]]);
  });

  test("only the identical path and contents can hit, without consulting timestamps", async () => {
    const { seed, start } = fixture();
    await seed();
    const { processor, verify } = await start();
    const path = `${ROOT}/${FILE}`;
    expect(processor.preprocess(GOOD, path)).toEqual([]);
    expect(processor.preprocess(GOOD, `${ROOT}/renamed.js`)).toEqual([GOOD]);
    expect(processor.preprocess("const x = 2;", path)).toEqual(["const x = 2;"]);
    expect(verify(BAD).messages).toMatchObject([{ ruleId: "no-alert", severity: 1, column: 1 }]);
  });

  test.each(["shared", "nested"])("invalidates when the %s dependency changes", async (key) => {
    const { seed, start, state } = fixture();
    await seed();
    state[key] = "changed";
    const { processor } = await start();
    expect(processor.preprocess(GOOD, `${ROOT}/${FILE}`)).toEqual([GOOD]);
  });

  test.each(["shared", "nested"])(
    "rejects publication after a concurrent %s change",
    async (key) => {
      const { start, state } = fixture();
      const run = await start();
      run.verify(GOOD);
      state[key] = "changed";
      run.finish(0);
      expect(state.snapshot).toBe("");
    }
  );

  test("does not publish from a failed process", async () => {
    const { start, state } = fixture();
    const run = await start();
    run.verify(GOOD);
    run.finish(2);
    expect(state.snapshot).toBe("");
  });

  test("competing publishers cannot attach a clean result to another process's input", async () => {
    const { start } = fixture();
    const first = await start();
    const second = await start();
    first.verify(GOOD);
    second.verify(BAD);
    second.finish(0);
    first.finish(0);
    const { verify } = await start();
    expect(verify(BAD).messages).toHaveLength(1);
  });

  test("ignores a corrupted snapshot even when it still contains a valid entry", async () => {
    const { seed, start, state } = fixture();
    await seed();
    state.snapshot += "invalid";
    const { processor } = await start();
    expect(processor.preprocess(GOOD, `${ROOT}/${FILE}`)).toEqual([GOOD]);
  });

  test("unavailable storage and unsupported inputs never prevent linting", async () => {
    const { deps, seed } = fixture();
    const unavailable = () => {
      throw new Error("permission denied");
    };
    deps.readSnapshot = deps.writeSnapshot = unavailable;
    expect((await seed(BAD)).messages).toHaveLength(1);
    deps.sharedKey = unavailable;
    expect(await loadLintConfig(deps)).toBe(await deps.loadConfig());
  });

  test("propagates a broken config instead of falling back to a clean result", async () => {
    const { deps } = fixture();
    deps.loadConfig = async () => {
      throw new Error("missing plugin");
    };
    await expect(loadLintConfig(deps)).rejects.toThrow("missing plugin");
  });

  test.each([
    BAD,
    "const = ;",
    "/* eslint-disable no-alert */ alert(1);",
    "/* eslint no-alert: 'error' */ alert(1);",
    "/* eslint-disable no-alert */ const x = 1;",
    "\uFEFFalert(1);",
  ])("retains warnings, errors, suppressions, and locations for %s", async (source) => {
    const { state, seed, start } = fixture();
    const native = new Linter({ cwd: ROOT });
    const messages = native.verify(source, state.config, { filename: FILE });
    const expected = { messages, suppressed: native.getSuppressedMessages() };
    expect(await seed(source)).toEqual(expected);
    const { processor, verify } = await start();
    expect(processor.preprocess(source, `${ROOT}/${FILE}`)).toEqual([source]);
    expect(verify(source)).toEqual(expected);
  });

  test.each(["domain", "shared"])(
    "checks %s import targets and declarations independently on every run",
    async (pkg) => {
      const { start, state } = fixture();
      const filename = `packages/${pkg}/src/module.js`;
      const source = 'import "target";';
      const targets = new Set(["target"]);
      const declared = new Set(["target"]);
      const requireEntry = (entries) => ({
        create: (context) => ({
          ImportDeclaration(node) {
            if (!entries.has(node.source.value)) {
              context.report({ node, message: context.filename });
            }
          },
        }),
      });
      state.config = [
        {
          files: [`packages/${pkg}/src/**/*.js`],
          plugins: {
            import: {
              rules: {
                "no-unresolved": requireEntry(targets),
                "no-extraneous-dependencies": requireEntry(declared),
              },
            },
          },
          rules: { [UNRESOLVED]: "error", "import/no-extraneous-dependencies": 2 },
        },
      ];
      const check = async () => {
        const run = await start();
        const { messages } = run.verify(source, filename);
        run.finish(messages.length ? 1 : 0);
        return messages;
      };
      expect(await check()).toEqual([]);
      targets.clear();
      expect(await check()).toMatchObject([{ ruleId: UNRESOLVED, message: `${ROOT}/${filename}` }]);
      targets.add("target");
      declared.clear();
      expect(await check()).toMatchObject([{ ruleId: "import/no-extraneous-dependencies" }]);
      declared.add("target");
      expect(await check()).toEqual([]);
    }
  );
});
