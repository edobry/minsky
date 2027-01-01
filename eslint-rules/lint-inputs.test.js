import { describe, expect, test } from "bun:test";
import { Linter } from "eslint";
import { loadLintConfig } from "./lint-cache";
import { directoryKey, sharedKey } from "./lint-inputs";

const ROOT = "/repo";
const ESLINT = "node_modules/eslint";
const TOOL = "node_modules/tool";
const REGISTRY = "packages/domain/src/configuration/sources/environment.ts";
const DIR = "src/nested";
const PRETTIER = ".prettierrc.json";

// Directory entries are derived from the fixture so newly added dependencies and
// config files appear and disappear exactly as their contents do.
function inputs() {
  const files = {
    "eslint.config.js": 'import "./eslint-rules/sample.js";',
    "eslint-rules/sample.js": 'export { rule } from "../helpers/rule.js";',
    "helpers/rule.js": 'import "plugin"; export const rule = 1;',
    "eslint-rules/cached-config.js": "load",
    "eslint-rules/lint-cache.js": "process",
    "eslint-rules/lint-inputs.js": "inputs",
    "bun.lock": "lock",
    "package.json": "{}",
    [PRETTIER]: "{}",
    ".prettierignore": "dist",
    [REGISTRY]: "MINSKY_LOG_LEVEL",
    [`${ESLINT}/package.json`]: "{}",
    [`${ESLINT}/bin/eslint.js`]: "lint",
    "node_modules/typescript/package.json": "{}",
    "node_modules/plugin/package.json": '{"dependencies":{"tool":"1"}}',
    "node_modules/plugin/index.js": "plugin",
    [`${TOOL}/package.json`]: "{}",
    [`${TOOL}/index.js`]: "tool",
    [`${DIR}/file.js`]: "source",
  };
  const runtime = { version: "v1", cli: `${ROOT}/${ESLINT}/bin/eslint.js` };
  const relative = (path) => path.slice(ROOT.length + 1);
  const children = (dir) => {
    const prefix = dir === ROOT ? "" : `${relative(dir)}/`;
    const names = Object.keys(files)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length).split("/")[0]);
    return [...new Set(names)];
  };
  const io = {
    readFileSync(path) {
      if (path.startsWith(ROOT) && Object.hasOwn(files, relative(path))) {
        return Buffer.from(files[relative(path)]);
      }
      throw Object.assign(new Error(path), { code: "ENOENT" });
    },
    statSync(path) {
      return path.startsWith(ROOT) && children(path).length ? {} : undefined;
    },
    realpathSync: (path) => path,
    readdirSync(dir, options) {
      const names = children(dir);
      if (!options?.withFileTypes) return names;
      return names.map((name) => ({
        name,
        isFile: () => Object.hasOwn(files, relative(`${dir}/${name}`)),
        isDirectory: () => children(`${dir}/${name}`).length > 0,
      }));
    },
  };
  return {
    files,
    runtime,
    key: () => sharedKey(ROOT, io, runtime),
    format: () => directoryKey(`${ROOT}/${DIR}`, io),
  };
}

describe("ESLint dependency fingerprints", () => {
  test.each([
    REGISTRY,
    "eslint.config.js",
    "eslint-rules/sample.js",
    "helpers/rule.js",
    "bun.lock",
    `${ESLINT}/bin/eslint.js`,
    "node_modules/plugin/index.js",
    `${TOOL}/index.js`,
    "eslint-rules/lint-cache.js",
  ])("invalidates all consumers on a content change to %s", (path) => {
    const { files, key } = inputs();
    const before = key();
    files[path] += "\n";
    expect(key()).not.toBe(before);
    files[path] = files[path].slice(0, -1);
    expect(key()).toBe(before);
  });

  test("runtime changes invalidate without invalidating for ordinary edits", () => {
    const { key, files, runtime } = inputs();
    const before = key();
    files[`${DIR}/file.js`] = "edited";
    expect(key()).toBe(before);
    runtime.version = "v2";
    expect(key()).not.toBe(before);
  });

  test.each(['import "node:fs";', 'import("./runtime.js");', "const rule = process.env.RULE;"])(
    "requires a fresh check for dynamic local inputs in %s",
    (source) => {
      const { files, key } = inputs();
      files["helpers/rule.js"] = source;
      expect(key).toThrow();
    }
  );

  test.each([
    "const { env } = process; export const rule = env.RULE;",
    "const p = process; export const rule = p.env.RULE;",
    'const p = globalThis["process"]; export const rule = p.env.RULE;',
  ])("a second run sees a newly enabled rule through %s", async (source) => {
    const { files, key } = inputs();
    files["helpers/rule.js"] = source;
    let snapshot = "";
    async function check(level) {
      let finish;
      const config = await loadLintConfig({
        root: ROOT,
        sharedKey: key,
        directoryKey: () => "formatter",
        loadConfig: async () => [{ rules: { "no-alert": level } }],
        readSnapshot: () => snapshot,
        writeSnapshot: (value) => {
          snapshot = value;
        },
        onExit: (callback) => {
          finish = callback;
        },
      });
      const findings = new Linter({ cwd: ROOT }).verify("alert(1);", config, {
        filename: `${ROOT}/source.js`,
      });
      finish?.(findings.length ? 1 : 0);
      return findings;
    }
    expect(await check("off")).toEqual([]);
    expect(await check("error")).toMatchObject([{ ruleId: "no-alert", severity: 2 }]);
  });

  test("the known working directory does not disable reuse", () => {
    const { files, key } = inputs();
    files["helpers/rule.js"] =
      'export const config = { process: "readonly", global: "readonly", root: process.cwd() };';
    expect(key()).toBeString();
  });

  test("an added nested package shadows the previous dependency", () => {
    const { files, key } = inputs();
    const before = key();
    files[`node_modules/plugin/${TOOL}/package.json`] = "{}";
    expect(key()).not.toBe(before);
  });

  test.each([".editorconfig", ".prettierignore", PRETTIER, "package.json"])(
    "detects creation and deletion of a nested %s",
    (name) => {
      const { files, format } = inputs();
      const before = format();
      files[`${DIR}/${name}`] = "{}";
      expect(format()).not.toBe(before);
      delete files[`${DIR}/${name}`];
      expect(format()).toBe(before);
    }
  );

  test.each([".PrettierIgnore", ".EditorConfig", "Package.json", ".PrettierRc.json"])(
    "tracks %s even where the filesystem resolves a differently cased name",
    (name) => {
      const { files, format } = inputs();
      const before = format();
      files[`${DIR}/${name}`] = "{}";
      expect(format()).not.toBe(before);
    }
  );

  test.each([".prettierrc.mjs", "prettier.config.js", ".Prettierrc.js", PRETTIER])(
    "refuses dynamic or plugin-based configuration in %s",
    (name) => {
      const { files, format } = inputs();
      files[`${DIR}/${name}`] = '{"plugins":["dynamic"]}';
      expect(format()).toBeUndefined();
    }
  );
});
