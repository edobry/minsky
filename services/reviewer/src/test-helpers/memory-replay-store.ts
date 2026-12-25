import type { ReplayStore } from "../missed-faults-scoring";

/** A replay folder in memory. */
export function memoryStore(files: Record<string, string> = {}): ReplayStore {
  const byName = new Map(Object.entries(files));
  return {
    read: (name) => byName.get(name) ?? null,
    write: (name, text) => void byName.set(name, text),
    list: () => [...byName.keys()],
  };
}
