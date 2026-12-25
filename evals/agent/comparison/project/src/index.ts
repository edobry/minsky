import { sweep, type Entry } from "./sweep";

const entries = new Map<string, Entry>();

/** Keep VALUE's key for TTL milliseconds. */
export function put(key: string, ttl: number, now: number = Date.now()): void {
  entries.set(key, { key, expiresAt: now + ttl });
}

export function has(key: string): boolean {
  return entries.has(key);
}

/** Called on a timer by the host: drops what has expired. */
export function tick(now: number = Date.now()): number {
  return sweep(entries, now);
}
