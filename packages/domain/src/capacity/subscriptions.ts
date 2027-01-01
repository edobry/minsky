// One-off cutover only. Neither new samples nor imports use aliases.
import { createHash } from "node:crypto";
import { sql, eq, and, isNotNull, inArray, getTableColumns } from "drizzle-orm";
import {
  capacityAccounts,
  capacityAliases,
  capacitySubscriptions,
  capacitySessions,
  quotaHistory,
} from "../storage/schemas/capacity-history-schema";
import { MAX_HISTORY_LINE_CHARS, historicalCodexIdentity } from "./history-preview";
import { deriveSessionRef, prepareQuota } from "./history-store";
import { parsePlanType } from "./plan-evidence";
import { bindSessions, lockQuotaForCalibration } from "./postgres-history-store";

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { codexIdentityFromMeta, UUID_SHAPE, type ClaudeConfigSubset } from "./collector";
import { deriveAccountRef } from "./snapshot-cache";
import type { AccountRef, Provider } from "./types";

type Transaction = Pick<PostgresJsDatabase, "execute">;
export type VerifiedAccount = ReturnType<typeof issue>;

/** Objects produced by the verifiers. A copy or hand-built look-alike is not a member. */
const verifiedAccounts = new WeakMap<object, Readonly<AccountRef>>();

/** True only for the exact object a verifier returned, so identity cannot be self-asserted. */
export function isVerifiedAccount(value: unknown): value is VerifiedAccount {
  return typeof value === "object" && value !== null && verifiedAccounts.has(value);
}

/** The identity the verifier issued, held privately: immune to later edits of the proof object. */
export function verifiedIdentity(value: unknown): AccountRef | undefined {
  const issued =
    typeof value === "object" && value !== null ? verifiedAccounts.get(value) : undefined;
  return issued && { provider: issued.provider, accountRef: issued.accountRef };
}

type Enroll = (tx: Transaction, apply: boolean) => ReturnType<typeof bind>;

/** The one issuer: every proof, keyed or native, is registered here and nowhere else. */
function issue(
  provider: Provider,
  nativeId: unknown,
  accountRefOf: (id: string) => string,
  enrollOf: (account: AccountRef, id: string) => Enroll
) {
  if (typeof nativeId !== "string" || !UUID_SHAPE.test(nativeId))
    throw new Error("invalid-account");
  // Keep the native UUID in the closure. Serialization exposes only the opaque reference.
  const account = { provider, accountRef: accountRefOf(nativeId) };
  const verified = {
    ...account,
    matches: (registered: string) => nativeId.toLowerCase() === registered,
    enroll: enrollOf(account, nativeId),
  };
  verifiedAccounts.set(verified, Object.freeze({ ...account }));
  return Object.freeze(verified);
}

function verify(provider: Provider, nativeId: unknown, key: Uint8Array) {
  return issue(
    provider,
    nativeId,
    (id) => deriveAccountRef(provider, id, key),
    (account, id) => (tx, apply) => bind(tx, account, id, apply)
  );
}

const NATIVE_REF_DOMAIN = "minsky.capacity.native-account-ref.v1";

/**
 * A proof for the live client's own account that needs no reference key. The reference is an
 * unkeyed, domain-separated digest used only to key in-memory state; it is not the sampler's
 * stored alias, so such a proof can never be enrolled or joined to stored history by reference.
 */
function verifyNative(provider: Provider, nativeId: unknown) {
  return issue(
    provider,
    nativeId,
    (id) =>
      `nv_${createHash("sha256")
        .update(`${NATIVE_REF_DOMAIN}\0${provider}\0${id.toLowerCase()}`)
        .digest("hex")
        .slice(0, 32)}`,
    () => async () => {
      throw new Error("native-proof-not-enrollable");
    }
  );
}

export function verifyCodexAccount(line: string, sessionId: string, key: Uint8Array) {
  if (!UUID_SHAPE.test(sessionId)) throw new Error("invalid-session");
  return verify("openai", codexIdentityFromMeta(line, sessionId), key);
}

/** The account a Claude config names, only when its usage cache names the same one. */
function claudeNativeId({ accountUuid, usageCache }: ClaudeConfigSubset): unknown {
  if (
    typeof usageCache !== "object" ||
    !usageCache ||
    !("accountUuid" in usageCache) ||
    usageCache.accountUuid !== accountUuid
  )
    throw new Error("identity-conflict");
  return accountUuid;
}

