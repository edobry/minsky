import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { buildCalibrationReport } from "./calibration-job";
import { projectedIsolator, type PromotionProjection } from "./promotion-projection";

const tokenSchema = z.strictObject({
  quotaRevision: z.int().nonnegative(),
  promotionRevision: z.int().nonnegative(),
  cutoffMs: z.int().nonnegative().max(8_640_000_000_000_000),
});
type Token = z.infer<typeof tokenSchema>;

const envelope = z.strictObject({
  token: tokenSchema,
  projection: z.custom<PromotionProjection>((value) => {
    try {
      projectedIsolator(value);
      return true;
    } catch {
      // intentional-swallow: reject the entire projection without revealing private inputs.
      return false;
    }
  }),
});

type Publication = z.infer<typeof envelope>;
export interface PublishedCalibration {
  readonly token: Token;
  readonly checksum: string;
  readonly report: Awaited<ReturnType<typeof buildCalibrationReport>>;
}

const confirmedPromotion = z.strictObject({
  status: z.literal("ready"),
  promotionRevision: tokenSchema.shape.promotionRevision,
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
});

interface CalibrationState {
  readonly current: Token;
  /** Independently stored proof from the private history owner. Never use the candidate. */
  readonly promotion:
    | { status: "pending"; promotionRevision: number }
    | z.infer<typeof confirmedPromotion>;
  /** Only null means the publisher has never written a projection. */
  readonly publication: unknown;
}
export interface CalibrationSnapshot extends CalibrationState {
  readonly batches: AsyncIterable<readonly unknown[]>;
}

const PUBLISHED = "published";
const UNAVAILABLE = "unavailable";
const STALE = "stale";
const CONFLICT = "conflict";
const UNCHANGED = "unchanged";

export type CalibrationWrite =
  | { status: typeof PUBLISHED; publication: Publication }
  | { status: typeof PUBLISHED; aggregate: PublishedCalibration }
  | { status: typeof UNAVAILABLE | typeof STALE | typeof CONFLICT | typeof UNCHANGED };

/** See docs/capacity-calibration-publication.md for writer and isolation requirements. */
export interface CalibrationBoundary {
  /** Keep the same snapshot open until the consumer has exhausted its cursor. */
  read<T>(consume: (view: CalibrationSnapshot) => Promise<T>): Promise<T>;
  /** Lock the source token before reading state and keep it locked through the write. */
  commit(
    decide: (state: CalibrationState & { latest?: PublishedCalibration }) => CalibrationWrite
  ): Promise<CalibrationWrite["status"]>;
}

function confirmedChecksum(state: CalibrationState) {
  const receipt = confirmedPromotion.safeParse(state.promotion).data;
  if (receipt && receipt.promotionRevision === state.current.promotionRevision) {
    return receipt.checksum;
  }
}

function parsePublication(value: unknown): Publication | undefined {
  try {
    // Detach the payload before validating it. The producer can mutate its input while
    // waiting for the write lock, and the evaluator may suspend between batches.
    return envelope.safeParse(structuredClone(value)).data;
  } catch {
    // intentional-swallow: a value that cannot cross the boundary is unavailable.
    return undefined;
  }
}

function regresses(next: Token, previous: Token) {
  return (
    next.quotaRevision < previous.quotaRevision ||
    next.promotionRevision < previous.promotionRevision ||
    next.cutoffMs < previous.cutoffMs
  );
}

// A retained aggregate is independent evidence of a previously committed projection.
// Even a newer quota revision cannot change the meaning of an existing promotion revision.
function checkPrior(
  publication: Publication | undefined,
  latest?: PublishedCalibration
): typeof UNAVAILABLE | typeof STALE | typeof CONFLICT | undefined {
  if (latest === undefined) return;
  if (
    !publication ||
    !tokenSchema.safeParse(latest?.token).success ||
    !z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .safeParse(latest.checksum).success
  ) {
    return UNAVAILABLE;
  }
  if (regresses(publication.token, latest.token)) return STALE;
  if (
    publication.token.promotionRevision === latest.token.promotionRevision &&
    publication.projection.checksum !== latest.checksum
  ) {
    return CONFLICT;
  }
}

export async function publishProjection(db: CalibrationBoundary, input: unknown) {
  const next = parsePublication(input);
  if (!next) return UNAVAILABLE;
  return db.commit((state) => {
    const { current, publication, latest } = state;
    if (!tokenSchema.safeParse(current).success) return { status: UNAVAILABLE };
    if (!isDeepStrictEqual(current, next.token)) return { status: STALE };
    const checksum = confirmedChecksum(state);
    if (!checksum) return { status: UNAVAILABLE };
    if (checksum !== next.projection.checksum) return { status: CONFLICT };
    const prior = parsePublication(publication);
    if (!prior && publication !== null) return { status: UNAVAILABLE };
    const refusal = checkPrior(prior, latest);
    if (refusal) return { status: refusal };
    if (prior) {
      if (regresses(next.token, prior.token)) return { status: STALE };
      if (prior.token.promotionRevision === next.token.promotionRevision) {
        if (prior.projection.checksum !== next.projection.checksum) return { status: CONFLICT };
        if (isDeepStrictEqual(prior.token, next.token)) return { status: UNCHANGED };
      }
    }
    return { status: PUBLISHED, publication: next };
  });
}

function matchingPublication(state: CalibrationState, cutoffMs: number) {
  const publication = parsePublication(state.publication);
  if (
    publication &&
    publication.token.cutoffMs === cutoffMs &&
    isDeepStrictEqual(publication.token, state.current)
  ) {
    const checksum = confirmedChecksum(state);
    if (!checksum) return undefined;
    return checksum === publication.projection.checksum ? publication : CONFLICT;
  }
}

export async function publishCalibration(db: CalibrationBoundary, cutoffMs: number) {
  const aggregate = await db.read(async (view) => {
    const publication = matchingPublication(view, cutoffMs);
    if (!publication || publication === CONFLICT) return publication;
    const { token, projection } = publication;
    const report = await buildCalibrationReport(view.batches, cutoffMs, {
      readProjection: async () => projection,
    });
    if (report.promotional?.status !== "applied") return undefined;
    return { token, checksum: projection.checksum, report };
  });
  if (!aggregate) return UNAVAILABLE;
  if (aggregate === CONFLICT) return CONFLICT;

  return db.commit((state) => {
    const current = matchingPublication(state, cutoffMs);
    if (
      !current ||
      current === CONFLICT ||
      !isDeepStrictEqual(current.token, aggregate.token) ||
      current.projection.checksum !== aggregate.checksum
    ) {
      return { status: STALE };
    }
    const prior = state.latest;
    const refusal = checkPrior(current, prior);
    if (refusal) return { status: refusal };
    if (prior && isDeepStrictEqual(prior.token, aggregate.token)) {
      return { status: isDeepStrictEqual(prior, aggregate) ? UNCHANGED : CONFLICT };
    }
    return { status: PUBLISHED, aggregate };
  });
}
