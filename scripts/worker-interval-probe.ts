/**
 * Live subscription probe shared by the worker-interval scripts (mt#5631). Wires the pure
 * `probeSubscription` to the signed-in local client (the same local collection `capacity
 * assess` performs, which may refresh the private snapshot cache) and a read-only local
 * Postgres lookup. No credential is read or handled here; the returned subscription id is
 * an internal join key; this module never prints it.
 */
import { collectCapacityLive } from "../packages/domain/src/capacity/live";
import {
  probeSubscription,
  resolveWithLocalPostgres,
} from "../packages/domain/src/capacity/subscription-binding";
import type { Provider } from "../packages/domain/src/capacity/types";
import { readClaudeVersion } from "../src/adapters/shared/commands/capacity";

export const liveSubscriptionProbe = (
  provider: Provider,
  nativeSession?: string
): Promise<string | null> =>
  probeSubscription(provider, nativeSession, {
    collect: (request) => collectCapacityLive(request),
    claudeVersion: () => readClaudeVersion(),
    resolve: resolveWithLocalPostgres,
  });