export function verifyClaudeAccount(config: ClaudeConfigSubset, key: Uint8Array) {
  return verify("anthropic", claudeNativeId(config), key);
}

/** Same evidence checks as `verifyCodexAccount`, with no reference key. */
export function verifyNativeCodexAccount(line: string, sessionId: string) {
  if (!UUID_SHAPE.test(sessionId)) throw new Error("invalid-session");
  return verifyNative("openai", codexIdentityFromMeta(line, sessionId));
}

/** The signed-in app server names the account in the quota reply itself. */
export function verifyCodexQuotaAccount(reply: { accountId: string }) {
  return verifyNative("openai", reply.accountId);
}

/** Same evidence checks as `verifyClaudeAccount`, with no reference key. */
export function verifyNativeClaudeAccount(config: ClaudeConfigSubset) {
  return verifyNative("anthropic", claudeNativeId(config));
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

interface Evidence {
  // HMACs preserve the exact spelling used by the old client. UUID ownership
  // is canonical so differently cased session IDs cannot hide a conflict.
  sessions: Map<string, { id: string; aliases: Set<string> }>;
  owners: Map<string, string>;
  accounts: Map<string, VerifiedAccount>;
}
export function sessionEvidence(
  lines: Iterable<string>,
  key: Uint8Array,
  proofs: Evidence = { sessions: new Map(), owners: new Map(), accounts: new Map() }
) {
  for (const line of lines) {
    if (line.length > MAX_HISTORY_LINE_CHARS) continue;
    let header: unknown;
    try {
      header = JSON.parse(line);
    } catch {
      // intentional-swallow: a malformed header cannot establish ownership.
      continue;
    }
    const { accountId: native, sessionId: id } = historicalCodexIdentity(header);
    if (!native) continue;
    const account = verify("openai", native, key);
    proofs.accounts.set(account.accountRef, account);
    if (!id) continue;
    const session = id.toLowerCase();
    const owner = proofs.owners.get(session);
    if (owner && !account.matches(owner)) throw new Error("ambiguous-session");
    proofs.owners.set(session, native.toLowerCase());
    const ref = deriveSessionRef(id, key);
    const proof = proofs.sessions.get(ref) ?? { id: session, aliases: new Set<string>() };
    proof.aliases.add(account.accountRef);
    proofs.sessions.set(ref, proof);
  }
  return proofs;
}

export function recoverSession(proofs: Evidence, ref: string | null, account: string) {
  if (ref === null) return null;
  const match = proofs.sessions.get(ref);
  if (!match?.aliases.has(account)) throw new Error("unverified-session");
  return match.id;
}

/** Hold a consistent ownership snapshot. Verify every old field binding before publishing any change. */
export async function migrateIdentity(
  db: PostgresJsDatabase,
  proofs: Evidence,
  key: Uint8Array,
  apply: boolean,
  readClaude?: () => Promise<ClaudeConfigSubset>
) {
  return db.transaction(
    async (tx) => {
      if (apply) {
        await tx.execute(lockQuotaForCalibration);
        await tx.execute(
          sql`lock table capacity_quota_history, capacity_account_aliases, capacity_accounts, capacity_subscriptions, capacity_sessions in share row exclusive mode`
        );
      }
      const q = quotaHistory,
        a = capacityAliases,
        s = capacitySubscriptions;
      const rows = await tx
        .select({
          ...getTableColumns(q),
          owner: a.subscriptionId,
          account: capacityAccounts.nativeId,
        })
        .from(q)
        .leftJoin(a, and(eq(a.provider, q.provider), eq(a.accountRef, q.accountRef)))
        .leftJoin(s, eq(s.id, a.subscriptionId))
        .leftJoin(capacityAccounts, eq(capacityAccounts.id, s.accountId))
        .where(isNotNull(q.accountRef));
      const sessions = new Map<
        string,
        { provider: string; nativeSessionId: string; subscriptionId: string }
      >();
      const events = new Set<string>();
      const updates: { id: string; owner: string; session: string | null; event: string }[] = [];
      let claude: VerifiedAccount | undefined;
      for (const row of rows) {
        const {
          provider,
          accountRef,
          sessionRef,
          owner,
          account,
          id,
          subscriptionId,
          nativeSessionId,
          eventKey,
          ...fields
        } = row;
        if (
          !owner ||
          !account ||
          !accountRef ||
          (provider !== "openai" && provider !== "anthropic")
        )
          throw new Error("unverified-account");
        if (deriveAccountRef(provider, account, key) !== accountRef) {
          // PostgreSQL normalizes UUID case. Only the trusted source can
          // establish a noncanonical spelling. Never guess case variants.
          if (provider === "anthropic" && readClaude && !claude) {
            try {
              claude = verifyClaudeAccount(await readClaude(), key);
            } catch {
              throw new Error("unverified-account");
            }
          }
          const proof = provider === "openai" ? proofs.accounts.get(accountRef) : claude;
          if (
            !proof ||
            proof.provider !== provider ||
            proof.accountRef !== accountRef ||
            !proof.matches(account)
          )
            throw new Error("unverified-account");
        }
        const session = recoverSession(proofs, sessionRef, accountRef);
        if (session) {
          const previous = sessions.get(session);
          if (previous && previous.subscriptionId !== owner) throw new Error("ambiguous-session");
          sessions.set(session, { provider, nativeSessionId: session, subscriptionId: owner });
        }
        if (fields.epoch !== null) throw new Error("invalid-epoch");
        const [prepared] = prepareQuota([
          {
            ...fields,
            // A stored plan is a closed set by CHECK; re-validated rather than trusted.
            planType: parsePlanType(fields.planType, provider),
            epoch: null,
            provider,
            accountRef: account,
            sessionRef: session,
          },
        ]);
        if (!prepared || events.has(prepared.id)) throw new Error("identity-collision");
        events.add(prepared.id);
        if (eventKey === null) updates.push({ id, owner, session, event: prepared.id });
        else if (
          eventKey !== prepared.id ||
          subscriptionId !== owner ||
          nativeSessionId !== session
        )
          throw new Error("identity-conflict");
      }
      // Both modes compare with the same persisted ownership and event constraints.
      // Apply holds the table locks through the writes. Dry-run takes one read-only
      // snapshot, so a concurrent change cannot mix different versions of the plan.
      const bindings = [...sessions.values()];
      const batchSize = 1000;
      for (let i = 0; i < bindings.length; i += batchSize) {
        const ids = bindings.slice(i, i + batchSize).map((b) => b.nativeSessionId);
        const persisted = await tx
          .select()
          .from(capacitySessions)
          .where(inArray(capacitySessions.nativeSessionId, ids));
        for (const binding of persisted) {
          const expected = sessions.get(binding.nativeSessionId);
          if (
            expected?.provider === binding.provider &&
            expected.subscriptionId !== binding.subscriptionId
          )
            throw new Error("ambiguous-session");
        }
      }
      // Reverified legacy rows already own their keys. Only new backfills
      // must prove that no other row has claimed the same canonical event.
      for (let i = 0; i < updates.length; i += batchSize) {
        const keys = updates.slice(i, i + batchSize).map((u) => u.event);
        const [existing] = await tx
          .select({ id: q.id })
          .from(q)
          .where(inArray(q.eventKey, keys))
          .limit(1);
        if (existing) throw new Error("identity-collision");
      }
      if (apply && updates.length) {
        for (let i = 0; i < bindings.length; i += batchSize)
          await bindSessions(tx, bindings.slice(i, i + batchSize));
        for (let i = 0; i < updates.length; i += batchSize) {
          const batch = updates.slice(i, i + batchSize);
          const result = await tx.execute(sql`update capacity_quota_history q
         set subscription_id=b.owner,native_session_id=b.session,event_key=b.event
         from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as b(id text,owner uuid,session uuid,event text)
         where q.id=b.id and q.event_key is null returning 1`);
          if (result.length !== batch.length) throw new Error("incomplete-migration");
        }
      }
      if (apply)
        await tx.execute(
          sql`alter table capacity_quota_history validate constraint capacity_history_identity`
        );
      return { apply, verified: rows.length, sessions: sessions.size, changes: updates.length };
    },
    {
      accessMode: apply ? "read write" : "read only",
      isolationLevel: apply ? "read committed" : "repeatable read",
    }
  );
}
