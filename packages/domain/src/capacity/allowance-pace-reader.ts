/** Local, in-process only. The caller supplies the proof and the native ID it verified. */
import {
  classifyAllowancePace,
  unknownAllowancePace,
  type AllowancePace,
  type PaceAllowance,
} from "./allowance-pace";
import { UUID_SHAPE } from "./collector";
import { readRecentReadings, type withRecentHistory } from "./recent-history";
import { isVerifiedAccount, type VerifiedAccount } from "./subscriptions";
import type { Provider } from "./types";

export interface AllowancePaceRequest {
  readonly provider: Provider;
  readonly proof: VerifiedAccount | null;
  readonly nativeId: string | null;
  readonly allowances: readonly PaceAllowance[];
}

/**
 * Return one answer per requested allowance, in order. Neither the account nor the allowance
 * labels are echoed. Pass withRecentHistory for the local read-only connection. No provider
 * check, command, transport or collector is involved.
 */
export async function readAllowancePaces(
  { provider, proof, nativeId, allowances }: AllowancePaceRequest,
  assessedAt: number,
  withHistory: typeof withRecentHistory
): Promise<readonly AllowancePace[]> {
  if (allowances.length === 0) return [];
  const unknown = (reason: "account-not-named" | "unreadable-history") =>
    allowances.map(({ durationMinutes }) => unknownAllowancePace(reason, durationMinutes));

  // Only the verifier's frozen object can attest to the caller's native UUID. A public
  // accountRef may be a digest. Never derive a query key from it or pick a default account.
  if (
    !isVerifiedAccount(proof) ||
    proof.provider !== provider ||
    typeof nativeId !== "string" ||
    !UUID_SHAPE.test(nativeId) ||
    !proof.matches(nativeId.toLowerCase())
  ) {
    return unknown("account-not-named");
  }

  try {
    const readings = await withHistory((sql) =>
      readRecentReadings(sql, provider, nativeId.toLowerCase(), assessedAt, "allowance-pace")
    );
    if (!readings) return unknown("unreadable-history");
    return allowances.map((key) => classifyAllowancePace(readings, assessedAt, key));
  } catch {
    // intentional-swallow: driver errors can contain connection details or the native account.
    return unknown("unreadable-history");
  }
}
