/**
 * A build takes the place of the previous one without a moment in which something is
 * missing (mt#5890, mt#5975).
 */
/* eslint-disable custom/no-real-fs-in-tests -- readers and builds share real files, across processes */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createStagingFolder,
  OLD_ASSETS_KEPT_MS,
  publishBuild,
  publishFolder,
} from "../../scripts/lib/publish-build";

const MIGRATIONS = "storage/migrations/pg";
const PAGE = "cockpit-web/index.html";

let root: string;
let built: string;
let inUse: string;

const read = (...path: string[]) => String(readFileSync(join(...path), "utf8"));
function write(folder: string, file: string, content: string): void {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), content);
}

/** A build with `count` migrations and a page whose script is named after them. */
function writeBuild(count: number): void {
  rmSync(built, { recursive: true, force: true });
  const tags = Array.from({ length: count }, (_, index) => `${index}_migration`);
  for (const tag of tags) write(built, `${MIGRATIONS}/${tag}.sql`, `-- ${tag}`);
  write(built, `${MIGRATIONS}/meta/_journal.json`, JSON.stringify(tags));
  write(built, `${MIGRATIONS}/bootstrap/full-schema.sql`, `-- through ${count - 1}`);
  write(built, `${MIGRATIONS}/bootstrap/meta.json`, String(count - 1));
  write(built, `cockpit-web/assets/page-${count}.js`, `script ${count}`);
  write(built, PAGE, `page-${count}.js`);
  write(built, "minsky.js", `bundle ${count}`);
}

/** Read the folder as its users do. Throws if a file that another one names is missing. */
function readAll(folder: string): { migrations: number; page: string; snapshot: number } {
  const tags: string[] = JSON.parse(read(folder, MIGRATIONS, "meta/_journal.json"));
  for (const tag of tags) expect(read(folder, MIGRATIONS, `${tag}.sql`)).toBe(`-- ${tag}`);
  const script = read(folder, PAGE);
  expect(read(folder, "cockpit-web/assets", script)).toStartWith("script");
  expect(read(folder, "minsky.js")).toStartWith("bundle");
  const snapshot = Number(read(folder, MIGRATIONS, "bootstrap/meta.json"));
  return { migrations: tags.length, page: script, snapshot };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "minsky-publish-build-"));
  built = join(root, "built");
  inUse = join(root, "dist");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test.each([
  ["more", 3, 5],
  ["fewer", 5, 3],
])("all files are there after every single change, with %s migrations", (_, before, after) => {
  writeBuild(before);
  publishFolder(built, inUse);
  writeBuild(after);

  const seen: ReturnType<typeof readAll>[] = [];
  const look = () => void seen.push(readAll(inUse));
  publishFolder(built, inUse, {
    rename: (from, to) => {
      look();
      renameSync(from, to);
      look();
    },
    remove: (path) => {
      look();
      rmSync(path);
      look();
    },
    now: Date.now,
  });

  expect(seen[0]).toMatchObject({ migrations: before, page: `page-${before}.js` });
  expect(seen.at(-1)).toMatchObject({ migrations: after, page: `page-${after}.js` });
  // Going back to fewer, the list shrinks first. The migrate command then refuses, with
  // nothing changed, because the snapshot names an entry that the list does not have.
  if (after > before) {
    for (const { snapshot, migrations } of seen) expect(snapshot).toBeLessThan(migrations);
  }
});

test("scripts of an earlier page stay for a day after the last build that had them", () => {
  const publishAt = (now: number) =>
    publishFolder(built, inUse, { rename: renameSync, remove: rmSync, now: () => now });
  const scripts = () => readdirSync(join(inUse, "cockpit-web/assets")).sort();
  const start = Date.now();
  writeBuild(1);
  publishAt(start);
  // A second build of the same sources counts as well.
  const lastBuildOfFirst = start + OLD_ASSETS_KEPT_MS;
  publishAt(lastBuildOfFirst);

  writeBuild(2);
  publishAt(lastBuildOfFirst + OLD_ASSETS_KEPT_MS - 2_000);
  expect(scripts()).toEqual(["page-1.js", "page-2.js"]);
  expect(existsSync(join(inUse, MIGRATIONS, "1_migration.sql"))).toBe(true);

  writeBuild(1);
  rmSync(join(built, "cockpit-web/assets/page-1.js"));
  write(built, "cockpit-web/assets/page-3.js", "script 3");
  publishAt(lastBuildOfFirst + OLD_ASSETS_KEPT_MS + 2_000);
  expect(scripts()).toEqual(["page-2.js", "page-3.js"]);
  expect(existsSync(join(inUse, MIGRATIONS, "1_migration.sql"))).toBe(false);
});

