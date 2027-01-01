import { describe, expect, test } from "bun:test";
import {
  checkLifecycle,
  parseDefaultTrust,
  verifyPrivateInstall,
  preparePrivateInstall,
  type InstallHost,
  type PackageEntry,
} from "./install";

const REPO = "/state/clove/mounts/worker/repo";
const NATIVE = "cpu-features";
const ESBUILD = "esbuild";
const NESTED = "@astrojs/react/vite/esbuild";
const LIB = "libpg-query";
const VERSION = "1.0.0";
const NESTED_PATH = `${REPO}/node_modules/@astrojs/react/node_modules/vite/node_modules/esbuild`;
const INSTALL = "install";
const NAMES = [NATIVE, ESBUILD, "sharp", "ssh2"];
const SCRIPT = { install: "normal package script" };

function fixture() {
  const calls: string[] = [];
  const packages: Record<string, string[]> = {};
  for (const key of [...NAMES, LIB, NESTED]) {
    packages[key] = [`${key === NESTED ? ESBUILD : key}@${VERSION}`, "", "metadata", "integrity"];
  }
  const entry = (path: string): PackageEntry => {
    const name = path.split("/").at(-1) ?? "";
    return {
      name,
      version: VERSION,
      scripts: name === LIB ? {} : SCRIPT,
      canonical: path,
      device: 11,
      inode: calls.includes(INSTALL) ? `fresh:${path}` : path,
    };
  };
  const host: InstallHost = {
    async verifyOwner() {
      return { repo: REPO, device: 11 };
    },
    async inventory() {
      return { packages, trusted: new Set([...NAMES, LIB]) };
    },
    inspect: entry,
    setAside(path) {
      calls.push(path);
    },
    async install() {
      calls.push(INSTALL);
    },
    async probe(path) {
      calls.push(`probe:${path}`);
    },
  };
  return { calls, host, entry, packages };
}

describe("private frozen install", () => {
  test("uses the supplied Bun trust list only when its count and entries agree", () => {
    const header = "Default trusted dependencies (2):\n";
    const first = " - @scope/package\n";
    expect(parseDefaultTrust(`${header + first} - sharp\n`)).toEqual(
      new Set(["@scope/package", "sharp"])
    );
    for (const broken of [header + first, header + first + first, "", `${header + first} - ../x`]) {
      expect(() => parseDefaultTrust(broken)).toThrow();
    }
  });

  test("refuses custom trust or an unexpected workspace lifecycle before installing", () => {
    const prepare = "husky && bun run src/hooks/compile-after-move.ts prepare";
    const postinstall =
      "bun -e \"try{require('fs').chmodSync('scripts/cli-entry.ts',0o755)}catch{}\"";
    const root = { scripts: { prepare, postinstall } };
    expect(() => checkLifecycle(root, true)).not.toThrow();
    expect(() => checkLifecycle({ ...root, trustedDependencies: [] }, true)).toThrow();
    expect(() =>
      checkLifecycle({ scripts: { ...root.scripts, install: "other" } }, true)
    ).toThrow();
    expect(() => checkLifecycle({ scripts: SCRIPT }, false)).toThrow();
    expect(() => checkLifecycle({ scripts: { test: "bun test" } }, false)).not.toThrow();
  });

  test("verification on reuse probes native code without moving packages or installing", async () => {
    const { host, calls } = fixture();
    await verifyPrivateInstall(host);
    expect(calls).toEqual([
      ...NAMES.map((name) => `probe:${REPO}/node_modules/${name}`),
      `probe:${NESTED_PATH}`,
    ]);
  });

  test("rejects a new trusted dependency whose native output has no verifier", async () => {
    const { host, packages, calls } = fixture();
    packages.other = [`other@${VERSION}`, "", "metadata", "integrity"];
    host.inventory = async () => ({ packages, trusted: new Set([...NAMES, LIB, "other"]) });
    await expect(preparePrivateInstall(host)).rejects.toThrow("lifecycle verification");
    expect(calls).toEqual([]);
  });

  test("restores only script-bearing packages and checks every placement", async () => {
    const { host, calls } = fixture();
    await preparePrivateInstall(host);
    const expected = [...NAMES.map((name) => `${REPO}/node_modules/${name}`), NESTED_PATH];
    expect(calls).toEqual([...expected, INSTALL, ...expected.map((path) => `probe:${path}`)]);
  });

  test("refuses a script-free nested native placement or a repair that left it in place", async () => {
    const { host, calls, entry } = fixture();
    host.inspect = (path) => (path === NESTED_PATH ? { ...entry(path), scripts: {} } : entry(path));
    await expect(preparePrivateInstall(host)).rejects.toThrow("Missing native lifecycle");
    expect(calls).toEqual([]);

    const unchanged = fixture();
    unchanged.host.install = async () => {};
    await expect(preparePrivateInstall(unchanged.host)).rejects.toThrow("restored dependency");
  });

  test("rejects a redirect, wrong device or stale package before moving anything", async () => {
    for (const patch of [{ canonical: "/base" }, { device: 12 }, { version: "2.0.0" }]) {
      const { host, calls, entry } = fixture();
      host.inspect = (path) => ({ ...entry(path), ...(path === NESTED_PATH ? patch : {}) });
      await expect(preparePrivateInstall(host)).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });

  test.each(["ordinary", "@scope/ordinary", "ordinary@"])(
    "rejects a package without a version separator and version before repair (%s)",
    async (spec) => {
      const { host, calls, packages } = fixture();
      packages.ordinary = [spec, "", "metadata", "integrity"];
      await expect(preparePrivateInstall(host)).rejects.toThrow("Unexpected lock entry");
      expect(calls).toEqual([]);
    }
  );

  test("does not trust a traversal in a lock placement or a missing default trust list", async () => {
    const { host, calls, packages } = fixture();
    packages["../esbuild"] = [`${ESBUILD}@${VERSION}`, "", "metadata", "integrity"];
    await expect(preparePrivateInstall(host)).rejects.toThrow();
    host.inventory = async () => ({ packages, trusted: new Set() });
    await expect(preparePrivateInstall(host)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test("fails closed on a changed identity, failed install or failed native probe", async () => {
    for (const stage of ["identity", INSTALL, "probe"]) {
      const { host, entry } = fixture();
      let first = true;
      if (stage === "identity") {
        host.inspect = (path) => {
          const record = entry(path);
          if (!first) return { ...record, inode: "replaced" };
          first = false;
          return record;
        };
      } else {
        const fail = async () => {
          throw new Error("failure");
        };
        if (stage === INSTALL) host.install = fail;
        else host.probe = fail;
      }
      await expect(preparePrivateInstall(host)).rejects.toThrow();
    }
  });
});
