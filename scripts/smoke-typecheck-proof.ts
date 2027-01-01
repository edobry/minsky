#!/usr/bin/env bun
/**
 * Exercise the real compiler, validation, proof files and commit runner in an isolated
 * temporary checkout and an independent temporary proof directory.
 */
import { strict as assert } from "node:assert";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execAsync } from "@minsky/shared/exec";
import {
  liveValidateCommandDeps,
  registerValidateCommands,
  runChecksInPlaces,
} from "../src/adapters/shared/commands/validate";
import { sharedCommandRegistry } from "../src/adapters/shared/command-registry";
import { runTypecheckTargets } from "../src/hooks/pre-commit-typecheck";
import {
  machineTypecheckPlaces,
  takeMachineSlot,
  takeMachineSlotSync,
} from "../src/utils/machine-slots";
import {
  checkEditedRoot,
  recordTypecheckRun,
  typecheckRunLogPath,
} from "../.minsky/hooks/typecheck-proof";
import { execSync } from "../.minsky/hooks/types";
import { createInputReader } from "../src/utils/typecheck-inputs";
import { localTypecheckStore, type ProofStore } from "../src/utils/typecheck-proof";
import {
  TSGO_BIN_RELATIVE,
  TSGO_COMPILER as compiler,
  TSGO_EXECUTABLE as nativePath,
  TSGO_PLATFORM as platformPackage,
} from "../src/utils/tsgo-binary";

const base = realpathSync(mkdtempSync(join(tmpdir(), "typecheck-proof-")));
const root = join(base, "checkout with spaces");
const checker = join(root, TSGO_BIN_RELATIVE);
const targets = [{ label: "root" }];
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

/** Hold the only place until validation is queued, then revoke the wrapper's execute bit. */
async function revokeDuringAdmission(store: ProofStore, wrapper: string, mode: number) {
  const places = { dir: join(base, "admission"), defaultLimit: 1 };
  const other = await takeMachineSlot({ ...places, waitUntil: 0 });
  assert(other.held);
  let elapsed = 0;
  const clock = {
    now: () => elapsed,
    sleep: async (ms: number) => {
      elapsed += ms;
      chmodSync(wrapper, 0o644);
      other.release();
    },
  };
  const label = "root";
  const proof = { root, checker, env: process.env, store: { ...store, read: () => "" } };
  const { runTypecheckTarget } = liveValidateCommandDeps;
  try {
    const pending = runChecksInPlaces(
      [
        {
          label,
          check: (record) => runTypecheckTarget(root, label, checker, undefined, undefined, record),
        },
      ],
      { places, clock, proof }
    );
    await assert.rejects(pending, { code: "EACCES" });
    assert(elapsed > 0);
    await assert.rejects(runTypecheckTarget(root, label, checker), { code: "EACCES" });
  } finally {
    if (!elapsed) other.release();
    chmodSync(wrapper, mode);
  }
}

