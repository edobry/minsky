import { lstatSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { z } from "zod";

// The path layout has to be visible to generic directory jobs even when no
// workspace provider is running. No device list, CLI or mount access is needed.
export const SESSIONS = "sessions";
export const CLOVE = "clove";
export const DELETING_SUFFIX = ".deleting";
export const workspaceId = z.uuid().lowercase();

export function ownerPath(root: string, id: string): string {
  return join(root, "owners", `${workspaceId.parse(id)}.json`);
}

const noEntry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export interface PathProbe {
  stateDir: string;
  exists(path: string): boolean;
  isLink(path: string): boolean;
  readLink(path: string): string;
}

export function localProbe(stateDir: string): PathProbe {
  return {
    stateDir,
    exists: (path) => noEntry(path) !== undefined,
    isLink: (path) => noEntry(path)?.isSymbolicLink() === true,
    readLink: readlinkSync,
  };
}

// A direct marker lookup by UUID, independent of the current profile or enable flag.
// Keep even a partial write, old receipt or dangling logical link out of ordinary repair.
function reserved(probe: PathProbe, id: string) {
  if (!workspaceId.safeParse(id).success) return undefined;
  const root = join(probe.stateDir, CLOVE);
  const marker = ownerPath(root, id);
  const logical = join(probe.stateDir, SESSIONS, id);
  return (
    probe.isLink(logical) ||
    probe.isLink(`${logical}${DELETING_SUFFIX}`) ||
    (probe.exists(root) &&
      (probe.exists(marker) ||
        probe.exists(`${marker}.next`) ||
        probe.exists(`${marker}.released`) ||
        probe.exists(join(root, "mounts", id))))
  );
}

function insideProtected(probe: PathProbe, candidate: string, traversing = false) {
  const path = candidate.toLowerCase().replace(/\.deleting(?=\/|$)/g, "");
  const root = join(probe.stateDir, CLOVE).toLowerCase();
  const sessions = join(probe.stateDir, SESSIONS).toLowerCase();
  if (path === root || path.startsWith(`${root}/`)) return true;
  if (path === "/" || root.startsWith(`${path}/`) || path === sessions) {
    return !traversing && probe.exists(join(probe.stateDir, CLOVE));
  }
  if (!path.startsWith(`${sessions}/`)) return false;
  const name = path.slice(sessions.length + 1).split("/")[0];
  return !!name && reserved(probe, name) === true;
}

// Bound recursive redirects even if the filesystem changes while we walk a cycle.
const MAX_LINK_HOPS = 40;

function protectedPrefix(probe: PathProbe, path: string) {
  if (insideProtected(probe, path)) return true;
  let hops = 0;

  // Expand only the next link. realpath would discard an intermediate mount
  // when a link inside it points outside. Do not normalize past a ".." either.
  function walk(parent: string, suffix: string): string | undefined {
    let current = suffix.startsWith("/") ? "/" : parent;
    for (const part of suffix.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const next = join(current, part);
      if (insideProtected(probe, next, true)) return undefined;
      if (!probe.isLink(next)) {
        current = next;
        continue;
      }
      if (++hops > MAX_LINK_HOPS) return undefined;
      const link = probe.readLink(next);
      if (!link) return undefined;
      const target = walk(current, link);
      if (!target || !probe.exists(target)) return undefined;
      current = target;
    }
    return current;
  }

  const resolved = walk("/", path);
  if (!resolved || insideProtected(probe, resolved)) return true;
  const remains = `${path}${DELETING_SUFFIX}`;
  if (!probe.isLink(remains)) return false;
  const sibling = walk("/", remains);
  return !sibling || insideProtected(probe, sibling);
}

export class ManagedWorkspaceError extends Error {
  constructor(id: string) {
    super(
      `Cannot replace or reconstruct managed workspace '${id}'. Verify its existing allocation.`
    );
  }
}

export type ManagedPathCheck = (path: string, id: string) => boolean;

export function assertOrdinaryWorkspace(
  path: string,
  id: string,
  isManaged: ManagedPathCheck = isManagedPath
): void {
  if (isManaged(path, id)) throw new ManagedWorkspaceError(id);
}

/** Check immediately before a generic delete, including queued .deleting jobs. */
export function isManagedPath(
  path: string,
  id?: string,
  probe: PathProbe = localProbe(getMinskyStateDir())
): boolean {
  try {
    if (path.split("/").includes("..")) return true;
    const absolute = resolve(path);
    const base = absolute.endsWith(DELETING_SUFFIX)
      ? absolute.slice(0, -DELETING_SUFFIX.length)
      : absolute;
    const sessions = join(probe.stateDir, SESSIONS);
    const key =
      id?.toLowerCase() ??
      (dirname(base) === sessions ? base.slice(sessions.length + 1) : undefined);
    if (key) {
      const managed = reserved(probe, key);
      if (managed) return true;
      // This exact UUID and both directory names were already checked. A
      // redirected sessions root or a custom path still needs the alias walk.
      if (managed === false && base === join(sessions, key) && !probe.isLink(sessions))
        return false;
    }
    return protectedPrefix(probe, base);
  } catch {
    // intentional-swallow: an unreadable path is protected, never eligible for a generic delete.
    return true;
  }
}
