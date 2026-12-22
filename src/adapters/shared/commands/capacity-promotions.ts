/**
 * Temporary usage boosts and expiring reset grants (mt#5692).
 *
 * CLI: `minsky observability capacity promotion` (change; preview unless `--execute`) and
 * `minsky observability capacity promotions` (readback). MCP: `capacity.promotion` (mutates) and
 * `capacity.promotions` (reads).
 *
 * Both serve only a caller whose local context this process can vouch for (the CLI, or MCP in a
 * stdio-only process), exactly like `capacity.assess`. Records are keyed by the derived account
 * binding token that `capacity assess` / `capacity recommend` report, so one signed-in account
 * never reads or changes another's. Input is structured only: every field is validated and there
 * is no free-text field. Nothing here reads a provider, a credential or a shared database; the
 * only write is the private local promotion history, and only with `execute`.
 *
 * @see packages/domain/src/capacity/promotions.ts
 * @see docs/conductor-promotions.md
 */
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { InferParams, SharedCommandRegistry } from "../command-registry";
import { defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import {
  createFilePromotionStore,
  type PromotionStore,
} from "@minsky/domain/capacity/promotion-store";
import {
  evaluatePromotions,
  foldPromotions,
  planPromotionChange,
  promotionChangeSchema,
  promotionInstant,
  promotionRecordSchema,
  type PromotionEvent,
  type PromotionPlan,
} from "@minsky/domain/capacity/promotions";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { resolveCallerTrust } from "./capacity";

export const CAPACITY_PROMOTION_COMMAND_ID = "capacity.promotion";
export const CAPACITY_PROMOTIONS_COMMAND_ID = "capacity.promotions";

type Env = Readonly<Record<string, string | undefined>>;

export interface PromotionCommandDeps {
  readonly env: () => Env;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly store: () => PromotionStore;
}

const binding = {
  schema: z.string().regex(/^[0-9a-f]{16}$/),
  description:
    "Derived account binding token of the signed-in account, copied from `capacity recommend` " +
    "(promotions.<account>.accountBinding) or `capacity assess --model fable` " +
    "(resets.accountBinding). Never the account identifier.",
  required: true,
} as const;

const nextRenewalAt = {
  schema: promotionInstant,
  description:
    "The natural weekly renewal currently ahead (epoch ms or ISO with offset), copied from a " +
    "capacity reading. Omitted = unknown, so no reset grant counts as currently confirmed.",
  required: false,
} as const;

const changeParams = {
  action: {
    schema: z.enum(["record", "confirm", "unconfirm", "withdraw"]),
    description:
      "record = add or update a promotion (a new version; history kept); confirm = what you saw " +
      "on this account; unconfirm / withdraw = reverse a confirmation or a record.",
    required: true,
  },
  accountBinding: binding,
  record: {
    schema: promotionRecordSchema,
    description:
      "For record: the structured promotion (JSON). See docs/conductor-promotions.md; unknown " +
      "facts are null, instants need an explicit offset, no free text is accepted.",
    required: false,
  },
  id: {
    schema: z.string().max(48),
    description: "For confirm / unconfirm / withdraw: the promotion id.",
    required: false,
  },
  confirmedAt: {
    schema: promotionInstant,
    description: "For confirm: when you saw it on this account (epoch ms or ISO with offset).",
    required: false,
  },
  availability: {
    schema: z.enum(["shown", "not-shown"]),
    description: "For confirm: whether this account showed the promotion.",
    required: false,
  },
  nextRenewalAt,
  execute: {
    schema: z.boolean(),
    description: "Apply the change. Without it the command only previews (dry run).",
    required: false,
  },
} as const;

const readParams = {
  accountBinding: binding,
  nextRenewalAt,
  at: {
    schema: promotionInstant,
    description: "Evaluate as of this instant instead of now (replay). Changes nothing.",
    required: false,
  },
  history: {
    schema: z.boolean(),
    description: "Include every recorded version, confirmation and withdrawal.",
    required: false,
  },
} as const;

type ChangeParams = InferParams<typeof changeParams>;

/** Normalizes an instant even when a caller bypassed the adapter's schema parsing. */
function instantOf(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null) return null;
  const parsed = promotionInstant.safeParse(value);
  return parsed.success ? parsed.data : "invalid";
}

const invalidInstant = (path: string) => ({
  kind: "invalid" as const,
  issues: [{ path, code: "invalid_instant" }],
});

function untrusted(now: number) {
  return {
    kind: "unknown" as const,
    reason: "untrusted-caller" as const,
    assessedAt: now,
    explanation:
      "Promotions are per signed-in account, so they are only served to a local CLI or a local " +
      "stdio MCP caller; this caller is not one.",
  };
}

const storeUnavailable = (now: number) => ({
  kind: "unknown" as const,
  reason: "store-unavailable" as const,
  assessedAt: now,
  explanation:
    "The local promotion history could not be read or written safely (it must be a private, " +
    "owner-only file in the conductor state directory). Nothing was changed.",
});

