/**
 * Attach a timing estimate to the very assessment whose shared limits it describes.
 * Keep the native account id local to one collection, even across concurrent page reads.
 */
import type { signedInClaudeAccount } from "@minsky/domain/capacity/live";
import {
  assessProviderCapacity,
  type AssessmentDeps,
  type ProviderAssessment,
} from "@minsky/domain/capacity/provider-assessment";
import { parseRouteTiming, type RouteTiming } from "@minsky/shared/work-outlook";
import { readRouteTiming, type ConductorPace } from "./conductor-allowance-pace";

interface ClaudeOutlookSource {
  readonly account: () => ReturnType<typeof signedInClaudeAccount>;
  readonly pace: ConductorPace;
}

export type ClaudeAssessment = ProviderAssessment & { readonly outlook?: RouteTiming };

const CLAUDE = "claude";
// Match the private reading's notice budget. The client allows ten seconds for
// the entire response, including collection, so history cannot use its SQL limits here.
export const OUTLOOK_DEADLINE_MS = 1_000;

/**
 * A late result belongs only to the original assessment. Later polls can still return the
 * balance, but must wait for that client to close before starting another history lookup.
 */
export function oneClaudeHistoryRead(read: ConductorPace["history"]): ConductorPace["history"] {
  const active = new Set<string>();
  return async (provider, nativeId, at) => {
    const key = `${provider}/${nativeId}`;
    if (active.has(key)) return null;
    active.add(key);
    try {
      return await read(provider, nativeId, at);
    } finally {
      active.delete(key);
    }
  };
}

function sharedObservations(assessment: Extract<ProviderAssessment, { kind: "assessment" }>) {
  return assessment.observations.filter(
    ({ allowance }) => allowance.limitId === CLAUDE && allowance.scope === "all"
  );
}

/** Allowlist the optional timing output and tie every window to the balance being sent. */
export function projectClaudeTiming(assessment: ClaudeAssessment): RouteTiming | undefined {
  if (assessment.kind !== "assessment" || assessment.provider !== "anthropic") return undefined;
  const timing = parseRouteTiming(assessment.outlook);
  if (timing?.route !== CLAUDE || timing.assessedAt !== assessment.assessedAt) return undefined;

  const shared = sharedObservations(assessment);
  if (shared.length !== timing.windows.length) return undefined;
  for (const window of timing.windows) {
    if (window.scope === "model") return undefined;
    const row = shared.find(
      ({ allowance }) => allowance.durationMinutes === window.durationMinutes
    );
    if (!row || row.observedAt !== window.observedAt) return undefined;
    // Conflicting renewal evidence can leave an unknown window with no usable renewal.
    if (window.kind === "unknown" && window.resetAt === null) continue;
    if (row.resetAt !== window.resetAt) return undefined;
  }
  return timing;
}

export async function assessClaudeReading(
  deps: AssessmentDeps,
  source?: ClaudeOutlookSource
): Promise<ClaudeAssessment> {
  let nativeId: string | undefined;
  const assessment = await assessProviderCapacity(
    { provider: "anthropic", model: "fable" },
    {
      ...deps,
      collect: async (request) => {
        const snapshot = await deps.collect(request);
        if (snapshot.kind !== "unknown" && snapshot.provider === "anthropic") {
          nativeId = snapshot.accountRef;
        }
        return snapshot;
      },
    }
  );
  if (!source || !nativeId || assessment.kind !== "assessment") return assessment;

  const collectedId = nativeId;
  const binding = assessment.resets?.accountBinding;
  const observations = sharedObservations(assessment);
  if (binding === undefined || !observations.length) return assessment;

  const sameAccount = async () => {
    const current = await source.account();
    return current !== null && current.nativeId === collectedId && current.binding === binding;
  };
  let expired = false;
  const project = async () => {
    if (!(await sameAccount()) || expired) return assessment;
    const outlook = await readRouteTiming(
      { route: CLAUDE, nativeId: collectedId, assessedAt: assessment.assessedAt, observations },
      source.pace
    );
    // A late query can finish and release its client, but must not start a new sign-in check.
    if (expired || !(await sameAccount()) || !outlook) return assessment;
    return { ...assessment, outlook };
  };

  const deadline = Promise.withResolvers<ClaudeAssessment>();
  const timer = setTimeout(() => {
    expired = true;
    deadline.resolve(assessment);
  }, OUTLOOK_DEADLINE_MS);
  try {
    return await Promise.race([project(), deadline.promise]);
  } catch {
    // intentional-swallow: an identity read can fail with private paths. Keep the balance alone.
    return assessment;
  } finally {
    clearTimeout(timer);
  }
}
