import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_TIMEOUT_MS } from "@minsky/shared/constants";
import type { MigrationSource } from "@minsky/domain/persistence/migration-source-preview";

const root = "packages/domain/src/storage/migrations/pg/";
const reviewer = "services/reviewer/migrations/pg/";
const journal = "meta/_journal.json";
const oid = /^[0-9a-f]{40}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Checkout {
  repo: string;
  origin: string;
  branch: string;
  /** The installed workspace.mainPath, never a path supplied by the caller or the branch. */
  reference?: string;
  base: string;
  head: string;
}

function invariant(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unverified migration source");
}

type ReadGit = (args: string[], input?: string) => Promise<Buffer>;

// Keep the previous 1 MiB subprocess output ceiling. Oversized reads must fail closed.
const gitOutputLimit = 1024 * 1024;

/** Read objects without running branch code, fetching a missing object or resolving filters. */
function objectReader(directory: string, objects: string): ReadGit {
  return async (args, input) => {
    const child = Bun.spawn(
      [
        "git",
        "--no-lazy-fetch",
        "--no-optional-locks",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        // A borrowed commit graph can outlive a layer in the reference checkout.
        // Read the actual objects and keep rejecting every Git diagnostic.
        "-c",
        "core.commitGraph=false",
        ...args,
      ],
      {
        cwd: directory,
        env: {
          PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
          GIT_DIR: directory,
          GIT_OBJECT_DIRECTORY: objects,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_ATTR_NOSYSTEM: "1",
          GIT_ALLOW_PROTOCOL: "",
        },
        stdin: input === undefined ? "ignore" : Buffer.from(input),
        stdout: "pipe",
        stderr: "pipe",
        maxBuffer: gitOutputLimit,
        timeout: DEFAULT_TIMEOUT_MS,
      }
    );
    const [exit, output, diagnostic] = await Promise.all([
      child.exited,
      Bun.readableStreamToArrayBuffer(child.stdout),
      Bun.readableStreamToArrayBuffer(child.stderr),
    ]);
    invariant(exit === 0 && !child.signalCode && diagnostic.byteLength === 0);
    invariant(output.byteLength <= gitOutputLimit);
    return Buffer.from(output);
  };
}

function localObjectStore(repo: string) {
  invariant(realpathSync(repo) === repo);
  const directory = join(repo, ".git");
  for (const dir of [directory, join(directory, "objects"), join(directory, "refs")]) {
    invariant(lstatSync(dir).isDirectory() && realpathSync(dir) === dir);
  }
  for (const file of ["HEAD", "config"]) {
    invariant(lstatSync(join(directory, file)).isFile());
  }
  for (const dir of ["info", "objects/info"]) {
    const stats = lstatSync(join(directory, dir), { throwIfNoEntry: false });
    invariant(!stats || stats.isDirectory());
  }
  for (const name of ["commondir", "objects/info/http-alternates", "info/grafts", "shallow"]) {
    invariant(!lstatSync(join(directory, name), { throwIfNoEntry: false }));
  }
  return join(directory, "objects/info/alternates");
}

// The only workspace setting we compare is the literal, unexpanded origin.
// The file is an explicit input to this one query, never Git's repository config.
async function checkOrigin(git: ReadGit, repo: string, origin: string) {
  const url = await git([
    "config",
    "--file",
    join(repo, ".git/config"),
    "--no-includes",
    "--get-all",
    "remote.origin.url",
  ]);
  invariant(utf8.decode(url) === `${origin}\n`);
}

// session_start may clone with --reference. Only the configured main checkout may
// supply objects, and only as a single hop. Never follow a path read from the file.
function checkObjects({ repo, reference }: Checkout) {
  const alternates = localObjectStore(repo);
  const stats = lstatSync(alternates, { throwIfNoEntry: false });
  if (!stats) return;
  invariant(reference && reference !== repo && stats.isFile());
  const expected = Buffer.from(`${join(reference, ".git/objects")}\n`);
  invariant(stats.size === expected.length && readFileSync(alternates).equals(expected));
  const nested = localObjectStore(reference);
  invariant(!lstatSync(nested, { throwIfNoEntry: false }));
  return reference;
}

