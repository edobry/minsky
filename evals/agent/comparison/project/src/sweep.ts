import { log } from "./logger";

export interface Entry {
  key: string;
  expiresAt: number;
}

/** Remove the entries that have expired. Returns how many were removed. */
export function sweep(entries: Map<string, Entry>, now: number): number {
  const expired = [...entries.values()].filter((entry) => entry.expiresAt <= now);
  if (expired.length > 0) {
    log.info("sweep started");
    for (const entry of expired) entries.delete(entry.key);
  }
  return expired.length;
}