/** Exercise both edit arrival orders without taking the operator's machine places. */
async function smokeEditAdmission() {
  const places = { dir: join(base, "edit-places"), defaultLimit: 2 };
  const request = { ...places, waitUntil: 0 };
  const file = "src/edited.ts";
  const freePlaces = () => {
    const probes = Array.from({ length: places.defaultLimit }, () => takeMachineSlotSync(request));
    try {
      for (const probe of probes) {
        if (!probe.held) assert.equal(probe.without, "wait-limit");
      }
      return probes.filter((probe) => probe.held).length;
    } finally {
      for (const probe of probes) probe.release();
    }
  };

  function edit(content: string, free: 0 | 1) {
    const env = { ...process.env, MINSKY_STATE_DIR: join(base, `edit-state-${free}`) };
    put(file, content);
    const direct = execSync([join(root, nativePath), "--noEmit", "--checkers", "2"], {
      cwd: root,
      timeout: 30_000,
    });
    assert.equal(direct.exitCode, 2);
    assert.match(direct.stdout, /edited\.ts\(\d+,\d+\): error TS2322/);

    assert.equal(freePlaces(), free);
    let launches = 0;
    const start = performance.now();
    const nativeChecker = join(root, nativePath);
    const result = checkEditedRoot(root, nativeChecker, {
      places,
      env,
      sleep: () => assert.fail("Edit must not queue behind a busy pool"),
      exec(cmd, options) {
        if (cmd[0] === nativeChecker) {
          launches++;
          assert.equal(freePlaces(), 0, "any available place must be held at compiler launch");
        }
        return execSync(cmd, options);
      },
    });
    assert.equal(launches, 1);
    assert.equal(freePlaces(), free, "edit must release only the place it acquired");
    assert.equal(result.kind, "fail");
    assert.equal(result.output, direct.stdout);
    const durationMs = Math.round(performance.now() - start);
    recordTypecheckRun({ hook: "typecheck-on-edit", root, result, durationMs }, env);
    const line = String(readFileSync(typecheckRunLogPath(env), "utf8"));
    const entry = JSON.parse(line) as Record<string, unknown>;
    assert.equal(entry.outcome, "checked-fail");
    assert.equal(entry.waitedMs, 0);
    assert.equal(typeof entry.waitedForPlaceMs, "number");
    assert.equal(entry.ranWithoutPlace, free === 0 ? "wait-limit" : undefined);
    console.log("PASS edit admission", { free, diagnostic: direct.stdout, entry });
  }

  const first = await takeMachineSlot(request);
  const second = await takeMachineSlot(request);
  try {
    assert(first.held && second.held);
    edit('export const value: number = "wrong";', 0);
    first.release();
    edit("export const value: string = false;", 1);
  } finally {
    first.release();
    second.release();
    rmSync(join(root, file), { force: true });
  }
  assert.equal(freePlaces(), places.defaultLimit);
}

async function smokeScriptInputs(openStore: () => ProofStore | undefined) {
  const tsconfig = "tsconfig.scripts.json";
  const script = "scripts/consumer.ts";
  const dependency = "scripts/data/index.ts";
  const shadow = "scripts/data.ts";
  const config = JSON.stringify({ extends: "./tsconfig.json", include: ["scripts"] });
  const body = [
    'import { units } from "./data";',
    'import { value } from "local-dep";',
    "const unused = units;",
    "export const count: number = units;",
    "export const name: string = value;",
  ].join("\n");
  const good = "export const units = 1;";
  const bad = 'export const units = "one";';
  const manifest = "node_modules/local-dep/package.json";
  const places = machineTypecheckPlaces();
  // This fixture has no Git index. Ask validation to collect the scripts result and
  // exercise the real compiler, filesystem checks and read-only commit path.
  const storeForCall = () => {
    const store = openStore();
    assert(store);
    return { ...store, collectFor: (project: string) => project === tsconfig };
  };
  let launches = 0;
  const validate = async () => {
    const result = await runChecksInPlaces(
      [
        {
          label: tsconfig,
          tsconfig,
          check: (record) =>
            liveValidateCommandDeps.runTypecheckTarget(
              root,
              tsconfig,
              checker,
              tsconfig,
              undefined,
              record
            ),
        },
      ],
      { places, proof: { root, checker, env: process.env, store: storeForCall() } }
    );
    return result.errors.map((error) => error.code);
  };
  const commit = (fresh = false) =>
    runTypecheckTargets(
      [{ label: tsconfig, tsconfig }],
      checker,
      root,
      async (command, options) => {
        launches++;
        return execAsync(command, options);
      },
      places && { places },
      process.env,
      fresh ? { ...storeForCall(), lock: async () => undefined } : storeForCall()
    );
  put(tsconfig, config);
  put(script, body);
  put(dependency, good);
  for (const [path, edit, repair, code] of [
    [script, body.replace("number = units", "number = value"), body, "TS2322"],
    [dependency, bad, good, "TS2322"],
    [shadow, bad, null, "TS2322"],
    [
      tsconfig,
      JSON.stringify({
        extends: "./tsconfig.json",
        include: ["scripts"],
        compilerOptions: { noUnusedLocals: true },
      }),
      config,
      "TS6133",
    ],
    [manifest, '{"types":"other.d.ts"}', initial[manifest] ?? "", "TS2322"],
  ] as const) {
    assert.deepEqual(await validate(), []);
    const before = launches;
    assert.deepEqual(await commit(), []);
    assert.equal(launches, before, "identical scripts should reuse a full validation");
    put(path, edit);
    const changed = await commit();
    assert.equal(launches, before + 1);
    assert.equal(changed.length, 1);
    assert(changed[0]?.output.includes(code));
    assert.deepEqual(changed, await commit(true));
    assert.deepEqual(await validate(), [code]);
    assert.deepEqual(await commit(), changed);
    if (repair === null) rmSync(join(root, path));
    else put(path, repair);
    assert.deepEqual(await commit(), []);
    assert.equal(launches, before + 4);
  }
  rmSync(join(root, tsconfig));
  rmSync(join(root, "scripts"), { recursive: true });
  console.log("PASS conditional scripts, dependency, shadowing, config, manifest and repairs");
}

