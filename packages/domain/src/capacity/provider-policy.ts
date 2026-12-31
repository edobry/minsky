/**
 * Operator directions and route evidence are supplied independently by the host.
 * Neither the name of the client, the subscription payer nor a model alias tells
 * us who will run an assignment. No provider is contacted here.
 */
import { z } from "zod";

const id = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);
const provider = z.string().regex(/^[a-z][a-z0-9._-]*$/);
const time = z.int().nonnegative().max(8_640_000_000_000_000);
const route = z.strictObject({
  evidenceId: id,
  resourceId: id,
  payer: id,
  accountRef: id,
  subscriptionId: id,
  planId: id,
  modelId: id,
  provider,
  verifiedAt: time,
  validUntil: time,
});

const delegation = z.strictObject({
  client: id,
  attemptId: id,
  jobId: id,
  routes: z.array(route).readonly(),
});

const exception = z
  .strictObject({
    sourceRef: id,
    client: id,
    jobId: id,
    attemptId: id,
    resourceId: id,
    modelId: id,
    evidenceId: id,
    startsAt: time,
    validUntil: time,
  })
  .refine((e) => e.startsAt < e.validUntil);

const floor = z.strictObject({ resourceId: id, windowId: id, points: z.number().min(0).max(100) });
const floors = z.array(floor).readonly().optional();

const rule = z.discriminatedUnion("effect", [
  z.strictObject({ provider, effect: z.literal("allow"), floors }),
  z.strictObject({
    provider,
    effect: z.literal("stop"),
    floors,
    exceptions: z.array(exception).readonly().optional(),
  }),
]);

const policy = z.strictObject({
  authority: z.literal("operator"),
  sourceRef: id,
  revision: id,
  effectiveAt: time,
  validUntil: time,
  preferred: z.array(provider).readonly(),
  providers: z.array(rule).readonly(),
});

export type DelegationPolicy = z.infer<typeof policy>;
export type Delegation = z.infer<typeof delegation>;

export interface ProviderDirection {
  readonly exceptionRef?: string;
  readonly sourceRef: string;
  readonly revision: string;
  readonly provider: string;
  readonly client: string;
  readonly attemptId: string;
  readonly evidenceId: string;
  readonly validUntil: number;
}

export type ProviderHold =
  | "provider-policy-unverified"
  | "provider-binding-unverified"
  | "provider-allowance-unverified"
  | "provider-stopped"
  | "provider-not-allowed";

export type ProviderChoice =
  | { readonly kind: "independent" }
  | { readonly kind: "hold"; readonly reason: ProviderHold; readonly direction?: ProviderDirection }
  | {
      readonly kind: "allowed";
      readonly direction: ProviderDirection;
      readonly rank: number;
      readonly floors: readonly z.infer<typeof floor>[];
    };

interface Resource {
  readonly resourceId: string;
  readonly provider: string;
  readonly accountRef: string;
  readonly subscriptionId: string;
  readonly planId: string;
}

type Resolve = (resource: Resource, modelId: string) => ProviderChoice;
const noBinding: Resolve = () => ({ kind: "hold", reason: "provider-binding-unverified" });
const independent: Resolve = () => ({ kind: "independent" });

/** The host supplies operation for service calls. A chat cannot be relabelled
 * as a service while it still carries assignment or chat evidence. */
export function resolveDelegation(
  input: { assessedAt: number; delegationPolicy?: DelegationPolicy | null },
  job: { jobId: string; operation?: string; work?: unknown; delegation?: Delegation | null }
): Resolve {
  if (!("delegationPolicy" in input) && !("delegation" in job)) return independent;
  if (job.operation === "indexing" || job.operation === "embeddings") {
    return job.work || "delegation" in job ? noBinding : independent;
  }

  const now = input.assessedAt;
  const current = policy.safeParse(input.delegationPolicy).data;
  if (
    !current ||
    !time.safeParse(now).success ||
    current.effectiveAt > now ||
    now >= current.validUntil ||
    new Set(current.providers.map((r) => r.provider)).size !== current.providers.length ||
    new Set(current.preferred).size !== current.preferred.length
  )
    return () => ({ kind: "hold", reason: "provider-policy-unverified" });

  const assignment = delegation.safeParse(job.delegation).data;
  if (!assignment || assignment.jobId !== job.jobId) return noBinding;
  const { client, attemptId, routes } = assignment;
  return (resource, modelId) => {
    const matches = routes.filter(
      (r) => r.resourceId === resource.resourceId && r.modelId === modelId
    );
    const bound = matches[0];
    if (
      !bound ||
      matches.length !== 1 ||
      bound.payer !== resource.provider ||
      bound.accountRef !== resource.accountRef ||
      bound.subscriptionId !== resource.subscriptionId ||
      bound.planId !== resource.planId ||
      bound.verifiedAt > now ||
      now >= bound.validUntil
    )
      return noBinding(resource, modelId);
    let direction: ProviderDirection = {
      sourceRef: current.sourceRef,
      revision: current.revision,
      provider: bound.provider,
      client,
      attemptId,
      evidenceId: bound.evidenceId,
      validUntil: Math.min(current.validUntil, bound.validUntil),
    };
    const applicable = current.providers.find((r) => r.provider === bound.provider);
    if (!applicable) return { kind: "hold", reason: "provider-not-allowed", direction };
    if (applicable.effect === "stop") {
      const matches = (applicable.exceptions ?? []).filter(
        (e) =>
          e.client === client &&
          e.jobId === job.jobId &&
          e.attemptId === attemptId &&
          e.resourceId === bound.resourceId &&
          e.modelId === modelId &&
          e.evidenceId === bound.evidenceId &&
          e.validUntil > now
      );
      const permission = matches[0];
      if (!permission || matches.length > 1 || permission.startsAt > now) {
        const next = matches.map((e) => (e.startsAt > now ? e.startsAt : e.validUntil));
        return {
          kind: "hold",
          reason: "provider-stopped",
          direction: { ...direction, validUntil: Math.min(direction.validUntil, ...next) },
        };
      }
      direction = {
        ...direction,
        exceptionRef: permission.sourceRef,
        validUntil: Math.min(direction.validUntil, permission.validUntil),
      };
    }
    const index = current.preferred.indexOf(bound.provider);
    const limits = (applicable.floors ?? []).filter((f) => f.resourceId === resource.resourceId);
    if (new Set(limits.map((f) => f.windowId)).size !== limits.length)
      return { kind: "hold", reason: "provider-allowance-unverified", direction };
    return {
      kind: "allowed",
      direction,
      floors: limits,
      rank: index < 0 ? current.preferred.length : index,
    };
  };
}
