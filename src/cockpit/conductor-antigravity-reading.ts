/**
 * A phone and desktop opening Conductor together can use the same bounded
 * `agy usage` invocation. The route authorizes each request before joining.
 * No completed reading survives for a later visitor or a changed sign-in.
 */
import { antigravityPlan, type AntigravityPlan } from "@minsky/domain/capacity/antigravity";

const windows = ["weekly", "fiveHour"] as const;
type QuotaGroup = AntigravityPlan["groups"][number] & {
  expired: (typeof windows)[number][];
};

interface QuotaReading {
  observedAt: number;
  groups: QuotaGroup[];
}

/** Keep expired window names without returning their balances or any account fields. */
function projectUsage(stdout: string | null, observedAt: number): QuotaReading | null {
  const { groups } = antigravityPlan(stdout, false, observedAt);
  if (!groups.length) return null;
  const history = antigravityPlan(stdout, false, 0).groups;
  return {
    observedAt,
    groups: groups.map((group) => {
      const prior = history.find((entry) => entry.models === group.models);
      const expired = windows.filter((key) => {
        const reset = prior?.[key]?.resetsAt;
        return !group[key] && reset && Date.parse(reset) <= observedAt;
      });
      return { ...group, expired };
    }),
  };
}

/** Create once per private Cockpit instance. Only the projected result is shared. */
export function createAntigravityReader(
  usage: () => Promise<string | null>,
  now: () => number = Date.now
): () => Promise<QuotaReading | null> {
  let pending: Promise<QuotaReading | null> | undefined;

  async function read() {
    try {
      return projectUsage(await usage(), now());
    } catch {
      // intentional-swallow: diagnostics can include private data. The route returns 503.
      return null;
    }
  }

  return () => {
    pending ??= read().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
