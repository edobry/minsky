import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getSessionsDir } from "@minsky/shared/paths";
import {
  CLOVE,
  DELETING_SUFFIX,
  SESSIONS,
  isManagedPath,
  localProbe,
  workspaceId,
} from "../../utils/managed-workspace-path";
import { owned } from "./host";
import { generationPaths } from "./seed";
import { checkOwner } from "./storage";
import { volumePaths } from "./volume";

export type WorkspacePathMapper = (path: string, sessionsDir: string) => string | undefined;

export interface WorkspacePathProbe {
  reserved(logical: string, id: string, state: string): boolean;
  directoryDevice(path: string): number;
  read(path: string): string;
  imageId(path: string): string;
  link(path: string): string;
  device(path: string): number;
  exists(path: string): boolean;
  canonical(path: string): string;
  entryDevice(path: string): number | undefined;
}

// Only a control record or a Git pointer. Leave room for all absolute paths
// in the owner schema (Darwin PATH_MAX is 1024) and the fixed metadata.
const MAX_RECORD_BYTES = 16 * 1024;

function readControl(path: string): string {
  const expected = owned(path);
  if (expected.size > MAX_RECORD_BYTES) throw new Error("Oversized workspace record");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.dev !== expected.dev || file.ino !== expected.ino) {
      throw new Error("Workspace record changed");
    }
    const buffer = Buffer.alloc(expected.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, 0) !== expected.size) {
      throw new Error("Incomplete workspace record");
    }
    return buffer.toString("utf8", 0, expected.size);
  } finally {
    closeSync(fd);
  }
}

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const local: WorkspacePathProbe = {
  reserved: (path, id, state) => isManagedPath(path, id, localProbe(state)),
  directoryDevice: (path) => owned(path, "dir").dev,
  read: readControl,
  imageId(path) {
    owned(path);
    const { dev, ino } = lstatSync(path, { bigint: true });
    return `${dev}:${ino}`;
  },
  link(path) {
    const stat = lstatSync(path);
    if (!stat.isSymbolicLink() || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
      throw new Error("Unverified workspace link");
    }
    return readlinkSync(path);
  },
  device(path) {
    const stat = lstatSync(path);
    if (process.platform !== "darwin" || !stat.isBlockDevice()) {
      throw new Error("Expected the mounted Clove device");
    }
    return stat.rdev;
  },
  exists: (path) => entry(path) !== undefined,
  canonical: realpathSync,
  entryDevice: (path) => entry(path)?.dev,
};

const RELEASED = Symbol("released workspace");
type PathObservation = string | typeof RELEASED | undefined;

/**
 * Read-only attribution. No CLI, directory enumeration, mount or repair. Reuse the
 * lifecycle's exact marker validation, then bind the link to the mounted device,
 * backing inode and carrier registration. Never authorizes reuse or disposal.
 */
function managedPath(
  root: string,
  id: string,
  suffix: string,
  probe: WorkspacePathProbe
): PathObservation {
  const { recordPath, repoPath, mountPath } = volumePaths(root, id);
  for (const dir of [dirname(root), root, dirname(recordPath)]) probe.directoryDevice(dir);
  const raw = probe.read(recordPath);
  const owner = checkOwner(JSON.parse(raw), root, id);
  const { logicalPath, profile, generation } = owner;
  if (probe.exists(`${recordPath}.next`) || probe.exists(`${recordPath}.released`)) return;
  probe.directoryDevice(dirname(logicalPath));
  if (probe.exists(`${logicalPath}${DELETING_SUFFIX}`)) return;
  if (owner.state === "released") {
    // A released receipt outlives both names. A dangling link still counts as an entry.
    probe.directoryDevice(dirname(mountPath));
    if (
      probe.exists(logicalPath) ||
      probe.exists(mountPath) ||
      probe.exists(dirname(owner.backingPath)) ||
      probe.read(recordPath) !== raw
    )
      return;
    return RELEASED;
  }
  if (owner.state !== "mounted") return;
  const device = probe.device(owner.device);
  const { carrier } = generationPaths(root, profile, generation);
  if (
    probe.link(logicalPath) !== repoPath ||
    probe.canonical(logicalPath) !== repoPath ||
    probe.directoryDevice(dirname(mountPath)) === device ||
    probe.directoryDevice(mountPath) !== device ||
    probe.directoryDevice(repoPath) !== device ||
    probe.directoryDevice(join(repoPath, ".git")) !== device ||
    probe.imageId(owner.backingPath) !== owner.backingId ||
    probe.read(join(mountPath, ".git")) !== `gitdir: ${carrier}/.git/worktrees/clove-${id}\n`
  ) {
    return;
  }

  // New files need not exist yet. Their closest existing parent must still
  // resolve to itself on the same volume, with no symlink crossing the boundary.
  let candidate = repoPath + suffix;
  let observed = probe.entryDevice(candidate);
  while (observed === undefined && candidate !== repoPath) {
    candidate = dirname(candidate);
    observed = probe.entryDevice(candidate);
  }
  if (observed !== device || probe.canonical(candidate) !== candidate) return;
  if (
    probe.read(recordPath) !== raw ||
    probe.directoryDevice(mountPath) !== device ||
    probe.link(logicalPath) !== repoPath
  ) {
    return;
  }
  return logicalPath + suffix;
}

