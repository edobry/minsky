import { describe, expect, test } from "bun:test";
import {
  checkAlternate,
  checkDetached,
  checkGitConfig,
  checkManifest,
  checkOwner,
  observeMountpoint,
  checkRepository,
} from "./storage";
import { isManagedPath, type PathProbe } from "../../utils/managed-workspace-path";
import { generationPaths } from "./seed";
import { mapWorkspacePath, workspaceWasReleased, type WorkspacePathProbe } from "./workspace-path";
import { volumePaths } from "./volume";

const STATE = "/state";
const ROOT = `${STATE}/clove`;
const ID = "73be0190-d906-4978-9ec6-ef409ca4e355";
const OTHER = "56f3f772-d497-46fa-8921-6e0086e33178";
const SESSIONS = `${STATE}/sessions`;
const LOGICAL = `${SESSIONS}/${ID}`;
const PROFILE = "a".repeat(32);
const SOURCE = "b".repeat(40);
const MOUNT = volumePaths(ROOT, ID);
const PATHS = generationPaths(ROOT, PROFILE, ID);
const IMAGE = `${PATHS.state}/clones/${ID}/image.asif`;
const MARKER = {
  ...MOUNT,
  id: ID,
  generation: ID,
  state: "mounted",
  kind: "clove",
  profile: PROFILE,
  sourceCommit: SOURCE,
  targetCommit: SOURCE,
  volumeUUID: "D248F8DC-523A-4819-8F47-32DADE42B0B4",
  device: "/dev/disk11s1",
  backingPath: IMAGE,
  backingId: "120:901",
  trustedRepository: "/trusted",
  cloveBinary: "/tools/clove",
  bunBinary: "/tools/bun",
  logicalPath: LOGICAL,
} as const;
const META = {
  name: ID,
  path: MOUNT.mountPath,
  mount: MOUNT.mountPath,
  base: "main",
  branch: ID,
  golden_commit: SOURCE,
  golden_generation: 1,
  failed_steps: [],
};

function paths() {
  const links = new Map<string, string | undefined>();
  const entries = new Set([STATE, ROOT, SESSIONS, MOUNT.recordPath]);
  const probe: PathProbe = {
    stateDir: STATE,
    exists: (path) => entries.has(path) || links.has(path),
    isLink: (path) => links.has(path),
    readLink(path) {
      if (!links.has(path)) return path;
      const target = links.get(path);
      if (!target) throw new Error("dangling");
      return target;
    },
  };
  return { links, entries, probe };
}

