/**
 * Find tables and enums that no schema list names (mt#3509). It works on what a
 * module exports, not on file names, so a schema file may be called anything.
 */
import { is } from "drizzle-orm";
import { isPgEnum, PgTable } from "drizzle-orm/pg-core";

export interface LoadedModule {
  path: string;
  exports: Record<string, unknown>;
}

const definitions = (module: LoadedModule) =>
  Object.entries(module.exports).filter(([, value]) => is(value, PgTable) || isPgEnum(value));

/** `path: export` for each definition in `candidates` that no module in `listed` exports. */
export function findUnlistedDefinitions(
  listed: readonly LoadedModule[],
  candidates: readonly LoadedModule[]
): string[] {
  const known = new Set(listed.flatMap((m) => definitions(m).map(([, value]) => value)));
  return candidates.flatMap((module) =>
    definitions(module)
      .filter(([, value]) => !known.has(value))
      .map(([name]) => `${module.path}: ${name}`)
  );
}
