import { join } from "node:path";
import { z } from "zod";

export const workspaceId = z.uuid().lowercase();
const OBJECT_ID = /^[a-f0-9]{40}$/;
export const commitId = z.string().regex(OBJECT_ID);
export const seedSchema = z.strictObject({ generation: workspaceId, sourceCommit: commitId });
export type Seed = z.infer<typeof seedSchema>;

export interface CloveRequest {
  id: string;
  targetCommit: string;
}

export interface Reservation extends Seed, CloveRequest {
  profile: string;
  recordPath: string;
  mountPath: string;
  repoPath: string;
}

export interface Backing {
  device: string;
  volumeUUID: string;
  backingPath: string;
  /** Device and inode of the image file. A cloned filesystem can repeat a volume UUID. */
  backingId: string;
}

export type CloveVolume = Reservation & Backing & { state: "mounted" };
export type CloveRecord = CloveVolume | (Reservation & { state: "reserved" | "quarantined" });

export interface CloveHost {
  readonly root: string;
  readonly profile: string;
  lock(): () => void;
  inspect(): Promise<{ main: string; seeds: Seed[] }>;
  compare(sourceCommit: string, targetCommit: string): Promise<string>;
  /** Create a reservation exclusively. Replace it only for its original owner. */
  save(record: CloveRecord): void;
  build(seed: Seed): Promise<void>;
  /** Return only after verifying the mount, inner checkout and dependency tree. */
  mount(request: Reservation): Promise<Backing>;
  publish(seed: Seed): void;
}

// Leave room for a new install alongside live work on the previous install.
// This experiment never evicts images. A third distinct install needs inspection.
export const MAX_GENERATIONS = 2;
const MATCH = "matching-inputs";

export function ownerPath(root: string, id: string): string {
  return join(root, "owners", `${workspaceId.parse(id)}.json`);
}

export function volumePaths(root: string, id: string) {
  const recordPath = ownerPath(root, id);
  const mountPath = join(root, "mounts", id);
  return { recordPath, mountPath, repoPath: join(mountPath, "repo") };
}

async function selectSeed(request: CloveRequest, host: CloveHost) {
  const { main, seeds } = await host.inspect();
  const sourceCommit = commitId.parse(main);
  // The caller supplies only the target. Its files never enter a shared image.
  const reason = await host.compare(sourceCommit, request.targetCommit);
  if (reason !== MATCH) throw new Error(`Ineligible Clove target: ${reason}`);
  for (const seed of seeds) {
    const reuse = await host.compare(seed.sourceCommit, sourceCommit);
    if (reuse === MATCH) return { seed, fresh: false };
    if (reuse !== "inputs-changed") throw new Error(`Cannot verify Clove seed: ${reuse}`);
  }
  if (seeds.length >= MAX_GENERATIONS) throw new Error("Clove generation capacity reached");
  return { seed: { generation: request.id, sourceCommit }, fresh: true };
}

export async function provisionCloveVolume(
  request: CloveRequest,
  host: CloveHost
): Promise<CloveVolume> {
  const { id, targetCommit } = request;
  if (!workspaceId.safeParse(id).success) throw new Error("Invalid workspace id");
  if (!commitId.safeParse(targetCommit).success) throw new Error("Expected a pinned commit");

  const unlock = host.lock();
  try {
    const { seed, fresh } = await selectSeed({ id, targetCommit }, host);
    const reservation = {
      ...seed,
      id,
      targetCommit,
      profile: host.profile,
      ...volumePaths(host.root, id),
    };
    // Even init can leave an attached image. Never retry or guess cleanup after this point.
    host.save({ ...reservation, state: "reserved" });
    let stage = "build";
    try {
      if (fresh) await host.build(seed);
      stage = "mount";
      const backing = await host.mount(reservation);
      stage = "publication";
      if (fresh) host.publish(seed);
      const volume: CloveVolume = { ...reservation, ...backing, state: "mounted" };
      host.save(volume);
      return volume;
    } catch {
      // Diagnostics from Git, Clove and the installer can include private data.
      // If persistence fails, the original reservation still blocks a second allocation.
      host.save({ ...reservation, state: "quarantined" });
      throw new Error(`Clove ${stage} failed, quarantined ${id}`);
    }
  } finally {
    unlock();
  }
}

const cloneSchema = z.object({
  name: workspaceId,
  path: z.string(),
  branch: workspaceId,
  mounted: z.literal(true),
  golden_generation: z.literal(1),
  failed_steps: z.array(z.never()).length(0),
  issue: z.null().optional(),
  removing_when_free: z.literal(false).optional(),
});

export function checkClone(value: unknown, request: Reservation) {
  const info = cloneSchema.safeParse(value).data;
  if (
    !info ||
    info.name !== request.id ||
    info.branch !== request.id ||
    info.path !== request.mountPath
  ) {
    throw new Error("Unexpected Clove clone");
  }
}

// A shallow boundary alone can hide objects that still exist. The reusable image
// may hold only the pinned commit and objects reachable from that single tip.
function exactSnapshot(head: string, reachable: string, stored: string) {
  const objects = reachable.split("\n");
  const expected = new Set(objects);
  if (expected.size !== objects.length || !expected.has(head)) return false;
  for (const id of stored.split("\n")) {
    if (!OBJECT_ID.test(id) || !expected.delete(id)) return false;
  }
  return expected.size === 0;
}

export function verifyInnerRepo(
  actual: {
    root: string;
    gitDir: string;
    head: string;
    commits: string;
    reachable: string;
    stored: string;
    status: string;
    remotes: string;
    alternates: boolean;
    installed: boolean;
  },
  request: Reservation
) {
  if (
    actual.root !== request.repoPath ||
    actual.gitDir !== join(request.repoPath, ".git") ||
    actual.head !== request.sourceCommit ||
    actual.commits !== request.sourceCommit ||
    !exactSnapshot(request.sourceCommit, actual.reachable, actual.stored) ||
    actual.status ||
    actual.remotes ||
    actual.alternates ||
    !actual.installed
  ) {
    throw new Error("Unexpected inner checkout");
  }
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const DEVICE = /^\/dev\/disk\d+s\d+$/;

/** Cross-check diskutil's view of a mounted APFS volume with its hdiutil image. */
export function identifyBacking(
  images: string,
  disk: { device: string; mount: string; uuid: string },
  mount: string,
  backingPath: string
) {
  const matches: {
    image: string | undefined;
    device: string | undefined;
    path: string | undefined;
  }[] = [];
  for (const block of images.split(/^={4,}$/m)) {
    const image = /^image-path\s*:\s*(.+)$/m.exec(block)?.[1]?.trim();
    for (const line of block.split("\n")) {
      if (!line.startsWith("/dev/")) continue;
      const [device, , path] = line.split("\t").map((field) => field.trim());
      if (path === mount || device === disk.device || (image === backingPath && path)) {
        matches.push({ image, device, path });
      }
    }
  }
  const [found] = matches;
  if (
    !DEVICE.test(disk.device) ||
    !UUID.test(disk.uuid) ||
    disk.mount !== mount ||
    matches.length !== 1 ||
    found?.image !== backingPath ||
    found.device !== disk.device ||
    found.path !== mount
  ) {
    throw new Error("Unverified Clove backing image");
  }
  return { device: disk.device, volumeUUID: disk.uuid, backingPath };
}
