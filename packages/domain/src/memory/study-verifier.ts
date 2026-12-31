import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const identifier = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);
const tick = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

const registration = z
  .strictObject({
    study: identifier,
    permit: identifier,
    owner: identifier,
    project: identifier,
    source: identifier,
    indexRevision: identifier,
    recipe: z.literal("memory-fixture-v1"),
    cutoffUs: tick.positive(),
    latestMs: tick,
    inventory: digest,
    eligible: digest,
    issuedMs: tick,
    expiresMs: tick,
    limitMs: tick.positive(),
  })
  .refine(
    (p) =>
      p.issuedMs < p.expiresMs &&
      p.cutoffUs <= p.issuedMs * 1000 &&
      p.latestMs <= Math.floor(p.cutoffUs / 1000)
  );

export type StudyPermit = z.infer<typeof registration>;
type Binding = Readonly<StudyPermit>;
type Provenance = Pick<Binding, "source" | "indexRevision"> & { complete: boolean };
type Budget = { signal: AbortSignal; deadlineMs: number };

export interface StudyView extends Provenance {
  readOnly: boolean;
  isolation: string;
  compare(): Promise<unknown>;
  rollback(): Promise<boolean>;
  release(): Promise<boolean>;
}

/**
 * Provided only by the trusted controller. Neither the owner nor the authority
 * can be derived from the tool parameters, client name or forwarded metadata.
 * claim must durably consume the exact approved operation before resolving.
 * begin owns any partially acquired resources until it returns a view. It must
 * enforce the deadline itself and cancel the underlying work on abort.
 */
export interface StudyServices {
  now(): number;
  arm(delayMs: number, cancel: () => void): () => void;
  authority(): { caller: string; registered: StudyPermit } | undefined;
  source(): Provenance;
  claim(binding: Binding): Promise<"claimed" | "used" | "uncertain">;
  begin(binding: Binding, budget: Budget): Promise<StudyView>;
}

const result = z.tuple([
  z.strictObject({
    inventory_matches: z.boolean(),
    eligible_matches: z.boolean(),
  }),
]);
const unknown = { outcome: "inconclusive" } as const;
export type StudyVerdict = z.infer<typeof result>[0] | typeof unknown;

interface Observation {
  phase: "refused" | "claiming" | "claimed" | "opening" | "comparing" | "compared";
  rollback: boolean | null;
  release: boolean | null;
  verdict: StudyVerdict;
}

function refused(): Observation {
  return { phase: "refused", rollback: null, release: null, verdict: unknown };
}

function matches(source: Provenance, binding: Binding): boolean {
  return (
    source.complete === true &&
    source.source === binding.source &&
    source.indexRevision === binding.indexRevision
  );
}

async function receipt(operation: () => Promise<boolean>): Promise<boolean> {
  try {
    return (await operation()) === true;
  } catch {
    // intentional-swallow: exceptions can contain row data. Only the receipt is retained.
    return false;
  }
}

async function observe(
  binding: Binding,
  services: StudyServices,
  budget: Budget,
  valid: () => boolean,
  report: Observation
): Promise<Observation> {
  if (!valid()) return report;
  report.phase = "claiming";
  const spent = await services.claim(binding);
  if (spent !== "claimed") {
    if (spent === "used") report.phase = "refused";
    return report;
  }
  report.phase = "claimed";
  if (!valid()) return report;
  report.phase = "opening";
  const view = await services.begin(binding, budget);
  let rows: unknown;
  try {
    if (
      view.readOnly !== true ||
      view.isolation !== "repeatable-read" ||
      !matches(view, binding) ||
      !valid()
    )
      return report;
    report.phase = "comparing";
    rows = await view.compare();
    report.phase = "compared";
  } finally {
    report.rollback = await receipt(() => view.rollback());
    report.release = await receipt(() => view.release());
  }
  if (report.rollback && report.release && matches(view, binding) && valid()) {
    const pair = result.safeParse(rows);
    if (pair.success) report.verdict = pair.data[0];
  }
  return report;
}

/**
 * Bind one independent expectation before accepting any request. The two
 * verdicts attest only to surviving inputs, never to complete history.
 */
export function createStudyVerifier(expected: StudyPermit, services: StudyServices) {
  const parsed = registration.safeParse(expected);
  const binding = parsed.success ? Object.freeze(parsed.data) : undefined;
  let attempted = false;

  return async (disconnected?: AbortSignal): Promise<Observation> => {
    const report = refused();
    if (!binding || disconnected?.aborted || attempted) return report;
    const abort = new AbortController();
    const expired = Promise.withResolvers<Observation>();
    function stop() {
      if (abort.signal.aborted) return;
      expired.resolve({ ...report, verdict: unknown });
      abort.abort();
    }
    let disarm: (() => void) | undefined;
    let completed = report;
    let valid: () => boolean = () => false;
    try {
      const initial = services.now();
      const deadlineMs = Math.min(initial + binding.limitMs, binding.expiresMs);
      let previous = initial;
      valid = () => {
        // A late result may finish cleanup after the controller has retired its services.
        if (abort.signal.aborted || disconnected?.aborted) return false;
        // Source and authority checks may themselves take time. Sample the clock last.
        const source = services.source();
        const auth = services.authority();
        const now = services.now();
        if (
          !Number.isSafeInteger(previous) ||
          !Number.isSafeInteger(now) ||
          now < previous ||
          now < binding.issuedMs ||
          now >= deadlineMs
        )
          return false;
        previous = now;
        return (
          auth?.caller === binding.owner &&
          isDeepStrictEqual(auth.registered, binding) &&
          matches(source, binding) &&
          !disconnected?.aborted &&
          !abort.signal.aborted
        );
      };
      if (!valid()) return report;
      // Latch before the first await. The independent spend covers other
      // processes, restarts, and the loss of a successful reply.
      attempted = true;
      disconnected?.addEventListener("abort", stop, { once: true });
      disarm = services.arm(deadlineMs - previous, stop);
      const budget = { deadlineMs, signal: abort.signal };
      // On timeout the caller gets a copy with unknown cleanup. The owner
      // still rolls back and releases any view returned after cancellation.
      const pending = observe(binding, services, budget, valid, report);
      completed = await Promise.race([pending, expired.promise]);
    } catch {
      // intentional-swallow: never expose an authority, data source or reader error.
      completed = { ...report, verdict: unknown };
    }
    try {
      disconnected?.removeEventListener("abort", stop);
      disarm?.();
      if (completed.verdict !== unknown && !valid()) return { ...completed, verdict: unknown };
    } catch {
      // intentional-swallow: cleanup and final authorization must both be confirmed.
      return { ...completed, verdict: unknown };
    }
    return abort.signal.aborted ? { ...completed, verdict: unknown } : completed;
  };
}