function metadata(path: string) {
  const stat = lstatSync(path);
  invariant(stat.isFile() && stat.size <= gitOutputLimit && realpathSync(path) === path);
  return utf8.decode(readFileSync(path));
}

// Read only these two direct refs. Loose names take precedence over packed ones,
// as in Git. A symbolic ref, ambiguous entry or other storage format is not proof.
function pinnedRef(directory: string, name: string, expected: string) {
  const path = join(directory, name);
  if (lstatSync(path, { throwIfNoEntry: false })) {
    invariant(metadata(path) === `${expected}\n`);
    return;
  }
  const entries = metadata(join(directory, "packed-refs"))
    .split("\n")
    .filter((line) => line.endsWith(` ${name}`));
  invariant(entries.length === 1 && entries[0] === `${expected} ${name}`);
}

// An empty private Git directory keeps local includes and repository options
// out of every command. Only the verified object database is shared.
async function withCheckout<T>(checkout: Checkout, read: (git: ReadGit) => Promise<T>) {
  const { repo, origin, branch, base, head } = checkout;
  invariant(oid.test(base) && oid.test(head) && /^task\/mt-[1-9]\d*$/.test(branch));
  const reference = checkObjects(checkout);
  const directory = join(repo, ".git");
  invariant(metadata(join(directory, "HEAD")) === `ref: refs/heads/${branch}\n`);
  pinnedRef(directory, `refs/heads/${branch}`, head);
  pinnedRef(directory, "refs/remotes/origin/main", base);

  const isolated = mkdtempSync(join(tmpdir(), "minsky-migration-reader-"));
  try {
    mkdirSync(join(isolated, "refs"));
    writeFileSync(join(isolated, "HEAD"), "ref: refs/heads/main\n");
    const git = objectReader(isolated, join(directory, "objects"));
    await checkOrigin(git, repo, origin);
    if (reference) await checkOrigin(git, reference, origin);
    for (const ref of [base, head])
      invariant(utf8.decode(await git(["cat-file", "-t", ref])) === "commit\n");
    await git(["merge-base", "--is-ancestor", base, head]);
    return await read(git);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

async function list(git: ReadGit, ref: string): Promise<Map<string, string>> {
  const fields = utf8
    .decode(await git(["ls-tree", "-rz", "--full-tree", ref, "--", root, reviewer]))
    .split("\0");
  invariant(fields.pop() === "");
  const files = new Map<string, string>();
  for (const field of fields) {
    const match = /^100644 blob ([0-9a-f]{40})\t([^\t\r\n]+)$/.exec(field);
    invariant(match && match[1] && match[2]);
    const [, id, path] = match;
    invariant(path && id && (path.startsWith(root) || path.startsWith(reviewer)));
    invariant(!files.has(path));
    files.set(path, id);
  }
  invariant(files.has(root + journal));
  return files;
}

function verifyOtherFiles(a: Map<string, string>, b: Map<string, string>) {
  const snapshots = new Set<string>();
  for (const path of b.keys()) {
    if (!path.startsWith(root) || a.has(path)) continue;
    const match = /^(\d{4})_[a-zA-Z0-9_-]+\.sql$/.exec(path.slice(root.length));
    if (match) snapshots.add(`meta/${match[1]}_snapshot.json`);
  }
  // Historical gaps are part of the base. Each new migration needs its own fresh snapshot.
  for (const snapshot of snapshots) {
    invariant(!a.has(root + snapshot) && b.has(root + snapshot));
  }
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const name = path.slice(root.length);
    if (path.startsWith(root)) {
      if (name === journal || /^\d{4}_[a-zA-Z0-9_-]+\.sql$/.test(name)) continue;
      if (!a.has(path) && snapshots.has(name)) continue;
      invariant(name.startsWith("meta/") || name.startsWith("bootstrap/"));
    }
    // Other trees, historical snapshots and bootstrap inputs are outside this comparison.
    invariant(a.get(path) === b.get(path));
  }
}

const map = z.record(z.string(), z.unknown());
const snapshotSchema = z.object({
  id: z.uuid(),
  prevId: z.uuid(),
  version: z.literal("7"),
  dialect: z.literal("postgresql"),
  tables: z.record(
    z.string(),
    z.object({
      name: z.string().min(1),
      schema: z.string(),
      columns: map,
      indexes: map,
      foreignKeys: map,
      compositePrimaryKeys: map,
      uniqueConstraints: map,
    })
  ),
  enums: map,
  schemas: map,
  sequences: map,
  roles: map,
  policies: map,
  views: map,
  _meta: map,
});

// Tree entries carry names and IDs even when the blob is missing. Check the
// old objects together, including legacy names such as 0033_<name>_snapshot.json.
// Parse additions one at a time so the output ceiling is per snapshot.
async function verifySnapshots(git: ReadGit, base: Map<string, string>, head: Map<string, string>) {
  const paths = [...head.keys()]
    .filter(
      (path) =>
        path.startsWith(root) &&
        /^meta\/\d{4}(?:_[\w-]+)?_snapshot\.json$/.test(path.slice(root.length))
    )
    .sort();
  if (!paths.length) return;
  const ids = paths.map((path) => head.get(path));
  const rows = utf8
    .decode(await git(["cat-file", "--batch-check"], `${ids.join("\n")}\n`))
    .split("\n");
  invariant(rows.pop() === "" && rows.length === paths.length);
  for (const [i, row] of rows.entries()) {
    const [id, type, size] = row.split(" ");
    invariant(id === ids[i] && type === "blob" && Number(size) > 0);
  }
  const first = paths.findIndex((path) => !base.has(path));
  if (first < 0) return;
  let parent = "00000000-0000-0000-0000-000000000000";
  const seen = new Set([parent]);
  for (const path of paths.slice(Math.max(0, first - 1))) {
    const id = head.get(path);
    invariant(id);
    const blob = utf8.decode(await git(["cat-file", "blob", id]));
    const parsed: unknown = JSON.parse(blob);
    if (base.has(path)) {
      invariant(path === paths[first - 1]);
      parent = z.object({ id: z.uuid() }).parse(parsed).id;
    } else {
      const snapshot = snapshotSchema.parse(parsed);
      invariant(snapshot.prevId === parent && !seen.has(snapshot.id));
      parent = snapshot.id;
    }
    seen.add(parent);
  }
}

async function readBlobs(git: ReadGit, files: Map<string, string>): Promise<MigrationSource> {
  const selected = [...files].filter(
    ([path]) =>
      path === root + journal || (path.startsWith(root) && !path.slice(root.length).includes("/"))
  );
  const input = selected.map(([, id]) => `${id}\n`).join("");
  const bytes = await git(["cat-file", "--batch"], input);
  let cursor = 0;
  let index: string | undefined;
  const sql = new Map<string, string>();
  for (const [path, id] of selected) {
    const end = bytes.indexOf(10, cursor);
    invariant(end >= 0);
    const header = utf8.decode(bytes.subarray(cursor, end)).split(" ");
    invariant(header.length === 3 && header[0] === id && header[1] === "blob");
    const size = Number(header[2]);
    invariant(Number.isSafeInteger(size) && size > 0);
    const start = end + 1;
    invariant(bytes[start + size] === 10);
    const text = utf8.decode(bytes.subarray(start, start + size));
    cursor = start + size + 1;
    if (path === root + journal) index = text;
    else sql.set(path.slice(root.length), text);
  }
  invariant(index && cursor === bytes.length);
  return { journal: index, sql };
}

export async function readMigrationSources(checkout: Checkout) {
  return withCheckout(checkout, async (git) => {
    const a = await list(git, checkout.base);
    const b = await list(git, checkout.head);
    verifyOtherFiles(a, b);
    await verifySnapshots(git, a, b);
    return {
      before: await readBlobs(git, a),
      after: await readBlobs(git, b),
      verify: () => withCheckout(checkout, async () => undefined),
    };
  });
}
