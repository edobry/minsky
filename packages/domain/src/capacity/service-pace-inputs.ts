/** Read only existing, private observations. The host derives opaque subjects and
 * retains all native identifiers. Revalidate both after the slowest read. */
import type { CodexPage } from "./codex-observation";
import type { StoredPacePlan } from "./pace-plan";
import type { MeterIndex } from "./promotion-store";
import type { PromotionEvent } from "./promotions";

interface AccountReaders {
  readonly promotions?: (owner: string, index?: MeterIndex) => Promise<readonly PromotionEvent[]>;
  readonly claudeOwner: () => Promise<string | null>;
  readonly codexOwner: () => Promise<string | null>;
  readonly plans: (owner: string) => Promise<readonly StoredPacePlan[]>;
  readonly observations: () => Promise<CodexPage | null>;
}

async function optional<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    // intentional-swallow: a private source may include account data in its exception.
    return null;
  }
}

async function owners(read: AccountReaders) {
  const [claude, codex] = await Promise.all([
    optional(() => read.claudeOwner()),
    optional(() => read.codexOwner()),
  ]);
  return {
    claude: claude && /^[a-f0-9]{16}$/.test(claude) ? claude : null,
    codex: codex && /^[a-f0-9]{64}$/.test(codex) ? codex : null,
  };
}

export async function readStoredAccounts(read: AccountReaders, index?: MeterIndex) {
  const { claude, codex } = await owners(read);
  if (!claude && !codex) return { claude: null, codex: null };
  const { promotions } = read;
  let pending: string | undefined;
  const meter = index && {
    now: index.now,
    load: () => index.load(),
    save(value: string) {
      pending = value;
    },
  };
  const [plans, page, promotionEvents] = await Promise.all([
    claude ? optional(() => read.plans(claude)) : null,
    codex ? optional(() => read.observations()) : null,
    claude && promotions ? optional(() => promotions(claude, meter)) : undefined,
  ]);
  const after = await owners(read);
  if (index && pending !== undefined && claude && claude === after.claude && promotionEvents) {
    try {
      index.save(pending);
    } catch {
      // intentional-swallow: the index is derived. Keep this verified read and rebuild on the next tick.
    }
  }
  return {
    // Null history keeps the plan hold in force. Only an actual empty list means no plan.
    claude:
      claude && claude === after.claude
        ? { owner: claude, plans, ...(promotionEvents === undefined ? {} : { promotionEvents }) }
        : null,
    codex: codex && codex === after.codex && page ? { owner: codex, page } : null,
  };
}
