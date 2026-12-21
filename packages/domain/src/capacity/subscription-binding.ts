/**
 * Verified subscription binding (mt#5631): the stored Minsky subscription behind a live
 * collector snapshot's verified native account. Shared by the demand proposal and the worker
 * interval capture so both ask the same question the same way.
 *
 * The collector's account reference IS the verified native account id; it is compared to
 * `capacity_accounts` inside the query and never returned. Usage values and timestamps play
 * no part. The returned subscription id is an internal join key: it may be stored in the
 * private local ledger and compared, and is never put in a per-run or coverage report. The proposal's existing `subscription.ref`
 * is the one place a subscription reference is printed.
 */
import postgres from "postgres";
import type { CapacityCollectRequest, CapacitySnapshot } from "./collector";
import { configuredUrl, localHistoryOptions } from "./local-history-store";
import type { Provider } from "./types";

export type Sql = ReturnType<typeof postgres>;

/** Read-only connection to the configured local Postgres. */
export async function openReadOnly(): Promise<Sql> {
  return postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true, statement_timeout: 30000 },
  });
}

/** The stored subscription of the verified native account, or null unless exactly one. */
export async function resolveSubscription(
  sql: Sql,
  provider: Provider,
  nativeId: string
): Promise<{ subscription: string } | null> {
  const rows = await sql`select s.id::text as "subscription"
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    where a.provider = ${provider} and a.native_id = ${nativeId}::uuid`;
  return rows.length === 1 ? { subscription: rows[0]?.subscription as string } : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProbeDeps {
  readonly collect: (request: CapacityCollectRequest) => Promise<CapacitySnapshot>;
  readonly claudeVersion: () => Promise<string | null>;
  /** Maps the verified native account to its stored subscription id, or null. */
  readonly resolve: (provider: Provider, nativeId: string) => Promise<string | null>;
}

/**
 * The verified stored subscription for `provider`, or null whenever ANY step cannot be
 * confirmed: no client, no live reading, no enrollment, an ambiguous mapping or any error.
 * Null means unknown, never a guess.
 *
 * Claude is verified through the local client. Codex is verified only through a native
 * conversation id the CALLER supplies as evidence about the worker; no id is inferred from
 * the environment, because the launching process's identity is not the worker's.
 */
export async function probeSubscription(
  provider: Provider,
  nativeSession: string | undefined,
  deps: ProbeDeps
): Promise<string | null> {
  try {
    let request: CapacityCollectRequest;
    if (provider === "anthropic") {
      const claudeVersion = await deps.claudeVersion();
      if (claudeVersion === null) return null;
      request = { provider, claudeVersion };
    } else {
      if (nativeSession === undefined || !UUID.test(nativeSession)) return null;
      request = { provider, sessionId: nativeSession };
    }
    const snapshot = await deps.collect(request);
    if (snapshot.kind === "unknown") return null;
    const id = await deps.resolve(provider, snapshot.accountRef);
    return id !== null && UUID.test(id) ? id.toLowerCase() : null;
  } catch {
    // intentional-swallow: driver and client errors can carry paths or connection details
    return null;
  }
}

/** The real resolver: one short-lived read-only connection per question. */
export async function resolveWithLocalPostgres(
  provider: Provider,
  nativeId: string
): Promise<string | null> {
  const sql = await openReadOnly();
  try {
    return (await resolveSubscription(sql, provider, nativeId))?.subscription ?? null;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
