/**
 * The structured detail logged when a call's identity falls back to Layer 1.
 *
 * A pure mapping, kept apart from the server so a test can assert on exactly
 * what reaches the log line. The agent id is redacted; `_meta` is reported by
 * key NAME only (mt#5326), never by value.
 */
import type { IdentityFallbackEvent } from "@minsky/domain/agent-identity/resolve";
import { redactAgentId } from "@minsky/domain/agent-identity/format";

// A type alias rather than an interface so it is assignable to the logger's
// index-signature context type.
export type IdentityFallbackLogDetail = {
  readonly keysTried: readonly string[];
  readonly layerThatAnswered: IdentityFallbackEvent["layer"];
  readonly agentId: string;
  readonly metaKeys: readonly string[];
  readonly clientName?: string;
};

export function identityFallbackLogDetail(event: IdentityFallbackEvent): IdentityFallbackLogDetail {
  return {
    keysTried: event.keysTried,
    layerThatAnswered: event.layer,
    agentId: redactAgentId(event.agentId),
    metaKeys: event.metaKeys,
    clientName: event.clientName,
  };
}