describe("mounted workspace path lookup", () => {
  const repo = MOUNT.repoPath;
  const mounted = 2;
  const probe: WorkspacePathProbe = {
    reserved: () => true,
    directoryDevice: (path) =>
      path === MOUNT.mountPath || path.startsWith(`${MOUNT.mountPath}/`) ? mounted : 1,
    read: (path) => {
      if (path === MOUNT.recordPath) return JSON.stringify(MARKER);
      if (path === `${MOUNT.mountPath}/.git`) {
        return `gitdir: ${PATHS.carrier}/.git/worktrees/clove-${ID}\n`;
      }
      throw new Error("unexpected read");
    },
    imageId: () => MARKER.backingId,
    link: () => repo,
    device: () => mounted,
    exists: () => false,
    canonical: (path) => path.replace(LOGICAL, repo),
    entryDevice: () => mounted,
  };
  const lookup = (path: string, override: Partial<WorkspacePathProbe> = {}) =>
    mapWorkspacePath(path, SESSIONS, { ...probe, ...override });

  test("only a complete release retires both names without making either usable", () => {
    const released = JSON.stringify({ ...MARKER, state: "released" });
    const gone = { ...probe, read: () => released };
    const retired = (path: string, changed: Partial<WorkspacePathProbe> = {}) =>
      workspaceWasReleased(path, SESSIONS, { ...gone, ...changed });

    for (const path of [repo, LOGICAL, `${repo}/src/a.ts`, `${LOGICAL}/src/a.ts`]) {
      expect(retired(path)).toBe(true);
      expect(mapWorkspacePath(path, SESSIONS, gone)).toBeUndefined();
      for (const entry of [
        LOGICAL,
        `${LOGICAL}.deleting`,
        MOUNT.mountPath,
        `${PATHS.state}/clones/${ID}`,
        `${MOUNT.recordPath}.next`,
        `${MOUNT.recordPath}.released`,
      ]) {
        expect(retired(path, { exists: (candidate) => candidate === entry })).toBe(false);
      }
    }
    for (const state of ["mounted", "attaching", "reserved", "releasing", "quarantined"]) {
      expect(retired(repo, { read: () => JSON.stringify({ ...MARKER, state }) })).toBe(false);
    }
    for (const path of [MOUNT.mountPath, `${repo}-old`, `${LOGICAL}/../${OTHER}`, "/elsewhere"]) {
      expect(retired(path)).toBe(false);
    }
    let reads = 0;
    expect(retired(repo, { read: () => (reads++ === 0 ? released : "") })).toBe(false);
    expect(retired(repo, { read: () => released.replace(ID, OTHER) })).toBe(false);
    expect(retired(LOGICAL, { reserved: () => false })).toBe(false);
  });

  test("maps a private checkout and descendants to the logical path in either spelling", () => {
    expect(lookup(repo)).toBe(LOGICAL);
    expect(lookup(`${repo}/web/src`)).toBe(`${LOGICAL}/web/src`);
    expect(lookup(`${LOGICAL}/web/src`)).toBe(`${LOGICAL}/web/src`);
    expect(lookup(LOGICAL, { reserved: () => false })).toBe(LOGICAL);
  });

  test("ignores unrelated projects and refuses a changed owner during verification", () => {
    const ordinary = "/code/clove/mounts/example";
    expect(lookup(ordinary)).toBe(ordinary);
    let observations = 0;
    expect(
      lookup(repo, {
        read: (path) => (path === MOUNT.recordPath && observations++ > 0 ? "" : probe.read(path)),
      })
    ).toBeUndefined();
    expect(
      lookup(repo, { exists: (path) => path === `${MOUNT.recordPath}.released` })
    ).toBeUndefined();
    expect(lookup(`${LOGICAL}/src`, { link: () => `${repo}/.` })).toBeUndefined();
  });

  test("refuses an invented root, noncanonical path, escape or nested mount", () => {
    for (const path of [
      MOUNT.mountPath,
      `${repo}-old`,
      `${repo}/../repo`,
      `${repo}/sessions/../other`,
      `${LOGICAL}/../${OTHER}`,
      repo.replace(ID, OTHER),
      repo.replace(ID, ID.toUpperCase()),
      LOGICAL.replace(ID, ID.toUpperCase()),
      `${LOGICAL}.deleting`,
      repo.replace("/clove/", "/./clove/"),
      LOGICAL.replace("/sessions/", "/./sessions/"),
      `${LOGICAL}/./src`,
    ]) {
      expect(lookup(path)).toBeUndefined();
    }
    expect(lookup(`${repo}/link`, { canonical: () => "/elsewhere" })).toBeUndefined();
    expect(lookup(`${repo}/nested`, { entryDevice: () => 9 })).toBeUndefined();
  });

  test("refuses missing, replaced, detached, transitioning or redirected ownership", () => {
    const stale: Partial<WorkspacePathProbe>[] = [
      { read: () => "" },
      { read: () => JSON.stringify({ ...MARKER, state: "releasing" }) },
      { imageId: () => "120:902" },
      { device: () => 9 },
      { directoryDevice: () => mounted },
      { exists: (path) => path === `${MOUNT.recordPath}.next` },
      { exists: (path) => path === `${LOGICAL}.deleting` },
      { link: () => "/elsewhere" },
      { canonical: (path) => (path === LOGICAL ? "/elsewhere" : path) },
    ];
    for (const override of stale) {
      expect(lookup(repo, override)).toBeUndefined();
      expect(lookup(LOGICAL, override)).toBeUndefined();
    }
  });
});

