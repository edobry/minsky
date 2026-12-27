/**
 * The unused limit resets of the signed-in Claude account, read from its usage page.
 *
 * CLI: `minsky observability capacity reset-offers`. MCP: `capacity.reset-offers`.
 *
 * With `pageText` (the visible text of the usage page, exactly as a browser tool returned it) the
 * command reads the part "Limit resets" out of it, stores the reading and returns it. With
 * `failure` it stores that the page could not be read. With neither it only reports what is
 * stored. It opens no page and presses nothing: it is handed text, and it keeps and returns
 * nothing of that text except the reading.
 *
 * Serves only a caller whose local context this process can vouch for (the CLI, or MCP in a
 * stdio-only process), exactly like `capacity.assess`. The reading is stored under the account
 * signed in to Claude Code on this machine; nothing proves that the browser the text came from
 * was signed in to the same account.
 *
 * @see packages/domain/src/capacity/reset-offer-reading.ts
 * @see docs/conductor-capacity.md
 */
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { InferParams, SharedCommandRegistry } from "../command-registry";
import { defaultCapacityStateDir, signedInClaudeBinding } from "@minsky/domain/capacity/live";
import {
  MAX_PAGE_CHARS,
  READ_AT_SKEW_MS,
  USAGE_PAGE_SOURCE,
  USAGE_PAGE_URL,
  readResetOffers,
  reportResetOffers,
  type ResetOfferReading,
} from "@minsky/domain/capacity/reset-offer-reading";
import {
  createFileResetOfferStore,
  type ResetOfferStore,
} from "@minsky/domain/capacity/reset-offer-reading-store";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { resolveCallerTrust } from "./capacity";

export const CAPACITY_RESET_OFFERS_COMMAND_ID = "capacity.reset-offers";

type Env = Readonly<Record<string, string | undefined>>;

export interface ResetOffersCommandDeps {
  readonly env: () => Env;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly store: () => ResetOfferStore;
  /** The derived binding of the account signed in to Claude Code, or null when unnamed. */
  readonly signedInBinding: () => Promise<string | null>;
}

const params = {
  pageText: {
    schema: z.string().max(MAX_PAGE_CHARS),
    description:
      `The visible text of ${USAGE_PAGE_URL}, exactly as a browser tool returned it from a ` +
      "signed-in browser: not typed, shortened or summarized. Read the page only; press nothing " +
      "on it. Only the part under the heading that lists limit resets is used, and none of the " +
      "text is kept.",
    required: false,
  },
  failure: {
    schema: z.enum(["unreachable", "signed-out"]),
    description:
      "Instead of pageText, when the page could not be read: stores that the offers are unknown " +
      "and why. The earlier reading stays reported with its age.",
    required: false,
  },
  readAt: {
    schema: z.number().int().positive(),
    description: "When the text was read (epoch ms). Default: now. A later time is refused.",
    required: false,
  },
  dryRun: {
    schema: z.boolean(),
    description: "Read the text and show what would be stored, without storing it.",
    required: false,
  },
} as const;

type UnknownReason =
  | "untrusted-caller"
  | "invalid-request"
  | "account-not-verified"
  | "store-unavailable";

const UNKNOWN_TEXT: Readonly<Record<UnknownReason, string>> = {
  "untrusted-caller":
    "Reset offers are only read and reported for a local CLI or a local stdio MCP caller.",
  "invalid-request": "Give pageText or failure, not both, and a readAt that is not later than now.",
  "account-not-verified":
    "The account signed in to Claude Code on this machine could not be named, so the reading " +
    "has no account to be stored under.",
  "store-unavailable": "The private local store of readings could not be opened.",
};

const unknown = (assessedAt: number, reason: UnknownReason) => ({
  kind: "unknown" as const,
  assessedAt,
  reason,
  explanation: UNKNOWN_TEXT[reason],
});

async function readingOf(
  p: Partial<InferParams<typeof params>>,
  readAt: number
): Promise<ResetOfferReading | null> {
  if (p.pageText !== undefined) {
    const text = p.pageText;
    return readResetOffers({ name: USAGE_PAGE_SOURCE, text: async () => text }, readAt);
  }
  return p.failure === undefined
    ? null
    : { kind: "unknown", readAt, source: USAGE_PAGE_SOURCE, reason: p.failure };
}

export async function resetOffersFromLocal(
  p: Partial<InferParams<typeof params>>,
  deps: ResetOffersCommandDeps,
  callerInterface: string | undefined
) {
  const now = deps.now();
  if (resolveCallerTrust(callerInterface, deps.transports(), deps.env()).kind !== "local") {
    return unknown(now, "untrusted-caller");
  }
  const readAt = p.readAt ?? now;
  if ((p.pageText !== undefined && p.failure !== undefined) || readAt > now + READ_AT_SKEW_MS) {
    return unknown(now, "invalid-request");
  }
  // intentional-swallow: file errors can carry paths; an unnamed account is an explicit unknown
  const accountBinding = await deps.signedInBinding().catch(() => null);
  if (accountBinding === null) return unknown(now, "account-not-verified");
  const reading = await readingOf(p, readAt);
  try {
    const store = deps.store();
    const recorded =
      reading === null || p.dryRun === true ? null : await store.record(accountBinding, reading);
    const report = reportResetOffers(await store.view(accountBinding), now);
    return {
      kind: "reset-offers" as const,
      accountBinding,
      assessedAt: now,
      ...(reading === null
        ? {}
        : {
            read: {
              reading,
              stored: recorded?.outcome ?? ("not-stored" as const),
              newUses: recorded?.uses ?? [],
            },
          }),
      report,
    };
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unknown
    return unknown(now, "store-unavailable");
  }
}

export const liveResetOffersDeps = (): ResetOffersCommandDeps => ({
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  now: () => Date.now(),
  store: () => createFileResetOfferStore(defaultCapacityStateDir()),
  signedInBinding: () => signedInClaudeBinding(),
});

export function registerCapacityResetOffersCommand(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => ResetOffersCommandDeps = liveResetOffersDeps
): void {
  registry.registerCommand({
    id: CAPACITY_RESET_OFFERS_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "reset-offers",
    description:
      "The unused limit resets of the signed-in Claude account: how many, for the whole week or " +
      "one model, and until when. Pass the text of the usage page, read by a browser tool " +
      "without pressing anything, to store a new reading; pass nothing to report the stored one " +
      "with its age. Records a use when the count drops. Uses no reset. Local only.",
    requiresSetup: false,
    parameters: params,
    async execute(given, context) {
      return resetOffersFromLocal(given, buildDeps(), context.interface);
    },
  });
}
