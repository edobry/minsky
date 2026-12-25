/**
 * The stored reading of unused limit resets, beside a capacity assessment.
 *
 * `capacity assess` and the read for the Conductor page both hold an assessment that names its
 * account by the derived binding token. This adds the stored reading for that account, with its
 * age, and reads nothing when no lookup was supplied.
 */
import {
  storedResetOffers,
  type ResetOffer,
  type ResetOfferLookup,
  type ResetOfferReport,
} from "./reset-offer-reading";
import { createFileResetOfferStore } from "./reset-offer-reading-store";

/** What a chat needs before it plans work: what is unused, for what, and how old that is. */
export interface ResetOfferSummary {
  /** Only `current` describes the account now; every other status says the count is not. */
  readonly status: ResetOfferReport["status"];
  /** Offers of the last known reading not yet past their expiry day. Null: never read. */
  readonly count: number | null;
  /** The age of that reading. Null: never read. */
  readonly ageMs: number | null;
  readonly offers: readonly ResetOffer[];
  readonly explanation: string;
}

/** The short form of a report: without the reading times, the failed attempt and the uses. */
export function summarizeResetOffers(report: ResetOfferReport): ResetOfferSummary {
  const live = (report.reading?.offers ?? []).filter((offer) => !offer.expired);
  return {
    status: report.status,
    count: report.reading?.count ?? null,
    ageMs: report.reading?.ageMs ?? null,
    offers: live.map(({ scope, expiresOn }) => ({ scope, expiresOn })),
    explanation: report.explanation,
  };
}

/** The parts of an assessment that say whose stored reading belongs with it. */
export interface AssessedAccount {
  readonly provider?: string;
  readonly resets?: { readonly accountBinding: string };
}

/**
 * Adds the stored reading to a Claude assessment that names its account, which one for a scoped
 * model does. Anything else is returned as it came.
 */
export async function withStoredResetOffers<T extends AssessedAccount>(
  assessment: T,
  lookup: ResetOfferLookup | undefined,
  now: number
): Promise<T & { readonly resetOffers?: ResetOfferReport }> {
  const accountBinding = assessment.resets?.accountBinding;
  if (lookup === undefined || assessment.provider !== "anthropic" || accountBinding === undefined) {
    return assessment;
  }
  return { ...assessment, resetOffers: await storedResetOffers(lookup, accountBinding, now) };
}

/** A lookup over the private store in one state directory. */
export const fileResetOfferLookup =
  (stateDir: string): ResetOfferLookup =>
  (accountBinding) =>
    createFileResetOfferStore(stateDir).view(accountBinding);