describe("Clove mountpoint identity", () => {
  const parent = { dev: 1n, ino: 7n, isDirectory: () => true };
  const empty = { ...parent, ino: 8n };
  const mounted = { ...empty, dev: 2n };
  const link = { ...empty, isDirectory: () => false };

  function fixture(initial?: typeof empty) {
    const state = { parent, mount: initial, occupied: false, redirected: false };
    const point = observeMountpoint(MOUNT.mountPath, {
      stat: (path) => (path === MOUNT.mountPath ? state.mount : state.parent),
      canonical: (path) => (state.redirected ? "/other" : path),
      empty: () => !state.occupied,
    });
    return { state, point };
  }

  for (const operation of ["purge", "remount"]) {
    test(`does not start ${operation} when an absent mountpoint appears during the disk probe`, async () => {
      for (const replacement of [empty, mounted, link]) {
        const { point, state } = fixture();
        const started: string[] = [];
        // Remount starts with a successful detached check, then verifies the tool.
        if (operation === "remount") point.check();
        await Promise.resolve().then(() => {
          state.mount = replacement;
        });
        expect(() => point.check()).toThrow();
        expect(() => point.runDetached(() => started.push(operation))).toThrow();
        expect(started).toEqual([]);
      }
    });
  }

  test("retains the mountpoint when either directory changes during inspection", () => {
    for (const change of [
      { mount: mounted },
      { mount: link },
      { mount: undefined },
      { mount: { ...empty, ino: 9n } },
      { parent: { ...parent, ino: 10n } },
      { parent: { ...parent, dev: 3n } },
      { parent: link },
      { parent: undefined },
      { occupied: true },
      { redirected: true },
    ]) {
      const { state, point } = fixture(empty);
      Object.assign(state, change);
      let purged = false;
      expect(() => point.runDetached(() => (purged = true))).toThrow();
      expect(purged).toBe(false);
    }
  });

  test("accepts only unchanged absent or empty mountpoints for a detached command", () => {
    for (const initial of [undefined, empty]) {
      const { point } = fixture(initial);
      expect(point.runDetached(() => "started")).toBe("started");
    }
    const { point, state } = fixture(mounted);
    expect(() => point.runDetached(() => "unexpected")).toThrow();
    state.mount = empty;
    expect(() => point.check()).toThrow();
  });
});

