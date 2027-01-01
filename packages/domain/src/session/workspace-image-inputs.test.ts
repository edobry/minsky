import { describe, expect, test } from "bun:test";
import {
  compareWorkspaceImageInputs,
  MINSKY_INSTALL,
  type WorkspaceRevision,
  type ReadGit,
} from "@minsky/domain/session/workspace-image-inputs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MEMBER = "c".repeat(40);
const MANIFEST = "package.json";
const NESTED = "packages/shared/package.json";
const LOCK = "bun.lock";
const SETTINGS = "bunfig.toml";
const SETTINGS_ID = "d".repeat(40);
const VERSION = "1.0.0";
const DIRECT = `direct@${VERSION}`;
const SHARED = "@minsky/shared";
const RESOLVE = "rev-parse";
const READ_BLOB = "cat-file";
const unsupportedInstall = { candidate: false, reason: "unsupported-install" };
const dependencies = { direct: VERSION };
const rootPackage = {
  name: "@edobry/minsky",
  workspaces: ["packages/*", "services/*"],
  dependencies,
};
const ROOT = JSON.stringify(rootPackage);
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const registry = [DIRECT, "", {}, INTEGRITY];
const supportedLock = {
  lockfileVersion: 1,
  configVersion: 0,
  workspaces: { "": { name: "minsky", dependencies } },
  packages: { direct: registry },
};
const memberLock = {
  ...supportedLock,
  workspaces: { ...supportedLock.workspaces, "packages/shared": { name: SHARED } },
  packages: {
    ...supportedLock.packages,
    [SHARED]: [`${SHARED}@workspace:packages/shared`],
  },
};
const VALID_SETTINGS = "[test]\nrandomize = true\n";
const source: WorkspaceRevision = {
  ref: "HEAD~1",
  repository: "/project",
  install: MINSKY_INSTALL,
  bunVersion: "1.5.0",
  platform: "darwin",
  arch: "arm64",
};
const target = { ...source, ref: "HEAD" };

function entry(path: string, oid = BASE, mode = "100644") {
  return `${mode} blob ${oid}\t${path}\0`;
}
const files = [entry(MANIFEST), entry(LOCK, HEAD), entry(SETTINGS, SETTINGS_ID)];
const tree = files.join("");

function history(
  before = tree,
  after = tree,
  manifest = ROOT,
  lock = JSON.stringify(before.includes(NESTED) ? memberLock : supportedLock),
  settings = VALID_SETTINGS
): ReadGit {
  return (args, input) => {
    switch (args[0]) {
      case RESOLVE:
        return args.at(-1) === "HEAD~1^{commit}" ? BASE : HEAD;
      case "ls-tree":
        return args.includes(BASE) ? before : after;
      case READ_BLOB:
        if (input) return input.replace(/[a-f0-9]{40}/g, "blob");
        if (args.at(-1) === HEAD) return lock;
        if (args.at(-1) === SETTINGS_ID) return settings;
        return args.at(-1) === MEMBER ? JSON.stringify({ name: SHARED }) : manifest;
      default:
        throw new Error("Unexpected Git operation");
    }
  };
}

