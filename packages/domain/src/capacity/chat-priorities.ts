import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { appointment, type InterchatAppointment } from "../mesh/interchat/contract";
import { APP, label, type Area } from "../watch/supervisor-register";
import {
  areaGroupsSchema,
  chatWeight,
  previewAreaGroups,
  splitAreaShare,
} from "./area-priority-policy";

const identity = z.uuid().lowercase();
const instant = z.int().nonnegative();
const subject = z.strictObject({
  area: label,
  app: APP,
  conversation: identity,
  binding: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("holder"),
      since: z.iso.datetime(),
      tenure: z.int().positive(),
      revision: label,
    }),
    z.strictObject({ kind: z.literal("direct"), reference: label }),
  ]),
});
const period = z.strictObject({ pool: label, plan: label, period: label, revision: label });
const exemption = z
  .strictObject({
    scope: label,
    evidence: label,
    effect: z.literal("exempt-from-pacing"),
    startsAt: instant,
    review: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("until-superseded") }),
      period.extend({ kind: z.literal("period"), expiresAt: instant }),
    ]),
  })
  .refine(({ startsAt, review }) => review.kind !== "period" || startsAt < review.expiresAt);
const direction = subject
  .extend({ weight: chatWeight.optional(), exemption: exemption.optional() })
  .refine((chat) => chat.weight !== undefined || chat.exemption !== undefined);

type Subject = z.infer<typeof subject>;
type Direction = z.infer<typeof direction>;

function checkedShares(weights: (number | undefined)[]) {
  try {
    return splitAreaShare(weights);
  } catch (error) {
    if (error instanceof RangeError || error instanceof z.ZodError) return null;
    throw error;
  }
}

export const policySchema = areaGroupsSchema
  .safeExtend({ version: z.literal(2), projectId: identity, chats: z.array(direction) })
  .refine(({ excluded, chats }) => {
    const blocked = new Set(excluded);
    const seen = new Set<string>();
    for (const chat of chats) {
      if (blocked.has(chat.area) || seen.has(chat.conversation)) return false;
      seen.add(chat.conversation);
    }
    return true;
  }, "Each chat needs a single unambiguous area")
  .refine(({ chats }) => {
    // Validate them together even if an exemption would hide a bad ratio today.
    const areas = Map.groupBy(chats, (chat) => chat.area);
    return [...areas.values()].every((group) => checkedShares(group.map((c) => c.weight)) !== null);
  }, "Cannot represent every positive chat share");

export type PriorityPolicy = z.infer<typeof policySchema>;

/** Supplied by the private host. No roster, verified assignment or meter comes from the edit. */
export interface PriorityEvidence {
  readonly projectId: string;
  readonly now: number;
  readonly register: Readonly<Record<string, Area>> | null;
  currentOwner(projectId: string, area: string): InterchatAppointment | undefined;
  readonly direct: readonly (Subject & {
    projectId: string;
    scope: string;
    verifiedAt: number;
    validUntil: number;
  })[];
  /** Revision changes at a refill or a material correction, not on each meter observation. */
  readonly periods: readonly (z.infer<typeof period> & {
    observedAt: number;
    validUntil: number;
    usable: boolean;
  })[];
}

function sameChat(a: Subject, b: Subject) {
  return (
    a.app === b.app &&
    a.area === b.area &&
    a.conversation === b.conversation &&
    equal(a.binding, b.binding)
  );
}