describe("recursive deletion exclusion", () => {
  test("protects managed parents, children, renamed entries and custom database paths", () => {
    const { probe } = paths();
    for (const path of [
      ROOT,
      STATE,
      SESSIONS,
      LOGICAL,
      MOUNT.mountPath,
      MOUNT.repoPath,
      MOUNT.recordPath,
      IMAGE,
      `${LOGICAL}/nested`,
      `${LOGICAL}.deleting`,
      `${LOGICAL}.deleting/nested`,
      `${ROOT}.deleting`,
      `${STATE}.deleting`,
      `${SESSIONS}.deleting`,
      LOGICAL.toUpperCase(),
    ]) {
      expect(isManagedPath(path, undefined, probe)).toBe(true);
    }
    expect(isManagedPath("/other", ID, probe)).toBe(true);
    expect(isManagedPath(`${SESSIONS}/${OTHER}`, OTHER, probe)).toBe(false);
    expect(isManagedPath(`${LOGICAL}-sibling`, undefined, probe)).toBe(false);
  });

  test("checks existing prefixes of missing or dangling aliases and the .deleting sibling", () => {
    const { links, probe } = paths();
    links.set("/alias", MOUNT.repoPath);
    links.set("/parent", SESSIONS);
    links.set("/gone", undefined);
    links.set("/elsewhere.deleting", MOUNT.mountPath);
    for (const path of [
      "/alias",
      "/alias/missing",
      "/alias.deleting",
      "/gone",
      "/gone/child",
      `/parent/${ID}`,
      "/elsewhere",
    ]) {
      expect(isManagedPath(path, undefined, probe)).toBe(true);
    }
  });

  test("protects the parent even when a second link leaves a managed checkout", () => {
    const { links, probe } = paths();
    links.set("/alias", MOUNT.repoPath);
    links.set("/alias/out", "/ordinary");
    links.set("/alias/out.deleting", "/retired");
    links.set("/parent", SESSIONS);

    expect(isManagedPath("/alias/out", undefined, probe)).toBe(true);
    expect(isManagedPath("/alias/out/child", undefined, probe)).toBe(true);
    expect(isManagedPath(`/parent/${OTHER}`, undefined, probe)).toBe(false);
  });

  test("retains a managed hop hidden by a single alias even if the chain ends outside", () => {
    const { links, entries, probe } = paths();
    entries.add("/ordinary");
    const hidden = `${MOUNT.repoPath}/leaves`;
    links.set("/outside", hidden);
    links.set(hidden, "/ordinary");
    links.set("/relative", `.${hidden}`);
    links.set("/retired.deleting", hidden);
    links.set("/backtrack", `${MOUNT.repoPath}/../../../../ordinary`);

    for (const path of ["/outside", "/outside/missing", "/relative", "/retired", "/backtrack"]) {
      expect(isManagedPath(path, undefined, probe)).toBe(true);
    }
  });

  test("retains looping links and follows a relative redirect with its remaining path", () => {
    const { links, entries, probe } = paths();
    entries.add("/ordinary");
    links.set("/loop", "/cycle");
    links.set("/cycle", "loop");
    links.set("/elsewhere/to-sessions", "../state/sessions");
    links.set("/elsewhere/to-ordinary", "../ordinary");

    expect(isManagedPath("/loop", undefined, probe)).toBe(true);
    expect(isManagedPath(`/elsewhere/to-sessions/${ID}`, undefined, probe)).toBe(true);
    expect(isManagedPath(`/elsewhere/to-sessions/${OTHER}`, undefined, probe)).toBe(false);
    expect(isManagedPath("/elsewhere/to-ordinary/missing", undefined, probe)).toBe(false);
  });

  test("checks an ordinary UUID only once and resolves no unrelated path", () => {
    const { probe, entries } = paths();
    entries.delete(ROOT);
    const inspected: string[] = [];
    const actual = isManagedPath(LOGICAL, ID, {
      ...probe,
      exists: (path) => {
        inspected.push(path);
        return entries.has(path);
      },
    });

    expect(actual).toBe(false);
    expect(inspected.filter((path) => path === ROOT)).toHaveLength(1);
  });

  test("retains a replaced link, missing owner and interrupted owner write", () => {
    const { entries, links, probe } = paths();
    entries.delete(MOUNT.recordPath);
    links.set(LOGICAL, "/foreign");
    expect(isManagedPath(LOGICAL, ID, probe)).toBe(true);
    links.delete(LOGICAL);
    entries.add(`${MOUNT.recordPath}.next`);
    expect(isManagedPath(LOGICAL, ID, probe)).toBe(true);
  });

  test("ordinary UUID reads require no volume listing, mounted device or CLI", () => {
    const { probe, entries } = paths();
    entries.delete(ROOT);
    entries.delete(MOUNT.recordPath);
    entries.add(LOGICAL);
    expect(isManagedPath(LOGICAL, ID, probe)).toBe(false);
    expect(isManagedPath(`${LOGICAL}.deleting`, ID, probe)).toBe(false);
    expect(isManagedPath("/another/repo", undefined, probe)).toBe(false);
  });
});

