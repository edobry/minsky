import { createHash } from "node:crypto";
import { z } from "zod";
import type { StudyPermit, StudyServices, StudyView } from "./study-verifier";

// Deliberately a different recipe from any production data source. Integer
// microseconds preserve distinctions that passing timestamps through Date loses.
const instant = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const name = z.string().min(1);
const record = z
  .strictObject({
    id: name,
    projectId: name.nullable(),
    scope: z.enum(["project", "user", "cross_project"]),
    createdUs: instant,
    updatedUs: instant,
    supersededBy: name.nullable(),
    content: z.string(),
    index: z
      .strictObject({
        model: name,
        vector: z.array(z.number().finite()).min(1),
      })
      .nullable(),
    accessCount: instant,
    lastAccessedUs: instant.nullable(),
  })
  .refine((row) => row.createdUs <= row.updatedUs);

export type FixtureRecord = z.infer<typeof record>;
export interface FixtureSet {
  source: string;
  indexRevision: string;
  complete: boolean;
  rows: FixtureRecord[];
}

function fingerprint(rows: readonly FixtureRecord[]): string {
  // A versioned tuple gives a stable field order. Leave out only the two
  // access fields. A missing index is an explicit value, never a missing row.
  const ordered = rows.map((row) => [
    row.id,
    row.projectId,
    row.scope,
    row.createdUs,
    row.updatedUs,
    row.supersededBy,
    row.content,
    row.index && [row.index.model, row.index.vector],
  ]);
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

function compare(
  rows: readonly FixtureRecord[],
  pin: Readonly<StudyPermit>,
  creationTimes: ReadonlyMap<string, number>
) {
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return undefined;
  // Check the whole snapshot before trusting today's project or creation time.
  // Only independent proof of a later birth can exclude a changed row.
  for (const row of rows) {
    const original = creationTimes.get(row.id);
    if (original !== undefined && original !== row.createdUs) return undefined;
    if (row.createdUs >= pin.cutoffUs && original === row.createdUs) continue;
    if (row.updatedUs >= pin.cutoffUs) return undefined;
  }
  const inventory = rows.filter(
    (row) =>
      row.createdUs < pin.cutoffUs && (row.projectId === pin.project || row.projectId === null)
  );
  if (inventory.some((row) => Math.floor(row.updatedUs / 1000) > pin.latestMs)) return undefined;
  inventory.sort((a, b) => a.createdUs - b.createdUs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const eligible = inventory.filter(
    (row) => row.supersededBy === null && (row.projectId === pin.project || row.scope !== "project")
  );
  return [
    {
      inventory_matches: fingerprint(inventory) === pin.inventory,
      eligible_matches: fingerprint(eligible) === pin.eligible,
    },
  ];
}

/**
 * An isolated in-memory implementation, with no connection or access to the
 * ordinary memory service. Parsing makes one private deep copy at open. The
 * only operations on the view are a fixed comparison, rollback and release.
 */
export function fixtureReader(
  set: FixtureSet,
  originalCreationUs: ReadonlyMap<string, number> = new Map()
): Pick<StudyServices, "source" | "begin"> {
  // Supplied by the trusted controller, independently of the candidate rows.
  const creationTimes = new Map(originalCreationUs);
  const source = () => ({
    source: set.source,
    indexRevision: set.indexRevision,
    complete: set.complete,
  });
  return {
    source,
    async begin(pin, budget): Promise<StudyView> {
      const provenance = source();
      const parsed = z.array(record).safeParse(set.rows);
      let snapshot = parsed.success ? parsed.data : undefined;
      let rolledBack = false;
      let released = false;
      return {
        ...provenance,
        readOnly: true,
        isolation: "repeatable-read",
        async compare() {
          if (!snapshot || budget.signal.aborted) return undefined;
          return compare(snapshot, pin, creationTimes);
        },
        async rollback() {
          if (released || rolledBack) return false;
          snapshot = undefined;
          rolledBack = true;
          return true;
        },
        async release() {
          if (released) return false;
          snapshot = undefined;
          released = true;
          return rolledBack;
        },
      };
    },
  };
}
