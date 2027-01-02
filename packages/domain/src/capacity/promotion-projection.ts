/**
 * Calibration needs only the effective boost windows and sampler marks. Resolve the
 * private binding and record id here. Neither is part of the transferable data.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PromotionHistory } from "./promotion-store";
import {
  checkPromotionBinding,
  effectivePromotions,
  foldPromotions,
  inPromotionWindow,
  isolateObservations,
  promotionRecordSchema,
  type ObservationKey,
  type PromotionEntry,
} from "./promotions";
import { CACHE_SOURCES, keyRefusal } from "./snapshot-cache";

const instant = z.int().nonnegative().max(8_640_000_000_000_000);
const provider = promotionRecordSchema.shape.provider;
const markSchema = z
  .strictObject({
    provider,
    limitId: z.string(),
    scope: z.string(),
    durationMinutes: z.int().positive(),
    observedAt: instant,
  })
  .refine((m) =>
    CACHE_SOURCES.some((source) => keyRefusal(m.provider, source, m.limitId, m.scope) === null)
  );

const interval = z
  .strictObject({
    from: instant,
    to: instant,
    until: z.union([instant, z.literal(Number.MAX_SAFE_INTEGER)]),
  })
  .refine((m) => m.from < m.to && m.to <= m.until);
const windowSchema = z
  .strictObject({
    provider,
    from: instant,
    to: instant,
    markable: z.array(interval),
  })
  .refine((w) => w.from < w.to && w.markable.every((m) => m.from >= w.from && m.to <= w.to));

const evidence = z.strictObject({
  version: z.literal(1),
  windows: z.array(windowSchema),
  marks: z.array(markSchema),
});
const envelope = evidence.extend({ checksum: z.string().regex(/^[0-9a-f]{64}$/) });
export type PromotionProjection = z.infer<typeof envelope>;

// Only the public values affect output order and multiplicity, never account order.
function distinct<T>(items: readonly T[]): T[] {
  const byValue = new Map(items.map((item) => [JSON.stringify(item), item]));
  return [...byValue.keys()].sort().map((key) => byValue.get(key) as T);
}

// Detect an incomplete or changed payload. A checksum does not authenticate its publisher.
// Parse fields in schema order first, since JSON stores may reorder object properties.
function checksum(body: z.infer<typeof evidence>): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

function observation({ provider, limitId, scope, durationMinutes, observedAt }: ObservationKey) {
  return { provider, limitId, scope, durationMinutes, observedAt };
}

/** Check private history at both ingress points, including callers without a file store. */
export function validatePromotionHistory(history: PromotionHistory) {
  const entries = new Map<string, ReadonlyMap<string, PromotionEntry>>();
  for (const [binding, changes] of history.events) {
    checkPromotionBinding(binding);
    entries.set(binding, foldPromotions(changes, { verifyHistory: true }));
  }
  for (const mark of history.marks) {
    const record = entries.get(mark.binding)?.get(mark.recordId)?.record;
    if (record?.terms.kind !== "usage-boost" || record.provider !== mark.provider) {
      throw new Error("invalid promotion mark");
    }
    markSchema.parse(observation(mark));
  }
  return entries;
}

export function projectPromotions(history: PromotionHistory): PromotionProjection {
  const entries = validatePromotionHistory(history);
  const { windows, marks } = effectivePromotions(entries, history.marks);
  const body = evidence.parse({
    version: 1,
    windows: distinct(
      windows
        .filter((w) => w.from < w.to)
        .map(({ provider, from, to, markable }) => ({
          provider,
          from,
          to,
          // A backdated offer may have ended before it was entered. Keep its window
          // even if there was no instant at which a sample could be marked.
          markable: distinct(
            markable
              .map((m) => ({
                from: Math.max(from, m.from),
                to: Math.min(to, m.to),
                until: m.until,
              }))
              .filter((m) => m.from < m.to)
          ),
        }))
    ),
    marks: distinct(marks.map(observation)),
  });
  return { ...body, checksum: checksum(body) };
}

/** Fail closed. Only a complete, explicit snapshot can mean no exclusions. */
export function verifiedProjectionBody(input: unknown) {
  const parsed = envelope.safeParse(input);
  if (!parsed.success) throw new Error("invalid promotion projection");
  const { checksum: expected, ...body } = parsed.data;
  if (
    checksum(body) !== expected ||
    body.marks.some((m) => !body.windows.some((w) => inPromotionWindow(m, w)))
  ) {
    throw new Error("inconsistent promotion projection");
  }
  return body;
}

export function projectedIsolator(input: unknown): (row: ObservationKey) => boolean {
  return isolateObservations(verifiedProjectionBody(input));
}
