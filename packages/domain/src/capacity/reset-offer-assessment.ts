/**
 * The stored reading of unused limit resets, beside a capacity assessment.
 *
 * `capacity assess` and the read for the Conductor page both hold an assessment that names its
 * account by the derived binding token. This adds the stored reading for that account, with its
 * age, and reads nothing when no lookup was supplied.
 */
import {
  storedResetOffers,
  type ResetOfferLookup,
  type ResetOfferReport,
} from "./reset-offer-reading";
import { createFileResetOfferStore } from "./reset-offer-reading-store";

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