// Normalize an ordinary path only if every parent step stays inside the original
// checkout. A link before a parent step can change where the OS resolves it.
function ordinaryPath(
  root: string,
  remainder: string[],
  probe: WorkspacePathProbe
): string | undefined {
  if (probe.entryDevice(root) !== undefined && probe.canonical(root) !== root) return;
  let current = root;
  for (const part of remainder) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (current === root) return;
      current = dirname(current);
    } else {
      current = join(current, part);
      if (probe.entryDevice(current) !== undefined && probe.canonical(current) !== current) return;
    }
  }
  return current;
}

function inspectWorkspacePath(
  path: string,
  sessionsDir: string,
  probe: WorkspacePathProbe
): PathObservation {
  const sessions = sessionsDir.replace(/\/+$/, "");
  const state = dirname(sessions);
  const root = join(state, CLOVE);
  const mounts = `${root}/mounts/`;
  const physical = path.startsWith(mounts);
  const logical = path.startsWith(`${sessions}/`);
  if (!physical && !logical) {
    // Never turn a noncanonical spelling into an ordinary path, then normalize
    // it into a managed workspace in a later consumer.
    const lower = path.toLowerCase();
    const value =
      lower.startsWith("/") && (lower.includes("/.") || lower.includes("//"))
        ? resolve(lower)
        : lower;
    if (
      value.startsWith(mounts.toLowerCase()) ||
      value.startsWith(`${sessions.toLowerCase()}/`) ||
      value.includes("/minsky/clove/mounts/")
    ) {
      return;
    }
    return path;
  }

  try {
    const rest = path.slice(physical ? mounts.length : sessions.length + 1);
    const [id] = rest.split("/");
    if (!id) return path === `${sessions}/` ? path : undefined;
    if (id === "." || id === "..") return;
    const key = id.toLowerCase();
    if (
      key.endsWith(DELETING_SUFFIX) &&
      workspaceId.safeParse(key.slice(0, -DELETING_SUFFIX.length)).success
    ) {
      return;
    }
    const parts = rest.split("/");
    if (parts.includes("..")) {
      const checkout = join(sessions, id);
      if (physical || probe.reserved(checkout, key, state)) return;
      return ordinaryPath(checkout, parts.slice(1), probe);
    }
    if (!workspaceId.safeParse(key).success) return physical ? undefined : path;
    if (!physical && !probe.reserved(join(sessions, key), key, state)) return path;
    if (id !== key || join(state, SESSIONS) !== sessions) return;
    const prefix = physical ? volumePaths(root, id).repoPath : join(sessions, id);
    const value = path.replace(/\/+$/, "");
    if (resolve(value) !== value || (value !== prefix && !value.startsWith(`${prefix}/`))) return;
    return managedPath(root, id, value.slice(prefix.length), probe);
  } catch {
    // intentional-swallow: missing, unreadable or inconsistent evidence gives no identity.
    return undefined;
  }
}

/** A mount container is not a checkout. Its repo child is the project. */
export function isCloveMountContainer(path: string, sessions: string) {
  const prefix = `${join(dirname(sessions), CLOVE, "mounts")}/`;
  return (
    path.startsWith(prefix) &&
    workspaceId.safeParse(path.slice(prefix.length).replace(/\/+$/, "")).success
  );
}

/** For the guessed-path diagnostic alone. A directory awaiting ordinary cleanup
 * never becomes a usable workspace identity or authority to remove anything. */
export function ordinaryDeletionDirectory(
  path: string,
  sessions: string,
  probe: Pick<WorkspacePathProbe, "reserved" | "directoryDevice" | "canonical"> = local
) {
  const prefix = `${sessions}/`;
  if (!path.startsWith(prefix) || !path.endsWith(DELETING_SUFFIX)) return false;
  const id = path.slice(prefix.length, -DELETING_SUFFIX.length);
  if (!workspaceId.safeParse(id).success) return false;
  try {
    const logical = join(sessions, id);
    if (probe.reserved(logical, id, dirname(sessions))) return false;
    probe.directoryDevice(path);
    return probe.canonical(path) === path;
  } catch {
    // intentional-swallow: a missing or redirected directory cannot establish an ordinary path.
    return false;
  }
}

/** Preserve ordinary paths verbatim. Undefined means a managed alias failed proof. */
export function mapWorkspacePath(
  path: string,
  sessionsDir: string = getSessionsDir(),
  probe: WorkspacePathProbe = local
): string | undefined {
  const observed = inspectWorkspacePath(path, sessionsDir, probe);
  return observed === RELEASED ? undefined : observed;
}

/** Only for retiring stale typecheck records. This can never authorize workspace access. */
export function workspaceWasReleased(
  path: string,
  sessionsDir: string,
  probe: WorkspacePathProbe = local
): boolean {
  return inspectWorkspacePath(path, sessionsDir, probe) === RELEASED;
}

/** Match the configured root on a component boundary, including legacy workspace names. */
export function workspaceAt(
  path: string,
  sessionsDir: string = getSessionsDir(),
  map: WorkspacePathMapper = mapWorkspacePath
) {
  const prefix = `${sessionsDir.replace(/\/+$/, "")}/`;
  const logical = map(path, sessionsDir);
  if (!logical?.startsWith(prefix)) return;
  const id = logical.slice(prefix.length).split("/")[0];
  if (!id || id === "." || id === "..") return;
  return { id, root: prefix + id, path: logical };
}
