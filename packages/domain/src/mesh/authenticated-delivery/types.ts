import { UUID_RE } from "@minsky/shared/constants";
import { z } from "zod";

export const identifier = z
  .string()
  .regex(UUID_RE)
  .refine((s) => s === s.toLowerCase());
export const label = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s && !/[\r\n\0]/u.test(s));
export const tenure = z.int().positive();
const endpoint = z.strictObject({
  chat: label,
  holder: identifier,
  since: z.iso.datetime(),
  tenure,
});

/** Incarnations of both holders are part of the address, even if a chat later returns. */
export const bindingSchema = z.strictObject({
  projectId: identifier,
  requestId: identifier,
  attemptId: identifier,
  sender: endpoint,
  recipient: endpoint,
  scope: label,
  revision: label,
  expiresAtMs: z.int().positive(),
});
export type Binding = z.infer<typeof bindingSchema>;

export const COUNTER = "display-counter.v1";
export const originalSchema = z.strictObject({
  binding: bindingSchema,
  body: z.string().refine((s) => s.trim().length > 0 && s.isWellFormed()),
  presentation: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("full") }),
    z.strictObject({ kind: z.literal(COUNTER), samples: z.array(z.int().nonnegative()).min(1) }),
  ]),
});
export type Original = z.infer<typeof originalSchema>;

export const receiptSchema = z.strictObject({ turnId: label, itemId: label });
export type Receipt = z.infer<typeof receiptSchema>;

export const updateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("accepted"), turnId: label }),
  z.strictObject({ state: z.literal("inserted"), receipt: receiptSchema }),
]);
export type Update = z.infer<typeof updateSchema>;
export type Evidence = { state: "reserved" } | Update;

export type RecordState = { original: Original; evidence: Evidence };

/** Keep the policy held until the write settles. Recheck before the store votes to commit. */
export interface EvidenceGuard {
  fresh(): boolean;
  commit(write: (fresh: () => boolean) => Promise<boolean>): Promise<boolean>;
}

/** Each transition compares the complete prior state. A missing or uncertain result never sends. */
export interface Archive {
  reserve(original: Original): Promise<boolean>;
  read(binding: Binding): Promise<RecordState | undefined>;
  advance(previous: RecordState, next: Update, guard: EvidenceGuard): Promise<boolean>;
}
