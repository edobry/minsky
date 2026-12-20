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

export function readMarker(name: "ops.json" | "claude-refresh.json" = "ops.json"): string | null {
  const dir = join(homedir(), ".local/state/minsky/conductor");
  try {
    const uid = process.getuid?.();
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077) return null;
    const fd = openSync(
      join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.size > (name === "ops.json" ? 4096 : 8192) ||
        file.nlink !== 1 ||
        file.uid !== uid ||
        file.mode & 0o077
      )
        return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: missing or unsafe enrollment leaves all other loops alone.
    return null;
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