test("the page's file gets a new time with every build, which the tray goes by", () => {
  writeBuild(1);
  publishFolder(built, inUse);
  const page = join(inUse, PAGE);
  utimesSync(page, 1, 1);
  publishFolder(built, inUse);
  expect(Date.now() - Bun.file(page).lastModified).toBeLessThan(60_000);
});

test("a build that started earlier gives way to a later one", () => {
  const parts = [{ source: built, target: "dist" }];
  writeBuild(2);
  expect(publishBuild(root, 2_000, parts)).toEqual([]);
  writeBuild(1);
  expect(publishBuild(root, 1_000, parts)).toEqual(["dist"]);
  expect(readAll(inUse).migrations).toBe(2);
  expect(publishBuild(root, 3_000, parts)).toEqual([]);
  expect(readAll(inUse).migrations).toBe(1);
});

test("builds at the same time do not mix their files", async () => {
  const script = `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { publishBuild } from ${JSON.stringify(join(import.meta.dir, "../../scripts/lib/publish-build"))};
    const [root, id] = process.argv.slice(-2);
    const source = root + "/build-" + id;
    mkdirSync(source);
    for (let file = 0; file < 200; file++) writeFileSync(source + "/" + file, id);
    // The same start for all, so that each one brings in its files.
    publishBuild(root, 1, [{ source, target: "dist" }]);
  `;
  const file = join(root, "publish.ts");
  writeFileSync(file, script);
  const builds = ["a", "b", "c", "d"].map((id) =>
    Bun.spawn(["bun", file, root, id], { stderr: "pipe", timeout: 30_000 })
  );
  expect(await Promise.all(builds.map((build) => build.exited))).toEqual([0, 0, 0, 0]);

  const contents = readdirSync(inUse).map((name) => read(inUse, name));
  expect(contents).toHaveLength(200);
  expect(new Set(contents).size).toBe(1);
}, 40_000);

test("a new build clears away what stopped ones left, and nothing of a running one", () => {
  const stopped = Bun.spawnSync(["true"]).pid;
  mkdirSync(join(root, `dist.new-${stopped}`));
  mkdirSync(join(root, `dist.new-${process.ppid}`));
  const own = createStagingFolder(root);
  expect(readdirSync(own)).toEqual([]);
  expect(existsSync(join(root, `dist.new-${stopped}`))).toBe(false);
  expect(existsSync(join(root, `dist.new-${process.ppid}`))).toBe(true);
});

const RETRY_MESSAGE = "start a new build";
const STATE = "dist.new.json";
const DIST = "dist";
const WEB = "src/cockpit/web/dist";

test("a failed state rename leaves the previous record and page intact", () => {
  const parts = [{ source: built, target: DIST }];
  writeBuild(1);
  publishBuild(root, 10, parts);
  writeBuild(2);

  const failRename = (from: string, to: string) => {
    expect(to).toBe(join(root, STATE));
    // The previous completion survives alongside the new reservation.
    expect(JSON.parse(read(from))).toEqual({
      dist: 20,
      "$pending:dist": 20,
      "$completed:dist": 10,
    });
    expect(JSON.parse(read(root, STATE))).toEqual({ dist: 10 });
    throw new Error("rename denied");
  };
  expect(() => publishBuild(root, 20, parts, { rename: failRename })).toThrow("rename denied");
  expect(JSON.parse(read(root, STATE))).toEqual({ dist: 10 });
  expect(readAll(inUse).page).toBe("page-1.js");
  expect(publishBuild(root, 20, parts)).toEqual([]);
  expect(readAll(inUse).page).toBe("page-2.js");
});

test("an interrupted folder update fences only its own target", () => {
  const parts = [{ source: built, target: DIST }];
  writeBuild(2);
  const stop = () => {
    publishFolder(built, inUse);
    throw new Error("interrupted");
  };
  expect(() => publishBuild(root, 20, parts, { publish: stop })).toThrow("interrupted");
  writeBuild(1);
  // A pending target fails the overall build, but does not block the separate web target.
  expect(() => publishBuild(root, 10, [...parts, { source: built, target: WEB }])).toThrow(
    RETRY_MESSAGE
  );
  expect(readAll(inUse).migrations).toBe(2);
  expect(readAll(join(root, WEB)).migrations).toBe(1);
});

test.each([
  "{",
  "null",
  "[]",
  '{"dist":"bad"}',
  '{"dist":-1}',
  '{"dits":20}',
  '{"$pending:dist":30}',
  '{"dist":20,"$pending:dist":30,"$completed:dist":40}',
])(
  "a damaged record (%s) prevents every in-flight build from replacing usable files",
  (damaged) => {
    const parts = [{ source: built, target: DIST }];
    writeBuild(2);
    publishBuild(root, 20, parts);
    write(root, STATE, damaged);
    writeBuild(1);

    expect(() => publishBuild(root, 10, parts, { now: () => 30 })).toThrow(RETRY_MESSAGE);
    expect(publishBuild(root, 31, [{ source: built, target: WEB }])).toEqual([]);
    // Recovery must fail both entrypoints, since ordinary skips are logged as success.
    expect(() => publishBuild(root, 30, parts)).toThrow(RETRY_MESSAGE);
    expect(readAll(inUse).page).toBe("page-2.js");
    expect(publishBuild(root, 31, parts)).toEqual([]);
    expect(readAll(inUse).page).toBe("page-1.js");
  }
);