describe("mounted workspace authority", () => {
  test("accepts only the exact owner, generation, backing and logical paths", () => {
    expect(checkOwner(MARKER, ROOT, ID)).toEqual(MARKER);
    for (const change of [
      { state: "reserved" },
      { state: "quarantined" },
      { state: "unknown" },
      { kind: "ordinary" },
      { id: OTHER },
      { generation: OTHER },
      { profile: "../bad" },
      { backingPath: "/other/image.asif" },
      { backingId: "" },
      { volumeUUID: "" },
      { logicalPath: "/other" },
      { repoPath: MOUNT.mountPath },
      { mountPath: "/another" },
      { recordPath: "/another.json" },
      { cloveBinary: "/trusted/../unknown" },
      { workerOption: true },
    ]) {
      expect(() => checkOwner({ ...MARKER, ...change }, ROOT, ID)).toThrow();
    }
  });

  test("binds the carrier and clone manifests to one allocation and backend", () => {
    const owner = checkOwner(MARKER, ROOT, ID);
    const repo = { root: PATHS.carrier, name: "carrier", backend: "asif" };
    checkManifest(owner, repo, META, SOURCE);
    for (const change of [{ root: "/elsewhere" }, { backend: "sparse" }, { name: "other" }]) {
      expect(() => checkManifest(owner, { ...repo, ...change }, META, SOURCE)).toThrow();
    }
    for (const change of [
      { name: OTHER },
      { branch: OTHER },
      { golden_generation: 2 },
      { path: "/elsewhere" },
      { mount: "/elsewhere" },
      { golden_commit: "d".repeat(40) },
      { failed_steps: ["warm"] },
      { forked_from: OTHER },
    ]) {
      expect(() => checkManifest(owner, repo, { ...META, ...change }, SOURCE)).toThrow();
    }
  });

  test("rejects unreadable disk evidence, a reattached backing or occupied mount", () => {
    const owner = checkOwner(MARKER, ROOT, ID);
    const valid = "framework       : 673\ndriver          : 673\n";
    checkDetached(valid, owner);
    for (const text of [
      "",
      "malformed",
      `${valid}image-path : ${IMAGE}\n`,
      `${valid}/dev/disk2s1\tApple_APFS\t${owner.mountPath}\n`,
    ]) {
      expect(() => checkDetached(text, owner)).toThrow("detach");
    }
  });

  test("limits private object borrowing to the original trusted main checkout", () => {
    const expected = "/trusted/.git/objects";
    checkAlternate(`${expected}\n`, "/trusted");
    for (const actual of ["/other/.git/objects\n", `${expected}\n/worker\n`, "../other\n", ""]) {
      expect(() => checkAlternate(actual, "/trusted")).toThrow("alternate");
    }
  });

  test("rejects Git overrides that redirect or run a command during an inspection", () => {
    const base = "core.repositoryformatversion\n0\0core.bare\nfalse\0";
    checkGitConfig(base, true);
    checkGitConfig(`${base}core.hookspath\n.husky/_\0`, false);
    checkGitConfig(`${base}remote.origin.url\nhttps://github.com/edobry/minsky.git\0`, false);
    for (const name of [
      "core.worktree",
      "diff.external",
      "include.path",
      "filter.x.clean",
      "core.fsmonitor",
      "credential.helper",
      "core.excludesfile",
      "extensions.worktreeConfig",
    ]) {
      expect(() => checkGitConfig(`${base}${name}\n/value\0`, false)).toThrow("config");
    }
    expect(() => checkGitConfig(`${base}remote.origin.url\n/worker\0`, true)).toThrow("config");
  });

  test("confines service publication to a validated GitHub repository", () => {
    const url = "https://github.com/edobry/minsky.git";
    expect(checkRepository(url)).toBe(url);
    for (const bad of [
      "",
      "-c",
      "file:///tmp/git",
      `${url}?arg`,
      "https://user@github.com/a/b",
      "https://github.com/../x",
      "https://other.com/edobry/minsky.git",
    ]) {
      expect(() => checkRepository(bad)).toThrow();
    }
  });
});