function verified(chat: Subject, facts: PriorityEvidence, scope?: string): boolean {
  const { now, projectId, register } = facts;
  const { area, app, binding, conversation } = chat;
  if (!register || !Object.hasOwn(register, area)) return false;
  const row = register[area];
  if (row?.phase !== "active") return false;
  const holder = binding.kind === "holder";
  for (const [key, other] of Object.entries(register)) {
    if (other.next?.id.toLowerCase() === conversation) return false;
    if ((!holder || key !== area) && other.holder?.toLowerCase() === conversation) return false;
  }
  if (binding.kind === "direct") {
    const matches = facts.direct.filter(
      (d) =>
        d.projectId === projectId &&
        d.conversation === conversation &&
        d.verifiedAt <= now &&
        now < d.validUntil
    );
    const [assignment] = matches;
    return (
      matches.length === 1 &&
      !!assignment &&
      sameChat(chat, assignment) &&
      (scope === undefined || assignment.scope === scope)
    );
  }
  if (
    row.holder !== conversation ||
    row.app !== app ||
    row.since !== binding.since ||
    !(Date.parse(binding.since) <= now)
  )
    return false;
  const current = appointment.safeParse(facts.currentOwner(projectId, area));
  if (!current.success) return false;
  const { revision, recipient } = current.data;
  return (
    recipient.area === area &&
    recipient.app === app &&
    recipient.holder === conversation &&
    recipient.since === binding.since &&
    recipient.tenure === binding.tenure &&
    revision === binding.revision
  );
}

function exemptionState(chat: Direction, facts: PriorityEvidence, confirmed: boolean) {
  const rule = chat.exemption;
  if (!rule) return "none";
  if (!confirmed) return "unverified";
  const { now } = facts;
  const { review } = rule;
  if (review.kind === "period") {
    if (now >= review.expiresAt) return "expired";
    const records = facts.periods.filter((p) => p.pool === review.pool);
    const [p] = records;
    if (records.length !== 1 || !p || !(p.observedAt <= now && now < p.validUntil)) {
      return "unverified";
    }
    if (
      p.plan !== review.plan ||
      p.period !== review.period ||
      p.revision !== review.revision ||
      !p.usable
    )
      return "review";
  }
  return now < rule.startsAt ? "pending" : "effective";
}

function checked(input: PriorityPolicy, facts: PriorityEvidence) {
  const policy = policySchema.parse(input);
  if (policy.projectId !== facts.projectId || !instant.safeParse(facts.now).success) {
    throw new RangeError("Unverified project or time");
  }
  return policy;
}

/** Fractions illustrate contention between the listed, verified ordinary chats in each
 * area. Do not treat them as eligible demand, an allocation or an additional grant. */
export function previewPolicy(input: PriorityPolicy, facts: PriorityEvidence) {
  const policy = checked(input, facts);
  const { groups, excluded } = policy;
  const grouped = previewAreaGroups({ groups, excluded }, Object.keys(facts.register ?? {}));
  const chats = policy.chats.map(
    (
      chat
    ): {
      conversation: string;
      verified: boolean;
      exemption: ReturnType<typeof exemptionState>;
      fraction: number | null;
    } => {
      const confirmed = verified(chat, facts, chat.exemption?.scope);
      return {
        conversation: chat.conversation,
        verified: confirmed,
        exemption: exemptionState(chat, facts, confirmed),
        fraction: null,
      };
    }
  );
  const competing = policy.chats.flatMap((chat, index) => {
    const row = chats[index];
    return row?.verified && row.exemption !== "effective" ? [{ chat, row }] : [];
  });
  for (const area of Map.groupBy(competing, (entry) => entry.chat.area).values()) {
    const shares = splitAreaShare(area.map(({ chat }) => chat.weight));
    area.forEach(({ row }, i) => {
      row.fraction = shares[i] ?? null;
    });
  }
  return { ...grouped, ranked: facts.register ? grouped.ranked : null, chats };
}

export function canProposePolicy(
  prior: PriorityPolicy,
  next: PriorityPolicy,
  facts: PriorityEvidence
): boolean {
  if (next.projectId !== facts.projectId || prior.projectId !== facts.projectId) return false;
  const areas = (p: PriorityPolicy) => [...p.groups.flatMap((g) => g.areas), ...p.excluded];
  const allowed = new Set([...areas(prior), ...Object.keys(facts.register ?? {})]);
  if (areas(next).some((name) => !allowed.has(name))) return false;
  return next.chats.every((chat) => {
    if (prior.chats.some((c) => equal(c, chat))) return true;
    if (!verified(chat, facts, chat.exemption?.scope)) return false;
    const state = exemptionState(chat, facts, true);
    return state === "none" || state === "effective" || state === "pending";
  });
}

