import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { codexIdentityFromMeta, UUID_SHAPE, type ClaudeConfigSubset } from "./collector";
import { deriveAccountRef } from "./snapshot-cache";
import type { AccountRef, Provider } from "./types";

type Transaction = Pick<PostgresJsDatabase, "execute">;
export type VerifiedAccount = ReturnType<typeof verify>;

function verify(provider: Provider, nativeId: unknown, key: Uint8Array) {
  if (typeof nativeId !== "string" || !UUID_SHAPE.test(nativeId))
    throw new Error("invalid-account");
  // Keep the native UUID in the closure. Serialization exposes only the sampler alias.
  const account = { provider, accountRef: deriveAccountRef(provider, nativeId, key) };
  return {
    ...account,
    enroll: (tx: Transaction, apply: boolean) => bind(tx, account, nativeId, apply),
  };
}

export function verifyCodexAccount(line: string, sessionId: string, key: Uint8Array) {
  if (!UUID_SHAPE.test(sessionId)) throw new Error("invalid-session");
  return verify("openai", codexIdentityFromMeta(line, sessionId), key);
}

export function verifyClaudeAccount(
  { accountUuid, usageCache }: ClaudeConfigSubset,
  key: Uint8Array
) {
  if (
    typeof usageCache !== "object" ||
    !usageCache ||
    !("accountUuid" in usageCache) ||
    usageCache.accountUuid !== accountUuid
  )
    throw new Error("identity-conflict");
  return verify("anthropic", accountUuid, key);
}

async function bind(
  tx: Transaction,
  { provider, accountRef }: AccountRef,
  nativeId: string,
  apply: boolean
) {
  const [history] = await tx.execute(sql`select 1 from public.capacity_quota_history
    where provider = ${provider} and account_ref = ${accountRef} limit 1`);
  if (!history) throw new Error("no-matching-history");

  // Use separate statements under READ COMMITTED. A competing enrollment
  // may win any unique key, and the next statement must see its committed row.
  if (apply) {
    await tx.execute(sql`insert into public.capacity_accounts (provider, native_id)
      values (${provider}, ${nativeId}) on conflict (provider, native_id) do nothing`);
    await tx.execute(sql`insert into public.capacity_subscriptions (provider, account_id)
      select provider, id from public.capacity_accounts
      where provider = ${provider} and native_id = ${nativeId}
      on conflict (provider, account_id) do nothing`);
    await tx.execute(sql`insert into public.capacity_account_aliases (provider, account_ref, subscription_id)
      select s.provider, ${accountRef}, s.id from public.capacity_subscriptions s
      join public.capacity_accounts a on a.id = s.account_id and a.provider = s.provider
      where a.provider = ${provider} and a.native_id = ${nativeId}
      on conflict (provider, account_ref) do nothing`);
  }

  const [owner] = await tx.execute(sql`select a.native_id = ${nativeId} as matches
    from public.capacity_account_aliases r
    join public.capacity_subscriptions s on s.id = r.subscription_id and s.provider = r.provider
    join public.capacity_accounts a on a.id = s.account_id and a.provider = s.provider
    where r.provider = ${provider} and r.account_ref = ${accountRef}`);
  if (owner?.matches === true) return { provider, state: "bound" };
  if (owner || apply) throw new Error("alias-conflict");
  return { provider, state: "would-bind" };
}

/** All requested providers succeed or roll back together. No credentials or IDs in the result. */
export async function reconcileSubscriptions(
  db: PostgresJsDatabase,
  accounts: readonly VerifiedAccount[],
  apply: boolean
) {
  return db.transaction(
    async (tx) => {
      const summary: Awaited<ReturnType<typeof bind>>[] = [];
      for (const account of accounts) summary.push(await account.enroll(tx, apply));
      return summary;
    },
    { accessMode: apply ? "read write" : "read only", isolationLevel: "read committed" }
  );
}