async function smoke() {
  for (const [path, content] of Object.entries(initial)) put(path, content);
  for (const name of [compiler, platformPackage]) {
    cpSync(name, join(root, name), { recursive: true });
  }
  assert.equal(realpathSync(checker), join(root, compiler, "bin/tsc"));
  const account = () => ({ homedir: join(base, "home"), uid: userInfo().uid });
  const openStore = () => localTypecheckStore(root, checker, process.env, account);
  const store = openStore();
  assert(store, "Run this smoke outside CI with the pinned wrapper and a supported native runtime");
  await smokeEditAdmission();
  await smokeScriptInputs(openStore);
  let calls = 0;
  const exec: typeof execAsync = async (command, options) => {
    calls++;
    return execAsync(command, options);
  };
  const places = machineTypecheckPlaces();
  const native = () =>
    runTypecheckTargets(targets, join(root, nativePath), root, execAsync, places && { places });
  const check = (fresh = false, proof = openStore()) =>
    runTypecheckTargets(
      targets,
      checker,
      root,
      exec,
      places && { places },
      process.env,
      fresh ? { ...store, lock: async () => undefined } : proof
    );
  let validationRuns = 0;
  let onStart: (() => void) | undefined;
  let onEnd: (() => void) | undefined;
  registerValidateCommands(undefined, {
    ...liveValidateCommandDeps,
    typecheckStore: openStore,
    runTypecheckTarget: async (...args) => {
      validationRuns++;
      // Simulate PATH shadowing after the final choice of executable.
      if (onStart) {
        args[4] = {
          env: process.env,
          spawn: (argv, options) => {
            onStart?.();
            return Bun.spawn(argv, options);
          },
        };
      }
      const result = await liveValidateCommandDeps.runTypecheckTarget(...args);
      onEnd?.();
      return result;
    },
  });
  const validate = sharedCommandRegistry.getCommand("validate.typecheck");
  assert(validate);
  const validatePass = async () => {
    const validation = await validate.execute({ workspace: root }, { interface: "cli" } as never);
    assert.equal((validation as { status: string }).status, "pass");
  };
  await validatePass();
  assert.deepEqual(await check(), []);
  assert.equal(calls, 0, "validation was not reused by the commit check");
  console.log("PASS validation to commit, compiler calls at commit = 0");
  assert.equal(localTypecheckStore(root, checker, { CI: "true" }, account), undefined);

  assert.deepEqual(await check(true), [], "the ordinary shell must launch the same checker");
  assert.equal(calls, 1);
  assert.deepEqual(await native(), []);
  console.log("PASS direct and shell invocations agree with spaces in the checkout path");

  // An unchanged wrapper and unchanged package versions do not prove the executable is intact.
  const binary = join(root, nativePath);
  const saved = `${binary}.saved`;
  renameSync(binary, saved);
  try {
    assert.equal(openStore(), undefined);
    assert.equal((await check()).length, 1, "a missing binary must fail despite a saved pass");
    writeFileSync(binary, "#!/bin/sh\nexit 49\n", { mode: 0o755 });
    assert.equal((await check()).length, 1, "a changed binary must not reuse a pass");
  } finally {
    renameSync(saved, binary);
  }
  assert.equal(calls, 3);
  const shadowPackage = join(compiler, platformPackage);
  put(join(shadowPackage, "package.json"), "{}");
  assert.equal(openStore(), undefined, "the resolver would select a nearer platform package");
  rmSync(join(root, shadowPackage), { recursive: true });
  console.log("PASS absent, replaced and shadowed native executable");

  const manifest = `${compiler}/package.json`;
  const pin = await Bun.file(join(root, manifest)).json();
  put(manifest, JSON.stringify({ ...pin, version: "0.0.1-test" }));
  assert.deepEqual(await check(), []);
  assert.equal(calls, 4, "the package change must run after the two executable failures");
  console.log("PASS compiler package change and CI exclusion");

  // A commit arriving during validation must reuse its success after the lock.
  const started = Promise.withResolvers<void>();
  onStart = () => started.resolve();
  const first = calls + validationRuns;
  const validating = validatePass();
  await started.promise;
  const committing = check();
  await validating;
  onStart = undefined;
  assert.deepEqual(await committing, []);
  assert.equal(calls + validationRuns, first + 1, "concurrent callers must re-read the first pass");
  console.log("PASS simultaneous validation and commit share one real compiler process");

  // Start validation outside the checkout. The wrapper looks for "node" in
  // its child's working directory, so a relative PATH can select another file.
  assert.notEqual(realpathSync(process.cwd()), root);
  const search = process.env.PATH;
  assert(search);
  const originalLoader = Bun.which("node");
  assert(originalLoader);
  const bin = "relative-interpreter";
  const interpreter = join(bin, "node");
  put(interpreter, `#!/bin/sh\nshift\nexec "$PWD/${nativePath}" "$@"\n`);
  chmodSync(join(root, interpreter), 0o755);
  try {
    process.env.PATH = `${bin}${delimiter}${search}`;
    await validatePass();
    await validatePass();
    put(interpreter, "#!/bin/sh\necho 'interpreter changed' >&2\nexit 47\n");
    const reference = await check(true);
    assert.match(reference[0]?.output ?? "", /interpreter changed/);
    assert.deepEqual(await check(), reference);
    assert.equal(openStore(), undefined);
    console.log("PASS relative interpreter changed in the target checkout");

    // A shim can delegate through a later PATH entry. Neither the shim
    // nor the checkout changes when that helper is replaced or reordered.
    const shim = join(base, "shim");
    const helper = join(base, "helper");
    const alternative = join(base, "alternative");
    for (const dir of [shim, helper, alternative]) mkdirSync(dir);
    const handoff = "checker-handoff";
    const next = join(helper, handoff);
    const fail = "#!/bin/sh\necho 'helper changed' >&2\nexit 42\n";
    const launch = `#!/bin/sh\nshift\nexec "$PWD/${nativePath}" "$@"\n`;
    writeFileSync(join(shim, "node"), `#!/bin/sh\nexec ${handoff} "$@"\n`, { mode: 0o755 });
    writeFileSync(next, launch, { mode: 0o755 });
    writeFileSync(join(alternative, handoff), fail, { mode: 0o755 });
    process.env.PATH = [shim, helper, alternative, search].join(delimiter);
    assert.deepEqual(await check(true), []);
    await validatePass();
    assert.equal(openStore(), undefined);
    const beforeShim = calls;
    assert.deepEqual(await check(), []);
    assert.equal(calls, beforeShim + 1);
    writeFileSync(next, fail);
    const failed = await check(true);
    assert.match(failed[0]?.output ?? "", /helper changed/);
    assert.deepEqual(await check(), failed);
    writeFileSync(next, launch);
    await validatePass();
    process.env.PATH = [shim, alternative, helper, search].join(delimiter);
    assert.deepEqual(await check(), failed);
    console.log("PASS shim reaches a later helper and never hides a change");

    // Copying a native launcher under an nvm-shaped directory outside the
    // account's installed versions does not establish its provenance.
    const fakeNvm = join(base, ".nvm/versions/node/v24.0.0/bin");
    mkdirSync(fakeNvm, { recursive: true });
    cpSync("/bin/sh", join(fakeNvm, "node"));
    process.env.PATH = [fakeNvm, search].join(delimiter);
    assert.equal(openStore(), undefined);
    console.log("PASS unknown native launcher is not eligible");

    // Launching the script through its interpreter must not bypass the
    // wrapper's executable permissions or support a different shebang.
    process.env.PATH = search;
    const wrapper = realpathSync(checker);
    const mode = lstatSync(wrapper).mode;
    await revokeDuringAdmission(store, wrapper, mode);
    console.log("PASS wrapper lost execute permission while waiting for a machine place");
    chmodSync(wrapper, 0o644);
    assert.equal(openStore(), undefined);
    const disabled = await check(true);
    assert.equal(disabled.length, 1);
    assert.deepEqual(await check(), disabled);
    chmodSync(wrapper, mode);
    const bytes = readFileSync(wrapper);
    writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
    assert.equal(openStore(), undefined);
    writeFileSync(wrapper, bytes);
    assert(openStore());
    console.log("PASS unsupported wrapper and lost execution permission use ordinary launch");

    // Retarget an absolute search entry outside the checkout between the
    // successful checker exit and publication. Both executables already exist.
    const other = join(base, "absolute-bin");
    const link = join(other, "node");
    mkdirSync(other);
    symlinkSync(originalLoader, link);
    const retarget = (target: string) => {
      rmSync(link);
      symlinkSync(target, link);
    };
    process.env.PATH = `${other}${delimiter}${search}`;
    onEnd = () => retarget(join(root, interpreter));
    await validatePass();
    onEnd = undefined;
    assert.deepEqual(await check(true), reference);
    assert.deepEqual(await check(), reference);
    console.log("PASS interpreter retargeted during validation");

    // The same final target can hide a switch while the child was running.
    onStart = () => retarget(originalLoader);
    onEnd = () => retarget(join(root, interpreter));
    await validatePass();
    onStart = undefined;
    onEnd = undefined;
    assert.deepEqual(await check(), reference);
    console.log("PASS interpreter link restored during validation");

    // Select a native interpreter and make its checker fail. A temporary
    // earlier shim could instead run the clean compiler hidden alongside it.
    retarget(originalLoader);
    const realCompiler = join(root, nativePath);
    const cleanCompiler = `${realCompiler}.clean`;
    renameSync(realCompiler, cleanCompiler);
    writeFileSync(realCompiler, "#!/bin/sh\necho 'interpreter changed' >&2\nexit 47\n", {
      mode: 0o755,
    });
    const bypass = join(base, "clean-launcher");
    writeFileSync(bypass, `#!/bin/sh\nshift\nexec "$PWD/${nativePath}.clean" "$@"\n`, {
      mode: 0o755,
    });
    const blocked = await check(true);
    assert.match(blocked[0]?.output ?? "", /interpreter changed/);
    assert(openStore(), "the supported native interpreter must still be eligible");
    const earlier = join(base, "earlier-bin");
    const shadow = join(earlier, "node");
    mkdirSync(earlier);
    process.env.PATH = [earlier, other, search].join(delimiter);
    const transient = async (file: string) => {
      assert.deepEqual(await check(true), blocked);
      onStart = () => symlinkSync(bypass, file);
      onEnd = () => rmSync(file);
      // The validation wrapper must keep using the originally selected executable.
      // A temporary earlier interpreter cannot turn a failed launch into a pass.
      const result = await validate.execute({ workspace: root }, { interface: "cli" } as never);
      const validation = result as { status: string; errors: { code: string; message: string }[] };
      assert.equal(validation.status, "fail");
      assert.equal(validation.errors[0]?.code, "TSGO_RUNNER");
      assert.match(validation.errors[0]?.message ?? "", /interpreter changed/);
      onStart = undefined;
      onEnd = undefined;
      assert.deepEqual(await check(true), blocked);
      assert.deepEqual(await check(), blocked);
    };
    await transient(shadow);
    console.log("PASS transient earlier interpreter");

    // A dangling link can become executable without changing the PATH
    // directory, the link, or the eventual interpreter.
    const linked = join(base, "linked-bin");
    mkdirSync(linked);
    const target = join(linked, "tool");
    symlinkSync(target, shadow);
    await transient(target);
    console.log("PASS transient linked interpreter");

    // Two hard links to one relative symlink resolve from different parents.
    rmSync(shadow);
    const second = join(base, "second-bin");
    mkdirSync(join(earlier, "private"));
    mkdirSync(join(second, "private"), { recursive: true });
    symlinkSync("private/tool", shadow);
    // link(2) follows the source on macOS. ln -P links the symlink itself.
    await execAsync("ln -P earlier-bin/node second-bin/node", { cwd: base });
    assert.equal(lstatSync(shadow).ino, lstatSync(join(second, "node")).ino);
    process.env.PATH = [earlier, second, other, search].join(delimiter);
    await transient(join(second, "private/tool"));
    console.log("PASS relative symlink under different search directories");
    renameSync(cleanCompiler, realCompiler);
  } finally {
    process.env.PATH = search;
    rmSync(join(root, bin), { recursive: true });
  }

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
    await validatePass();
    await validatePass();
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

  // A case-insensitive volume resolves package.json even when the directory
  // entry has different casing. Edit that entry in place, keeping both
  // declarations and the containing directory unchanged.
  const manifestPath = "node_modules/local-dep/package.json";
  const variant = "node_modules/local-dep/package.JSON";
  renameSync(join(root, manifestPath), join(root, variant));
  const insensitive = existsSync(join(root, manifestPath));
  await validatePass();
  await validatePass();
  const warm = calls;
  assert.deepEqual(await check(), []);
  assert.equal(calls, warm);
  put(variant, '{"types":"other.d.ts"}');
  const redirected = await check();
  assert.equal(calls, warm + 1, "a case-variant manifest edit must recheck");
  assert.deepEqual(redirected, await check(true));
  if (insensitive) assert.match(redirected[0]?.output ?? "", /error TS2322/);
  else assert.deepEqual(redirected, []);
  renameSync(join(root, variant), join(root, manifestPath));
  put(manifestPath, initial[manifestPath] ?? "");
  console.log(`PASS package.JSON edit (case-insensitive volume = ${insensitive})`);

  // A manifest link may point to a file whose own name has no JSON suffix.
  const backing = "node_modules/local-dep/metadata";
  renameSync(join(root, manifestPath), join(root, backing));
  symlinkSync(join(root, backing), join(root, manifestPath));
  await validatePass();
  await validatePass();
  const linked = calls;
  assert.deepEqual(await check(), []);
  assert.equal(calls, linked);
  put(backing, '{"types":"other.d.ts"}');
  const relinked = await check();
  assert.match(relinked[0]?.output ?? "", /error TS2322/);
  assert.deepEqual(relinked, await check(true));
  // The command embedded in each failure label names the invoked binary.
  const direct = await native();
  assert.ok(direct[0]?.label.includes(join(root, nativePath)));
  assert.deepEqual(
    relinked,
    direct.map(({ label, output }) => ({
      label: label.replace(join(root, nativePath), checker),
      output,
    }))
  );
  console.log("PASS wrapper and direct native diagnostics agree");
  rmSync(join(root, manifestPath));
  renameSync(join(root, backing), join(root, manifestPath));
  put(manifestPath, initial[manifestPath] ?? "");
  console.log("PASS manifest link with an extensionless target");

  // A successful child that saw the file partway through an edit must not supply a proof.
  put(consumer, source);
  onEnd = () => {
    put(consumer, "export const changed = 1;");
    put(consumer, source);
  };
  await validatePass();
  onEnd = undefined;
  const before = calls;
  assert.deepEqual(await check(), []);
  assert.equal(calls, before + 1);
  console.log("PASS a change restored before publication still invalidates success");

  // On a hit, change an already hashed dependency in place as a later source is read.
  await validatePass();
  await validatePass();
  const ready = calls;
  assert.deepEqual(await check(), []);
  assert.equal(calls, ready);
  const dependency = "src/generated.ts";
  let inspected = false;
  const fingerprint = createInputReader((path) => {
    if (path === join(root, dependency)) inspected = true;
    if (path === join(root, consumer) && inspected) {
      put(dependency, "export const generated = 12;");
    }
    return readFileSync(path);
  });
  const raced = await check(false, { ...store, fingerprint });
  assert.equal(raced.length, 1);
  assert.match(raced[0]?.output ?? "", /error TS2322/);
  assert.deepEqual(raced, await check(true));
  put(dependency, initial[dependency] ?? "");
  console.log("PASS an earlier source changed while inspecting a later source");

  // The absent file does not appear in --listFiles. Its later creation changes an
  // unchanged consumer's diagnostics, despite leaving every checkout path alone.
  const external = join(base, "external/optional.d.ts");
  mkdirSync(dirname(external));
  for (const spelling of [
    "../../external/optional",
    "./dir'part/../../../external/optional",
    String.raw`\u002e./../external/optional`,
    "namespace",
  ]) {
    const moduleSource =
      spelling === "namespace"
        ? source
            .replace(
              'import { optional } from "optional-dep";',
              'export * as optional from "../../external/optional";'
            )
            .replace("export const read = optional;", "")
        : source.replace("optional-dep", spelling);
    put(consumer, moduleSource);
    await validatePass();
    await validatePass();
    writeFileSync(external, "export const optional: string;");
    const outside = await check();
    assert.equal(outside.length, 1, spelling);
    assert.match(outside[0]?.output ?? "", /error TS2578/);
    assert.deepEqual(outside, await check(true));
    rmSync(external);
    console.log(`PASS fresh diagnostics after resolving external lookup ${spelling}`);
  }

  // A package's missing types target may fall back to its local index. When
  // an outside target appears, the package and consumer both remain untouched.
  put(consumer, source);
  put(manifestPath, JSON.stringify({ types: "../../../external/optional.d.ts" }));
  await validatePass();
  await validatePass();
  writeFileSync(external, "export const value: number;");
  const fromPackage = await check();
  assert.match(fromPackage[0]?.output ?? "", /error TS2322/);
  assert.deepEqual(fromPackage, await check(true));
  rmSync(external);
  put(manifestPath, initial[manifestPath] ?? "");
  console.log("PASS new external declaration selected by a package entry point");

  // JSX has an implicit runtime import even without an import declaration.
  const config = await Bun.file(join(root, "tsconfig.json")).json();
  put(
    "tsconfig.json",
    JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, jsx: "react-jsx" } })
  );
  put(
    "src/View.tsx",
    [
      "/** @jsxImportSource ../../external */",
      "const C = () => null;",
      "// @ts-expect-error missing optional runtime",
      "export const v = <C/>;",
    ].join("\n")
  );
  await validatePass();
  await validatePass();
  writeFileSync(join(base, "external/jsx-runtime.d.ts"), "export const jsx: unknown;");
  const fromJsx = await check();
  assert.match(fromJsx[0]?.output ?? "", /error TS2578/);
  assert.deepEqual(fromJsx, await check(true));
  console.log("PASS new external declaration selected by JSX");
}

try {
  await smoke();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(base, { recursive: true, force: true });
}