test("an interrupted first reservation still allows a missing target to be populated", () => {
  const parts = [{ source: built, target: DIST }];
  writeBuild(2);
  const stop = () => {
    throw new Error("before copy");
  };
  expect(() => publishBuild(root, 20, parts, { publish: stop })).toThrow("before copy");
  expect(existsSync(inUse)).toBe(false);
  writeBuild(1);
  expect(publishBuild(root, 10, parts)).toEqual([]);
  expect(readAll(inUse).migrations).toBe(1);
  writeBuild(2);
  expect(publishBuild(root, 20, parts)).toEqual([]);
  expect(readAll(inUse).migrations).toBe(2);
});

test("a first web copy stopped before the index leaves no usable page to skip", () => {
  const parts = [{ source: join(built, "cockpit-web"), target: WEB }];
  writeBuild(2);
  const stop = () => {
    write(join(root, WEB), "assets/page-2.js", "script 2");
    throw new Error("before index");
  };
  expect(() => publishBuild(root, 20, parts, { publish: stop })).toThrow("before index");
  writeBuild(1);
  expect(publishBuild(root, 10, parts)).toEqual([]);
  expect(read(root, WEB, "index.html")).toBe("page-1.js");
  expect(read(root, WEB, "assets/page-1.js")).toBe("script 1");
});

test("a first full build stopped after minsky.js still needs its bundled page", () => {
  const parts = [
    { source: built, target: DIST },
    { source: join(built, "cockpit-web"), target: WEB },
  ];
  writeBuild(2);
  const stop = () => {
    write(inUse, "minsky.js", "bundle 2");
    throw new Error("before bundled page");
  };
  expect(() => publishBuild(root, 20, parts, { publish: stop })).toThrow("before bundled page");
  writeBuild(1);
  expect(publishBuild(root, 10, parts)).toEqual([]);
  expect(readAll(inUse)).toEqual({ migrations: 1, snapshot: 0, page: "page-1.js" });
  expect(read(root, WEB, "index.html")).toBe("page-1.js");
  writeBuild(2);
  expect(publishBuild(root, 20, parts)).toEqual([]);
  expect(publishBuild(root, 10, parts)).toEqual([DIST, WEB]);
  expect(readAll(inUse).migrations).toBe(2);
});

test.each(["reservation", "bundle", "completion"])(
  "a stopped update after %s cannot pass off the old page as a completed build",
  (stage) => {
    const parts = [{ source: built, target: DIST }];
    writeBuild(1);
    publishBuild(root, 10, parts);
    writeBuild(3);
    const publish = () => {
      if (stage === "completion") return publishFolder(built, inUse);
      if (stage === "bundle") write(inUse, "minsky.js", "bundle 3");
      throw new Error("stopped");
    };
    const rename = (from: string, to: string) => {
      if (stage === "completion" && !("$pending:dist" in JSON.parse(read(from)))) {
        throw new Error("stopped");
      }
      renameSync(from, to);
    };

    expect(() => publishBuild(root, 30, parts, { publish, rename })).toThrow("stopped");
    writeBuild(2);
    expect(() => publishBuild(root, 20, parts)).toThrow(RETRY_MESSAGE);
    expect(read(inUse, "minsky.js")).toBe(stage === "reservation" ? "bundle 1" : "bundle 3");
    expect(readAll(inUse).page).toBe(stage === "completion" ? "page-3.js" : "page-1.js");

    writeBuild(3);
    expect(publishBuild(root, 30, parts)).toEqual([]);
    expect(publishBuild(root, 20, parts)).toEqual([DIST]);
    expect(readAll(inUse).page).toBe("page-3.js");
  }
);

// Reproduce exactly the decision made by a build that loaded the publisher before
// the checkout changed. It knows only the original per-target timestamp.
function publishLegacy(startedAt: number, target: string, source: string): boolean {
  const times = JSON.parse(read(root, STATE));
  if ((times[target] ?? 0) > startedAt && existsSync(join(root, target))) return false;
  publishFolder(source, join(root, target));
  times[target] = startedAt;
  write(root, STATE, JSON.stringify(times));
  return true;
}