/** A request is evidence of a single, already scoped assignment. The requester need
 * only have been active when asking. Its preference never transfers to the helper. */
interface SupportRequest {
  readonly reference: string;
  readonly projectId: string;
  readonly requester: Subject & { readonly active: boolean };
  readonly helper: Subject;
  readonly scope: string;
  readonly priorPause: string;
  readonly returned: string | null;
}

export interface WorkOffer extends Subject {
  readonly projectId: string;
  readonly scope: string;
  readonly eligibility: "eligible" | "held" | "unknown";
  readonly support?: SupportRequest;
}

function supportStatus(work: WorkOffer, facts: PriorityEvidence) {
  const request = work.support;
  if (!request) return undefined;
  const scoped =
    request.projectId === facts.projectId &&
    work.projectId === facts.projectId &&
    request.requester.active &&
    request.requester.conversation !== work.conversation &&
    request.scope === work.scope &&
    request.returned === null &&
    label.safeParse(request.reference).success &&
    label.safeParse(request.priorPause).success &&
    label.safeParse(work.scope).success &&
    sameChat(request.helper, work);
  return { state: scoped ? "scoped" : "paused", priorPause: request.priorPause } as const;
}

/** Classify the actual work. The independent eligibility decision and all incurred usage
 * remain with admission and provider accounting, including after a scoped return. */
export function assessWork(input: PriorityPolicy, facts: PriorityEvidence, work: WorkOffer) {
  return classify(checked(input, facts), facts, work);
}

function classify(policy: PriorityPolicy, facts: PriorityEvidence, work: WorkOffer) {
  const support = supportStatus(work, facts);
  const paused = support?.state === "paused";
  const direction =
    !paused && work.projectId === facts.projectId
      ? policy.chats.find((chat) => sameChat(chat, work))
      : undefined;
  const matched = direction && verified(direction, facts, work.scope) ? direction : undefined;
  const exempt =
    matched?.exemption?.scope === work.scope &&
    exemptionState(matched, facts, true) === "effective";
  return {
    eligibility: paused ? "held" : work.eligibility,
    pacing: exempt ? "exempt" : "paced",
    weight: exempt ? null : (matched?.weight ?? null),
    ...(support && { support }),
  } as const;
}

/** Return every offer for provider accounting, separately from the split of future
 * work. Repeated offers to a conversation cannot increase its area's allocation. */
export function previewWorkShares(
  input: PriorityPolicy,
  facts: PriorityEvidence,
  offers: readonly WorkOffer[]
) {
  const policy = checked(input, facts);
  const excluded = new Set(policy.excluded);
  const rows = offers.map((offer) => ({
    offer,
    ...classify(policy, facts, offer),
    verified: offer.projectId === facts.projectId && verified(offer, facts, offer.scope),
  }));
  const ordinary = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (
      row.verified &&
      row.eligibility === "eligible" &&
      row.pacing === "paced" &&
      !excluded.has(row.offer.area)
    ) {
      ordinary.set(row.offer.conversation, row);
    }
  }
  const chats = [...ordinary.values()].sort(
    (a, b) =>
      a.offer.area.localeCompare(b.offer.area) ||
      a.offer.conversation.localeCompare(b.offer.conversation)
  );
  const shares: { area: string; conversation: string; fraction: number }[] = [];
  const issues: { area: string; reason: "unrepresentable-share" }[] = [];
  for (const [area, group] of Map.groupBy(chats, (row) => row.offer.area)) {
    // A newly eligible, unweighted chat can change the denominator after a valid save.
    // Preserve the whole area's demand rather than award a share to only some peers.
    const fractions = checkedShares(group.map((row) => row.weight ?? undefined));
    if (fractions === null) {
      issues.push({ area, reason: "unrepresentable-share" });
      continue;
    }
    for (const [i, row] of group.entries()) {
      const fraction = fractions[i];
      if (fraction === undefined) throw new RangeError("Missing chat share");
      shares.push({ area, conversation: row.offer.conversation, fraction });
    }
  }
  return { rows, shares, issues };
}
