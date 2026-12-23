import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SUPPORTED_CLAUDE_VERSIONS } from "@minsky/domain/capacity/claude-source";
export const enrollment = z.union([
  z
    .object({
      enabled: z.literal(true),
      pin: z.tuple([
        z.string().regex(/^\/[^\0\r\n]+$/),
        z.string().regex(/^\d+-\d+-\d+-\d+$/),
        z.string().refine((version) => SUPPORTED_CLAUDE_VERSIONS.includes(version)),
      ]),
    })
    .strict(),
  z
    .object({
      enabled: z.literal(true),
      disabled: z.enum(["client-missing", "probe-failed", "probe-timeout", "unsupported-version"]),
    })
    .strict(),
]);

/** The private files in the conductor state directory this reader may open. */
export type MarkerName =
  | "ops.json"
  | "claude-refresh.json"
  | "claude-refresh-diagnostic.json"
  | "claude-plan.json";

/** `missing` is a file that is not there; `unsafe` is anything present or unreadable that fails the checks. */
export type MarkerRead =
  | { readonly kind: "missing" }
  | { readonly kind: "unsafe" }
  | { readonly kind: "ok"; readonly raw: string };

export function readMarker(name: MarkerName = "ops.json"): string | null {
  const read = readMarkerOutcome(name);
  return read.kind === "ok" ? read.raw : null;
}

/** The filesystem calls the reader makes, injectable so every outcome can be tested without disk. */
export interface MarkerIo {
  readonly dir: string;
  readonly uid: number | undefined;
  lstat(path: string): { isDirectory(): boolean; uid: number; mode: number };
  open(path: string): number;
  fstat(fd: number): {
    isFile(): boolean;
    size: number;
    nlink: number;
    uid: number;
    mode: number;
  };
  read(fd: number): string;
  close(fd: number): void;
}

const nodeMarkerIo = (): MarkerIo => ({
  dir: join(homedir(), ".local/state/minsky/conductor"),
  uid: process.getuid?.(),
  lstat: (path) => lstatSync(path),
  open: (path) => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  fstat: (fd) => fstatSync(fd),
  read: (fd) => readFileSync(fd, "utf8"),
  close: (fd) => closeSync(fd),
});

export function readMarkerOutcome(
  name: MarkerName = "ops.json",
  io: MarkerIo = nodeMarkerIo()
): MarkerRead {
  const unsafe: MarkerRead = { kind: "unsafe" };
  try {
    const parent = io.lstat(io.dir);
    if (!parent.isDirectory() || parent.uid !== io.uid || parent.mode & 0o077) return unsafe;
    const fd = io.open(join(io.dir, name));
    try {
      const file = io.fstat(fd);
      if (
        !file.isFile() ||
        file.size > (name === "ops.json" ? 4096 : 8192) ||
        file.nlink !== 1 ||
        file.uid !== io.uid ||
        file.mode & 0o077
      )
        return unsafe;
      return { kind: "ok", raw: io.read(fd) };
    } finally {
      io.close(fd);
    }
  } catch (error) {
    // intentional-swallow: missing or unsafe enrollment leaves all other loops alone.
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : unsafe;
  }
}

export function refreshOptedIn() {
  const raw = readMarker("claude-refresh.json");
  if (!raw) return false;
  try {
    return JSON.parse(raw)?.enabled === true;
  } catch {
    // intentional-swallow: bad refresh marker never gates passive sampling.
    return false;
  }
}
