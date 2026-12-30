/** Read only existing, private observations. The host derives opaque subjects and
 * retains all native identifiers. Revalidate both after the slowest read. */
import type { CodexPage } from "./codex-observation";
import type { StoredPacePlan } from "./pace-plan";

interface AccountReaders {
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

export async function readStoredAccounts(read: AccountReaders) {
  const { claude, codex } = await owners(read);
  if (!claude && !codex) return { claude: null, codex: null };
  const [plans, page] = await Promise.all([
    claude ? optional(() => read.plans(claude)) : null,
    codex ? optional(() => read.observations()) : null,
  ]);
  const after = await owners(read);
  return {
    // Null history keeps the plan hold in force. Only an actual empty list means no plan.
    claude: claude && claude === after.claude ? { owner: claude, plans } : null,
    codex: codex && codex === after.codex && page ? { owner: codex, page } : null,
  };
}
