#!/usr/bin/env bun
/**
 * Exercise the real compiler, validation, proof files and commit runner in an isolated
 * temporary checkout and an independent temporary proof directory.
 */
import { strict as assert } from "node:assert";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { execAsync } from "@minsky/shared/exec";
import {
  liveValidateCommandDeps,
  registerValidateCommands,
} from "../src/adapters/shared/commands/validate";
import { sharedCommandRegistry } from "../src/adapters/shared/command-registry";
import { runTypecheckTargets } from "../src/hooks/pre-commit-typecheck";
import { machineTypecheckPlaces } from "../src/utils/machine-slots";
import { localTypecheckStore } from "../src/utils/typecheck-proof";
import { TSGO_BIN_RELATIVE } from "../src/utils/tsgo-binary";

const base = realpathSync(mkdtempSync(join(tmpdir(), "typecheck-proof-")));
const root = join(base, "checkout");
const checker = join(root, TSGO_BIN_RELATIVE);
const targets = [{ label: "root" }];
const compiler = "node_modules/@typescript/native-preview";
const consumer = "src/consumer.ts";
const source = [
  'import { value } from "local-dep";',
  'import { generated } from "./generated";',
  'import data from "./ignored.json";',
  "export const result: string[] = [ambient, value, generated, data.text];",
  "// @ts-expect-error the optional dependency is absent",
  'import { optional } from "optional-dep";',
  "export const read = optional;",
].join("\n");
const initial: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      module: "esnext",
      moduleResolution: "bundler",
      strict: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      types: [],
    },
    include: ["src"],
  }),
  ".gitignore": "node_modules/\nsrc/ignored.json\nsrc/generated.ts\n",
  [consumer]: source,
  "src/global.d.ts": "declare const ambient: string;",
  "src/ignored.json": '{"text":"ok"}',
  "src/generated.ts": 'export const generated = "ok";',
  "node_modules/local-dep/package.json": '{"types":"index.d.ts"}',
  "node_modules/local-dep/index.d.ts": "export const value: string;",
  "node_modules/local-dep/other.d.ts": "export const value: number;",
};

function put(path: string, content: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

async function smoke() {
  for (const [path, content] of Object.entries(initial)) put(path, content);
  for (const name of [compiler, `${compiler}-${process.platform}-${process.arch}`]) {
    cpSync(name, join(root, name), { recursive: true });
  }
  mkdirSync(dirname(checker), { recursive: true });
  symlinkSync(join(root, compiler, "bin/tsgo.js"), checker);
  const account = () => ({ homedir: join(base, "home"), uid: userInfo().uid });
  const store = localTypecheckStore(root, checker, process.env, account);
  assert(store, "Run this local smoke outside CI");
  let calls = 0;
  const exec: typeof execAsync = async (command, options) => {
    calls++;
    return execAsync(command, options);
  };
  const places = machineTypecheckPlaces();
  const check = (fresh = false) =>
    runTypecheckTargets(
      targets,
      checker,
      root,
      exec,
      places && { places },
      process.env,
      fresh ? { ...store, lock: async () => undefined } : store
    );
  registerValidateCommands(undefined, {
    ...liveValidateCommandDeps,
    cwd: () => root,
    typecheckStore: () => store,
  });
  const validate = sharedCommandRegistry.getCommand("validate.typecheck");
  assert(validate);
  const validation = await validate.execute({ workspace: root }, { interface: "cli" } as never);
  assert.equal((validation as { status: string }).status, "pass");
  assert.deepEqual(await check(), []);
  assert.equal(calls, 0, "validation was not reused by the commit check");
  console.log("PASS validation to commit, compiler calls at commit = 0");
  assert.equal(localTypecheckStore(root, checker, { CI: "true" }, account), undefined);

  const manifest = `${compiler}/package.json`;
  const pin = await Bun.file(join(root, manifest)).json();
  put(manifest, JSON.stringify({ ...pin, version: "0.0.1-test" }));
  assert.deepEqual(await check(), []);
  assert.equal(calls, 1, "an installed compiler change must recheck");
  console.log("PASS compiler package change and CI exclusion");

  const concurrent = localTypecheckStore(root, checker, process.env, () => ({
    ...account(),
    homedir: join(base, "independent"),
  }));
  assert(concurrent);
  const together = () =>
    runTypecheckTargets(
      targets,
      checker,
      root,
      exec,
      places && { places },
      process.env,
      concurrent
    );
  const first = calls;
  assert.deepEqual(await Promise.all([together(), together()]), [[], []]);
  assert.equal(calls, first + 1, "concurrent callers must re-read the first pass");
  console.log("PASS simultaneous checks share one real compiler process");

  for (const [path, replacement] of Object.entries({
    "src/global.d.ts": "declare const ambient: number;",
    "src/generated.ts": "export const generated = 12;",
    "src/ignored.json": '{"text":12}',
    "node_modules/local-dep/index.d.ts": "export const value: number;",
    "node_modules/local-dep/package.json": '{"types":"other.d.ts"}',
    "src/node_modules/optional-dep/index.d.ts": "export const optional: string;",
    "tsconfig.json":
      '{"compilerOptions":{"strict":true,"types":[],"resolveJsonModule":false},"include":["src"]}',
  })) {
    // The previous restoration may share a timestamp with the start of its check.
    // Establish an observable hit first, so the negative control cannot pass vacuously.
    assert.deepEqual(await check(), []);
    const ready = calls;
    assert.deepEqual(await check(), []);
    assert.equal(calls, ready, path);
    put(path, replacement);
    const failures = await check();
    assert.equal(failures.length, 1, path);
    assert.match(failures[0]?.output ?? "", /consumer\.ts.*error TS/);
    assert.deepEqual(failures, await check(true), path);
    const original = initial[path];
    if (original === undefined) rmSync(join(root, path));
    else put(path, original);
    assert.deepEqual(await check(), []);
    console.log(`PASS fresh diagnostics after ${path}`);
  }

  // A successful child that saw the file partway through an edit must not supply a proof.
  put(consumer, source);
  const restore: typeof execAsync = async (command, options) => {
    const result = await execAsync(command, options);
    put(consumer, "export const changed = 1;");
    put(consumer, source);
    return result;
  };
  assert.deepEqual(
    await runTypecheckTargets(
      targets,
      checker,
      root,
      restore,
      places && { places },
      process.env,
      store
    ),
    []
  );
  const before = calls;
  assert.deepEqual(await check(), []);
  assert.equal(calls, before + 1);
  console.log("PASS a change restored before publication still invalidates success");

  // The absent file does not appear in --listFiles. Its later creation changes an
  // unchanged consumer's diagnostics, despite leaving every checkout path alone.
  const elsewhere = "../../external/optional";
  mkdirSync(join(base, "external"));
  put(consumer, source.replace("optional-dep", elsewhere));
  assert.deepEqual(await check(), []);
  assert.deepEqual(await check(), []);
  writeFileSync(join(base, "external/optional.d.ts"), "export const optional: string;");
  const outside = await check();
  assert.equal(outside.length, 1);
  assert.match(outside[0]?.output ?? "", /error TS2578/);
  assert.deepEqual(outside, await check(true));
  console.log("PASS new external declaration doesn't reuse an unresolved import");
}

try {
  await smoke();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(base, { recursive: true, force: true });
}
