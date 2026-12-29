import { UUID_RE } from "@minsky/shared/constants";
import { z } from "zod";

const id = z
  .string()
  .regex(UUID_RE)
  .refine((value) => value === value.toLowerCase());
const label = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.isWellFormed() && value === value.trim() && !/[\r\n\0\u2028\u2029]/u.test(value)
  );
const area = label.regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u);
// A reference identifies an opaque event. Only the host establishes who sent it.
const sourceId = z.uuidv4().lowercase();
const sourceRef = label.refine((value) => {
  const [kind, key, extra] = value.split(":", 3);
  return (
    (kind === "conductor" || kind === "event") &&
    extra === undefined &&
    sourceId.safeParse(key).success
  );
});
const instant = z.int().positive();
const endpoint = z.strictObject({
  area,
  app: label,
  chat: label,
  holder: id,
  since: z.iso.datetime(),
  tenure: z.int().positive(),
});

const principal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("service"), serviceId: label }),
  z.strictObject({ kind: z.literal("chat"), ...endpoint.shape }),
]);

export const lookup = z.strictObject({ requestId: id });
export const submission = lookup.extend({
  area,
  scope: label,
  sourceRef,
  body: z.string().refine((value) => value.isWellFormed() && value.trim().length > 0),
  expiresAtMs: instant,
});

export const grant = z.strictObject({
  projectId: id,
  principal,
  generation: label,
  revision: label,
  area,
  scope: label,
  actions: z.array(z.enum(["submit", "status"])).nonempty(),
  expiresAtMs: instant,
  maxBodyBytes: z.int().positive(),
});

export const appointment = z.strictObject({ revision: label, recipient: endpoint });
const attempt = appointment.extend({ attemptId: id });
const receipt = z.strictObject({ turnId: label, itemId: label });
const addressed = attempt.extend({ requestId: id, inReplyTo: receipt });
const base = lookup.extend({
  projectId: id,
  principal,
  scope: label,
  area,
  expiresAtMs: instant,
});

/** A waiting request has no transport address. An accepted turn need not contain an item. */
export const storedMessage = z.discriminatedUnion("delivery", [
  base.extend({ delivery: z.literal("waiting") }),
  base.extend({ delivery: z.enum(["reserved", "unconfirmed"]), attempt }),
  base.extend({ delivery: z.literal("accepted"), attempt: attempt.extend({ turnId: label }) }),
  base.extend({
    delivery: z.literal("inserted"),
    attempt: attempt.extend({ receipt }),
    acknowledgment: addressed.extend({ receipt }).optional(),
    reply: addressed.extend({ replyRef: id }).optional(),
  }),
]);

export type InterchatSubmission = z.infer<typeof submission>;
export type InterchatLookup = z.infer<typeof lookup>;
export type InterchatGrant = z.infer<typeof grant>;
export type InterchatAppointment = z.infer<typeof appointment>;
export type StoredMessage = z.infer<typeof storedMessage>;
type Receipt = z.infer<typeof receipt>;
type ObservedAttempt = z.infer<typeof attempt> & {
  currentness: "current" | "superseded" | "unknown";
  receipt?: Receipt;
};

export type InterchatResult =
  | { state: "unavailable" | "conflict" }
  | {
      state: "recorded";
      requestId: string;
      delivery: StoredMessage["delivery"] | "expired";
      attempt?: ObservedAttempt;
      acknowledgment?: Receipt;
      replyRef?: string;
    };

export interface InterchatPort {
  submit(request: InterchatSubmission): Promise<InterchatResult>;
  status(request: InterchatLookup): Promise<InterchatResult>;
}

/**
 * The protected writer rechecks the expected grant and deadline inside the transaction.
 * One project/request key admits only one sender and immutable payload. Only that sender
 * may observe a conflict. A foreign sender gets the same result as an unavailable store.
 */
export interface InterchatRepository {
  insertOrRead(
    input: InterchatSubmission,
    expected: InterchatGrant
  ): Promise<StoredMessage | "conflict" | undefined>;
  read(input: InterchatLookup, expected: InterchatGrant): Promise<StoredMessage | undefined>;
}

/** Host-owned checks are synchronous and local. Never build this binding from wire arguments. */
export interface InterchatHost {
  nowMs(): number;
  currentGrant(): InterchatGrant | undefined;
  currentOwner(projectId: string, area: string): InterchatAppointment | undefined;
  repository: InterchatRepository;
}
