import { describe, expect, test } from "bun:test";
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
