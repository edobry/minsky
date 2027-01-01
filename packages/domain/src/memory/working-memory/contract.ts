import { z } from "zod";
import { APP } from "../../watch/supervisor-register";
import { TEXT_LIMIT } from "../../compact-note/after-compaction";

const id = z.uuid().refine((value) => value === value.toLowerCase());
const counter = z.int().positive();
const scope = z.strictObject({
  principalId: id,
  projectId: id,
  assignmentId: id,
  registerId: id,
  area: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u),
});
const owner = z.strictObject({
  holderId: id,
  holderApp: APP,
  tenure: counter,
  appointmentRevision: counter,
});

const change = { expectedRevision: counter };
const transfer = z.strictObject({ action: z.literal("transfer"), ...change });
const common = [
  z.strictObject({ action: z.literal("resume") }),
  z.strictObject({ action: z.literal("save"), expectedRevision: z.int().nonnegative() }),
  z.strictObject({ action: z.literal("retire"), ...change }),
] as const;

// A caller can select a verb and compare a revision, never select whose work to open.
export const request = z.discriminatedUnion("action", [...common, transfer]);
export const permission = z.strictObject({
  actor: z.literal("parent"),
  generation: id,
  scope,
  owner,
  expiresAtMs: counter,
  operation: z.discriminatedUnion("action", [...common, transfer.extend({ from: owner })]),
});
export type Permission = z.infer<typeof permission>;

const position = z.strictObject({
  taskId: z.string().regex(/^mt#[1-9][0-9]*$/u),
  taskRevision: counter,
  workspaceId: id,
  workspaceRevision: counter,
  instructionRevision: counter,
  verifiedThrough: id,
});

const source = z.strictObject({ id, version: counter });
const prose = z
  .string()
  .min(1)
  .max(TEXT_LIMIT)
  .refine((s) => s.isWellFormed() && s.trim() === s);
// A verified absence, like an authority reminder, must point to a versioned host
// source. A missing source or a caller's assertion cannot stand in for it.
const pointers = ["authority", "no-constraints", "no-decisions", "no-running-work"] as const;
const descriptions = ["goal", "constraint", "open", "observed", "next"] as const;
const fact = z.discriminatedUnion("kind", [
  source.extend({ kind: z.enum(descriptions), text: prose }),
  source.extend({ kind: z.literal("decision"), text: prose, reason: prose }),
  source.extend({ kind: z.enum(pointers) }),
]);
const reference = source.extend({ kind: z.enum([...descriptions, "decision", ...pointers]) });

// Every source contains at least its 36-byte ID in the final UTF-8 payload.
const maxSources = Math.floor(TEXT_LIMIT / 36);
export const evidence = z.strictObject({
  scope,
  owner,
  position,
  active: z.literal(true),
  complete: z.literal(true),
  visible: z.literal(true),
  facts: z.array(fact).nonempty().max(maxSources),
});
export type Evidence = z.infer<typeof evidence>;

const header = z.strictObject({ scope, owner, revision: counter, writtenAtMs: counter });
export const checkpoint = z.discriminatedUnion("state", [
  header.extend({
    state: z.literal("active"),
    position,
    references: z.array(reference).nonempty().max(maxSources),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  header.extend({ state: z.literal("retired") }),
]);
export type Checkpoint = z.infer<typeof checkpoint>;

/** Handed directly to the authenticated host while the sources are locked. */
export interface Brief {
  state: "resumed";
  revision: number;
  warning: string;
  position: Evidence["position"];
  facts: Evidence["facts"];
}

/** Only a receipt may leave the transaction. */
export type Result =
  | { state: "verify" }
  | { state: "saved" | "transferred" | "retired" | "resumed"; revision: number };

export interface Decision {
  result: Result;
  append?: Checkpoint;
}

/**
 * Lock the exact current appointment and assignment before reading the head, keep both
 * until commit. Resolve all permitted sources together on that same snapshot. Return a
 * decision only after commit and roll back on a failed freshness check or append.
 */
export interface Repository {
  run(
    permit: Permission,
    fresh: () => boolean,
    decide: (head: unknown, resolve: () => Promise<unknown>) => Promise<Decision>
  ): Promise<Result>;
}

/** Owned by one protected parent connection. No client-supplied identity or lookup key. */
export interface Host {
  nowMs(): number;
  current(): unknown;
  /**
   * Synchronously hand the whole brief to this bound parent before unlocking.
   * Return true only for completed delivery. Never queue work for a later recipient.
   */
  deliver(brief: Brief): boolean;
  repository: Repository;
}
