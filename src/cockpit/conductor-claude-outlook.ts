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

  const binding = assessment.resets?.accountBinding;
  const observations = sharedObservations(assessment);
  if (binding === undefined || !observations.length) return assessment;

  const sameAccount = async () => {
    const current = await source.account();
    return current !== null && current.nativeId === nativeId && current.binding === binding;
  };
  try {
    if (!(await sameAccount())) return assessment;
    const outlook = await readRouteTiming(
      { route: CLAUDE, nativeId, assessedAt: assessment.assessedAt, observations },
      source.pace
    );
    // Confirm the sign-in after the bounded query, including an unavailable history.
    return (await sameAccount()) && outlook ? { ...assessment, outlook } : assessment;
  } catch {
    // intentional-swallow: an identity read can fail with private paths. Keep the balance alone.
    return assessment;
  }
}