function changeOf(p: ChangeParams) {
  const raw =
    p.action === "record"
      ? { action: p.action, record: p.record }
      : p.action === "confirm"
        ? { action: p.action, id: p.id, confirmedAt: p.confirmedAt, availability: p.availability }
        : { action: p.action, id: p.id };
  return promotionChangeSchema.safeParse(raw);
}

function viewAfter(
  events: readonly PromotionEvent[],
  plan: PromotionPlan,
  now: number,
  renewal: number | null
) {
  const next =
    plan.kind === "apply"
      ? [...events, { seq: (events.at(-1)?.seq ?? 0) + 1, appliedAt: now, change: plan.change }]
      : events;
  return evaluatePromotions(foldPromotions(next), { now, nextRenewalAt: renewal });
}

const REVERSE: Readonly<Record<string, string>> = {
  confirm: "capacity promotion unconfirm (or confirm again with the earlier facts)",
  withdraw: "capacity promotion record with the same record restores it",
  unconfirm: "capacity promotion confirm with the earlier facts",
};

export async function changePromotion(
  p: ChangeParams,
  deps: PromotionCommandDeps,
  callerInterface: string | undefined
) {
  const now = deps.now();
  if (resolveCallerTrust(callerInterface, deps.transports(), deps.env()).kind !== "local") {
    return untrusted(now);
  }
  const parsed = changeOf(p);
  if (!parsed.success) {
    return {
      kind: "invalid" as const,
      // Paths and codes only: input values are never echoed back.
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })),
    };
  }
  const change = parsed.data;
  const renewal = instantOf(p.nextRenewalAt);
  if (renewal === "invalid") return invalidInstant("nextRenewalAt");
  try {
    const store = deps.store();
    if (p.execute !== true) {
      const events = await store.events(p.accountBinding);
      const plan = planPromotionChange(foldPromotions(events), change, now);
      return {
        kind: "preview" as const,
        accountBinding: p.accountBinding,
        plan,
        after: viewAfter(events, plan, now, renewal),
        next:
          plan.kind === "apply"
            ? "Nothing was written. Re-run with --execute to apply this change."
            : "Nothing to apply.",
      };
    }
    let before: readonly PromotionEvent[] = [];
    const plan = await store.apply(p.accountBinding, now, (events) => {
      before = events;
      const decided = planPromotionChange(foldPromotions(events), change, now);
      return { value: decided, change: decided.kind === "apply" ? decided.change : null };
    });
    return {
      kind: plan.kind === "apply" ? ("applied" as const) : ("not-applied" as const),
      accountBinding: p.accountBinding,
      plan,
      after: viewAfter(before, plan, now, renewal),
      reverse:
        plan.kind !== "apply"
          ? null
          : (REVERSE[plan.effect] ?? "capacity promotion withdraw (history keeps every version)"),
    };
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unknown
    return storeUnavailable(now);
  }
}

export async function readPromotions(
  p: InferParams<typeof readParams>,
  deps: PromotionCommandDeps,
  callerInterface: string | undefined
) {
  const now = deps.now();
  if (resolveCallerTrust(callerInterface, deps.transports(), deps.env()).kind !== "local") {
    return untrusted(now);
  }
  const at = instantOf(p.at);
  const renewal = instantOf(p.nextRenewalAt);
  if (at === "invalid") return invalidInstant("at");
  if (renewal === "invalid") return invalidInstant("nextRenewalAt");
  const asOf = at ?? now;
  let events: readonly PromotionEvent[];
  try {
    events = await deps.store().events(p.accountBinding);
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unknown
    return storeUnavailable(now);
  }
  // A replay sees only what had been entered by then.
  const known = events.filter((e) => e.appliedAt <= asOf);
  return {
    kind: "promotions" as const,
    accountBinding: p.accountBinding,
    assessedAt: asOf,
    promotions: evaluatePromotions(foldPromotions(known), {
      now: asOf,
      nextRenewalAt: renewal,
    }),
    ...(p.history === true ? { history: known } : {}),
  };
}

export const livePromotionDeps = (): PromotionCommandDeps => ({
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  now: () => Date.now(),
  store: () => createFilePromotionStore(defaultCapacityStateDir()),
});

export function registerCapacityPromotionCommands(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => PromotionCommandDeps = livePromotionDeps
): void {
  registry.registerCommand({
    id: CAPACITY_PROMOTION_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "promotion",
    description:
      "Record, confirm, unconfirm or withdraw a temporary usage boost or reset grant for the " +
      "signed-in account. Previews by default; --execute applies. Structured facts only; " +
      "announcements stay candidates. Advisory: redeems, spends and polls nothing. Local only.",
    requiresSetup: false,
    parameters: changeParams,
    async execute(params, context) {
      return changePromotion(params, buildDeps(), context.interface);
    },
  });
  registry.registerCommand({
    id: CAPACITY_PROMOTIONS_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "promotions",
    description:
      "Read back the signed-in account's promotions: status, expiry, confirmation, why any " +
      "uplift is excluded, and optionally the full history. Changes nothing. Local only.",
    requiresSetup: false,
    parameters: readParams,
    async execute(params, context) {
      return readPromotions(params, buildDeps(), context.interface);
    },
  });
}