describe("workspace dependency inputs", () => {
  test("accepts reordered inputs across commits with source-only edits", async () => {
    const before = [tree, entry("src/main.ts"), entry(NESTED, MEMBER)].join("");
    const changes = [entry(NESTED, MEMBER), entry("src/main.ts", HEAD)];
    const after = [...changes, ...files.toReversed()].join("");

    expect(await compareWorkspaceImageInputs(source, target, history(before, after))).toEqual({
      sourceCommit: BASE,
      targetCommit: HEAD,
      candidate: true,
      reason: "matching-inputs",
    });
  });

  test.each([
    MANIFEST,
    NESTED,
    LOCK,
    SETTINGS,
    "tools/demo/bun.lockb",
    "infra/package-lock.json",
    ".npmrc",
    ".bun-version",
    ".tool-versions",
    "packages/demo/bunfig.toml",
    "patches/pkg v1\nfix",
    "sub/other.patch",
    "nested/yarn.lock",
  ])("rejects changes to %s", async (path) => {
    const rest = files.filter((row) => !row.endsWith(`\t${path}\0`)).join("");
    const read = history(`${rest}${entry(path)}`, `${rest}${entry(path, HEAD)}`);

    expect(await compareWorkspaceImageInputs(source, target, read)).toMatchObject({
      candidate: false,
      reason: "inputs-changed",
    });
  });

  test("additions and removals of nested manifests both invalidate reuse", async () => {
    const more = `${tree}${entry(NESTED, MEMBER)}`;
    for (const read of [history(tree, more), history(more, tree)]) {
      expect((await compareWorkspaceImageInputs(source, target, read)).candidate).toBe(false);
    }
  });

  test("changing only a manifest mode invalidates reuse", async () => {
    const before = `${tree}${entry(NESTED, MEMBER)}`;
    const after = `${tree}${entry(NESTED, MEMBER, "100755")}`;
    const result = await compareWorkspaceImageInputs(source, target, history(before, after));
    expect(result.candidate).toBe(false);
  });

  test.each([MANIFEST, LOCK, SETTINGS])("requires %s in both trees", async (path) => {
    const partial = files.filter((row) => !row.endsWith(`\t${path}\0`)).join("");
    const result = await compareWorkspaceImageInputs(source, target, history(partial, partial));
    expect(result.candidate).toBe(false);
  });

  test.each([
    "",
    tree.replace(/\0$/, ""),
    `${tree}${entry(MANIFEST)}`,
    `${tree}${entry(NESTED, BASE, "120000")}`,
    `${tree}160000 commit ${HEAD}\tmodules/foo\0`,
    `${tree}${entry(NESTED, "bad")}`,
  ])("rejects incomplete or unsupported trees", async (invalid) => {
    const result = await compareWorkspaceImageInputs(source, target, history(invalid, invalid));
    expect(result.candidate).toBe(false);
  });

  test.each([
    { repository: "/other" },
    { install: "production" },
    { bunVersion: "1.4.0" },
    { platform: "linux" },
    { arch: "x64" },
    { repository: "" },
    { bunVersion: "" },
  ])("rejects changes to the repository or profile", async (difference) => {
    const other = { ...target, ...difference };
    const result = await compareWorkspaceImageInputs(source, other, history());
    expect(result.candidate).toBe(false);
  });

  test("matching unknown profiles are ineligible", async () => {
    const unknown = { ...source, install: "unknown" };
    expect((await compareWorkspaceImageInputs(unknown, unknown, history())).candidate).toBe(false);
  });

  test.each([
    "{}",
    "malformed",
    ROOT.replace("minsky", "other"),
    JSON.stringify({ ...rootPackage, dependencies: { x: "file:../x" } }),
    JSON.stringify({ ...rootPackage, patchedDependencies: { x: "patches/missing" } }),
  ])("rejects trees outside the controlled root install", async (manifest) => {
    const result = await compareWorkspaceImageInputs(source, target, history(tree, tree, manifest));
    expect(result.candidate).toBe(false);
  });

  test.each([
    "",
    "{bad",
    "{}",
    JSON.stringify({ ...supportedLock, lockfileVersion: 9 }),
    JSON.stringify({ ...supportedLock, packages: {} }),
    JSON.stringify({ ...supportedLock, workspaces: {} }),
    JSON.stringify({ ...supportedLock, packages: { direct: ["malformed"] } }),
    JSON.stringify({ ...supportedLock, packages: { direct: [DIRECT, "", {}, ""] } }),
    JSON.stringify({ ...supportedLock, packages: { direct: ["direct@workspace:missing"] } }),
    JSON.stringify(memberLock),
  ])("rejects an identical but unusable root lockfile", async (lock) => {
    const read = history(tree, tree, ROOT, lock);
    const result = await compareWorkspaceImageInputs(source, target, read);
    expect(result).toMatchObject(unsupportedInstall);
  });

  test.each(["", "[test", "[install]\nproduction = true", "[test]\nrandomize = 1"])(
    "rejects identical invalid or unsupported Bun settings",
    async (settings) => {
      const read = history(tree, tree, ROOT, undefined, settings);
      const result = await compareWorkspaceImageInputs(source, target, read);
      expect(result).toMatchObject(unsupportedInstall);
    }
  );

  describe("matching the declaration to its resolved package", () => {
    const next = "2.0.0";
    const newer = `direct@${next}`;
    const alias = "@scope/actual";
    const actual = `${alias}@${VERSION}`;
    const request = `npm:${alias}@^1.0.0`;

    test.each([
      { spec: VERSION, name: newer, candidate: false },
      { spec: VERSION, name: actual, candidate: false },
      { spec: "^1.0.0", name: DIRECT, candidate: true },
      { spec: "^1.0.0", name: newer, candidate: false },
      { spec: "workspace:*", name: DIRECT, candidate: false },
      { spec: "unknown-tag", name: DIRECT, candidate: false },
      { spec: request, name: actual, candidate: true },
      { spec: request, name: DIRECT, candidate: false },
      { spec: request, name: `${alias}@${next}`, candidate: false },
      { spec: VERSION, name: newer, candidate: true, override: next },
      { spec: VERSION, name: DIRECT, candidate: false, override: next },
    ])("checks direct package name, version, alias and override", async (row) => {
      const deps = { direct: row.spec };
      const overrides = row.override ? { direct: row.override } : undefined;
      const manifest = JSON.stringify({ ...rootPackage, dependencies: deps, overrides });
      const lock = JSON.stringify({
        ...supportedLock,
        overrides,
        workspaces: { "": { name: "minsky", dependencies: deps } },
        packages: { direct: [row.name, "", {}, INTEGRITY] },
      });
      const read = history(tree, tree, manifest, lock);
      const result = await compareWorkspaceImageInputs(source, target, read);
      expect(result.candidate).toBe(row.candidate);
    });

    test.each([true, false])("uses the nearest scoped ancestor for transitive pins", async (ok) => {
      const leaf = "@scope/leaf";
      const parent = "@scope/parent";
      const metadata = { dependencies: { [parent]: VERSION } };
      const nested = { optionalDependencies: { [leaf]: VERSION } };
      const packages = {
        direct: [DIRECT, "", metadata, INTEGRITY],
        [`direct/${parent}`]: [`${parent}@${VERSION}`, "", nested, INTEGRITY],
        [`direct/${leaf}`]: [`${leaf}@${ok ? VERSION : next}`, "", {}, INTEGRITY],
        [leaf]: [`${leaf}@${ok ? next : VERSION}`, "", {}, INTEGRITY],
      };
      const read = history(tree, tree, ROOT, JSON.stringify({ ...supportedLock, packages }));
      const result = await compareWorkspaceImageInputs(source, target, read);
      expect(result.candidate).toBe(ok);
    });

    test.each([true, false])("pairs workspace links only with workspace requests", async (ok) => {
      const deps = { [SHARED]: ok ? "workspace:*" : VERSION };
      const manifest = JSON.stringify({ ...rootPackage, dependencies: deps });
      const workspaces = { ...memberLock.workspaces, "": { name: "minsky", dependencies: deps } };
      const lock = JSON.stringify({ ...memberLock, workspaces });
      const both = `${tree}${entry(NESTED, MEMBER)}`;
      const read = history(both, both, manifest, lock);
      const result = await compareWorkspaceImageInputs(source, target, read);
      expect(result.candidate).toBe(ok);
    });
  });

  describe("the private compiler workspace", () => {
    const dir = "packages/tsgo";
    const name = "@minsky/tsgo";
    const targetFile = `${dir}/tsgo.js`;
    const bin = { tsgo: "tsgo.js" };
    const compiler = { name, bin };
    const runner = entry(targetFile, BASE, "100755");

    function compare(
      file = runner,
      declared: unknown = compiler,
      locked: unknown = compiler,
      next = file
    ) {
      const workspaces = { ...supportedLock.workspaces, [dir]: locked };
      const packages = { ...supportedLock.packages, [name]: [`${name}@workspace:${dir}`] };
      const lock = JSON.stringify({ ...supportedLock, workspaces, packages });
      const inputs = `${tree}${entry(`${dir}/${MANIFEST}`, MEMBER)}`;
      const read = history(`${inputs}${file}`, `${inputs}${next}`, ROOT, lock);
      return compareWorkspaceImageInputs(source, target, (args, input) =>
        args.at(-1) === MEMBER ? JSON.stringify(declared) : read(args, input)
      );
    }

    test("accepts the locked executable on a compatible main", async () => {
      expect(await compare()).toMatchObject({ candidate: true, reason: "matching-inputs" });
    });

    test("a changed compiler entry point invalidates reuse", async () => {
      const changed = entry(targetFile, HEAD, "100755");
      expect(await compare(runner, compiler, compiler, changed)).toMatchObject({
        candidate: false,
        reason: "inputs-changed",
      });
    });

    test("requires the expected package, manifest and lock binding", async () => {
      const plain = { name };
      const redirected = { name, bin: { tsgo: "../other.js" } };
      const shadow = { name, bin: { ...bin, bun: bin.tsgo } };
      for (const [declared, locked] of [
        [compiler, plain],
        [plain, compiler],
        [plain, plain],
        [redirected, compiler],
        [redirected, redirected],
        [shadow, shadow],
      ]) {
        expect(await compare(runner, declared, locked)).toMatchObject(unsupportedInstall);
      }
    });

    test("does not accept a missing or non-executable compiler", async () => {
      for (const file of ["", entry(targetFile)]) {
        expect(await compare(file)).toMatchObject(unsupportedInstall);
      }
    });

    test("refuses a symlink in place of the compiler", async () => {
      expect(await compare(entry(targetFile, BASE, "120000"))).toMatchObject({ candidate: false });
    });
  });

  test("accepts a registry transitive resolution in a commented lock", async () => {
    const metadata = { dependencies: { transitive: VERSION } };
    const packages = {
      direct: [DIRECT, "", metadata, INTEGRITY],
      transitive: [`transitive@${VERSION}`, "", {}, INTEGRITY],
    };
    const lock = `// generated\n${JSON.stringify({ ...supportedLock, packages })}`;
    const read = history(tree, tree, ROOT, lock);
    const result = await compareWorkspaceImageInputs(source, target, read);
    expect(result).toMatchObject({ candidate: true, reason: "matching-inputs" });
  });

  test.each([
    ["transitive@file:vendor/archive.tgz"],
    [`transitive@${VERSION}`, "file:vendor/archive.tgz", {}, INTEGRITY],
    ["transitive@link:vendor/lib"],
    ["transitive@workspace:vendor/lib"],
  ])("rejects a local resolution when only the referenced archive changes", async (...tuple) => {
    const metadata = { dependencies: { transitive: VERSION } };
    const packages = {
      direct: [DIRECT, "", metadata, INTEGRITY],
      transitive: tuple,
    };
    const lock = JSON.stringify({ ...supportedLock, packages });
    const archive = "vendor/archive.tgz";
    const read = history(`${tree}${entry(archive)}`, `${tree}${entry(archive, HEAD)}`, ROOT, lock);

    const result = await compareWorkspaceImageInputs(source, target, read);
    expect(result).toMatchObject(unsupportedInstall);
  });

  test("rejects a local dependency in a root workspace member", async () => {
    const both = `${tree}${entry(NESTED, MEMBER)}`;
    const read = history(both, both);
    const result = await compareWorkspaceImageInputs(source, target, (args, input) =>
      args.at(-1) === MEMBER
        ? JSON.stringify({ name: "shared", dependencies: { x: "link:../x" } })
        : read(args, input)
    );
    expect(result).toMatchObject(unsupportedInstall);
  });

  test.each(["", "--help", "-n", "HEAD:package.json", "A..B", "HEAD\nother"])(
    "rejects unsafe revision syntax before running Git",
    async (ref) => {
      let calls = 0;
      const result = await compareWorkspaceImageInputs(source, { ...target, ref }, () => {
        calls++;
        return "";
      });
      expect(result).toEqual({ candidate: false, reason: "invalid-revision" });
      expect(calls).toBe(0);
    }
  );

  test.each([RESOLVE, "ls-tree", READ_BLOB])("sanitizes %s errors", async (command) => {
    const read = history();
    const result = await compareWorkspaceImageInputs(source, target, (args, input) => {
      if (args[0] === command) throw new Error("private diagnostic");
      return read(args, input);
    });
    expect(result).toMatchObject({ candidate: false, reason: "git-read-failed" });
    expect(JSON.stringify(result)).not.toContain("private diagnostic");
  });

  test("incomplete Git responses cannot establish equality", async () => {
    const read = history();
    for (const command of [RESOLVE, READ_BLOB]) {
      const result = await compareWorkspaceImageInputs(source, target, (args, input) =>
        args[0] === command ? "" : read(args, input)
      );
      expect(result.candidate).toBe(false);
    }
  });
});