test("an old publisher cannot replace a newer pending update after copying", () => {
  const parts = [{ source: built, target: DIST }];
  writeBuild(1);
  publishBuild(root, 10, parts);
  writeBuild(3);
  const stopAfterCopy = () => {
    publishFolder(built, inUse);
    throw new Error("after copy");
  };
  expect(() => publishBuild(root, 30, parts, { publish: stopAfterCopy })).toThrow("after copy");
  writeBuild(2);
  expect(publishLegacy(20, DIST, built)).toBe(false);
  expect(readAll(inUse).page).toBe("page-3.js");
  expect(() => publishBuild(root, 20, parts)).toThrow(RETRY_MESSAGE);
});

test("recovery protects both targets from old writers even at the recovery millisecond", () => {
  const web = join(built, "cockpit-web");
  const parts = [
    { source: built, target: DIST },
    { source: web, target: WEB },
  ];
  writeBuild(3);
  publishBuild(root, 20, parts);
  write(root, STATE, "{");
  writeBuild(1);
  expect(() => publishBuild(root, 10, parts, { now: () => 30 })).toThrow(RETRY_MESSAGE);
  expect(publishLegacy(30, DIST, built)).toBe(false);
  expect(publishLegacy(30, WEB, web)).toBe(false);
  expect(readAll(inUse).page).toBe("page-3.js");
  expect(read(root, WEB, "index.html")).toBe("page-3.js");
  expect(publishBuild(root, 31, parts)).toEqual([]);
  expect(readAll(inUse).page).toBe("page-1.js");
});

test.each([20, 30, 40])(
  "a legacy restore at %i preserves independent precedence after a first reservation at 30",
  (legacyStart) => {
    const dist = [{ source: built, target: DIST }];
    const web = [{ source: join(built, "cockpit-web"), target: WEB }];
    writeBuild(5);
    publishBuild(root, 50, web);
    const stop = () => {
      throw new Error("before restore");
    };
    expect(() => publishBuild(root, 30, dist, { publish: stop })).toThrow("before restore");
    writeBuild(2);
    expect(publishLegacy(legacyStart, DIST, built)).toBe(true);
    writeBuild(4);

    if (legacyStart > 30) {
      // Only a strictly later legacy timestamp proves the reservation was superseded.
      expect(publishBuild(root, 35, dist)).toEqual([DIST]);
    } else {
      expect(() => publishBuild(root, 25, dist)).toThrow(RETRY_MESSAGE);
      expect(publishLegacy(25, DIST, built)).toBe(false);
    }
    expect(readAll(inUse).page).toBe("page-2.js");
    expect(publishBuild(root, 45, [...dist, ...web])).toEqual([WEB]);
    expect(readAll(inUse).page).toBe("page-4.js");
    expect(read(root, WEB, "index.html")).toBe("page-5.js");
  }
);

test("a fresh build can follow a legacy restore directly without a recovery pass", () => {
  const parts = [{ source: built, target: DIST }];
  writeBuild(2);
  const stop = () => {
    throw new Error("before restore");
  };
  expect(() => publishBuild(root, 30, parts, { publish: stop })).toThrow("before restore");
  expect(publishLegacy(20, DIST, built)).toBe(true);
  writeBuild(4);
  expect(publishBuild(root, 40, parts)).toEqual([]);
  expect(readAll(inUse).page).toBe("page-4.js");
});

test("a higher legacy timestamp without the bundled page cannot establish completion", () => {
  writeBuild(1);
  const parts = [{ source: built, target: DIST }];
  publishBuild(root, 10, parts);
  rmSync(join(inUse, PAGE));
  write(root, STATE, JSON.stringify({ dist: 40, "$pending:dist": 30, "$completed:dist": 10 }));

  expect(() => publishBuild(root, 35, parts)).toThrow(RETRY_MESSAGE);
  expect(publishBuild(root, 45, parts)).toEqual([]);
  expect(readAll(inUse).migrations).toBe(1);
});

test("a newer legacy web update supersedes only the corresponding pending update", () => {
  const page = join(built, "cockpit-web");
  const dist = [{ source: built, target: DIST }];
  const web = [{ source: page, target: WEB }];
  writeBuild(1);
  publishBuild(root, 10, [...dist, ...web]);
  const stop = () => {
    throw new Error("pending update");
  };
  for (const parts of [dist, web]) {
    expect(() => publishBuild(root, 30, parts, { publish: stop })).toThrow("pending update");
  }
  writeBuild(4);
  expect(publishLegacy(40, WEB, page)).toBe(true);
  writeBuild(2);
  expect(publishBuild(root, 20, web)).toEqual([WEB]);
  expect(() => publishBuild(root, 20, dist)).toThrow(RETRY_MESSAGE);
  expect(readAll(inUse).page).toBe("page-1.js");
  expect(read(root, WEB, "index.html")).toBe("page-4.js");
});
