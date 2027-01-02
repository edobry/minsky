/** Preview and confirm one operator-approved Claude plan via the personal daemon. */
import { createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PacePlan, StoredPacePlan } from "@minsky/domain/capacity/pace-plan";
import { hasPersonalPaceRequest } from "../../../mcp/transport-locality";
import type { PaceCommandDeps } from "./capacity-pace";
import { approvedPaceDecision } from "./pace-decision";

const PREVIEW_AGAIN = "Read the current plan and operator choice, then preview again.";
const REQUEST =
  "Use the authenticated personal daemon for this operation, or the local CLI or standalone stdio.";
const UNTRUSTED = "untrusted-caller";

// Private to this daemon process. Restarting it simply requires a new preview.
// No receipt table, account information or reusable host credential leaves the process.
const previewKey = randomBytes(32);

export function paceRefusal(now: number, reason = UNTRUSTED, next = REQUEST) {
  return { kind: "unknown" as const, reason, assembledAt: now, next };
}

export function personalRequest(deps: PaceCommandDeps, caller: string | undefined): boolean {
  const transports = deps.transports();
  return (
    caller === "mcp" && transports.size === 1 && transports.has("http") && hasPersonalPaceRequest()
  );
}

export const summaryOf = ({ plan, recordedAt }: StoredPacePlan) => ({
  name: plan.name,
  strategy: plan.strategy,
  setBy: plan.setBy,
  chosenAt: plan.chosenAt,
  recordedAt,
});

export async function personalPacePlan(
  deps: PaceCommandDeps,
  caller: string | undefined,
  plan: PacePlan,
  execute: boolean,
  confirmation?: string
) {
  const authorized = () => personalRequest(deps, caller);
  const refused = (reason: string) => paceRefusal(deps.now(), reason, PREVIEW_AGAIN);
  if (!authorized()) return paceRefusal(deps.now());
  const source = plan.source;
  const readDecision = deps.decision;
  if (
    !readDecision ||
    source?.kind !== "ask" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(source.id)
  ) {
    return refused("operator-decision-required");
  }
  try {
    const account = await deps.source.account();
    if (!account) return refused("not-signed-in");
    const store = deps.source.plans();
    if (!store.recordIfUnchanged) return refused("conditional-store-required");
    const [rows, history] = await Promise.all([
      store.history(account.binding),
      deps.source.history(account.nativeId, deps.now(), null),
    ]);
    const decision = await readDecision(source.id);
    const current = await deps.source.account();
    if (!authorized()) return paceRefusal(deps.now());
    if (!isDeepStrictEqual(current, account)) return refused("account-changed");
    const now = deps.now();
    if (!decision || !approvedPaceDecision(plan, decision, history.weekly, now)) {
      return refused("operator-decision-unverified");
    }

    const previous = rows.at(-1) ?? null;
    if (previous && isDeepStrictEqual(previous.plan, plan)) {
      return { kind: "already-recorded" as const, recordedAt: previous.recordedAt };
    }
    if (
      previous &&
      (previous.recordedAt >= plan.chosenAt ||
        previous.plan.chosenAt >= plan.chosenAt ||
        rows.some((r) => r.plan.source?.kind === "ask" && r.plan.source.id === source.id))
    ) {
      return refused("decision-superseded");
    }
    const replaces = previous ? summaryOf(previous) : null;
    const expected = createHmac("sha256", previewKey)
      .update(JSON.stringify({ account, decision, plan, previous }))
      .digest("hex");
    if (!execute) {
      return {
        kind: "preview" as const,
        plan,
        replaces,
        confirmation: expected,
        next: "Nothing was written. Send the same plan with execute true and this confirmation.",
      };
    }
    if (confirmation !== expected) return refused("preview-changed");
    const fence = deps.fenceDecision;
    const unchanged = deps.captureAccount?.();
    if (!fence || !unchanged) return refused("confirmation-unavailable");
    let currentWeek = history.weekly;
    let committed: StoredPacePlan | null = null;
    const written = await store.recordIfUnchanged(account.binding, now, plan, {
      previous,
      revalidate: async () => {
        const refreshed = await deps.source.history(account.nativeId, deps.now(), null);
        if (!authorized() || !isDeepStrictEqual(await deps.source.account(), account)) return false;
        currentWeek = refreshed.weekly;
        return unchanged();
      },
      fence: async (append) => {
        try {
          return await fence(source.id, (latest) => {
            if (
              !latest ||
              !isDeepStrictEqual(latest, decision) ||
              !approvedPaceDecision(plan, latest, currentWeek, deps.now())
            )
              return null;
            committed = append();
            return committed;
          });
        } catch (error) {
          // SQLite may already have committed when the read-only Postgres
          // transaction's completion reply is lost. Reconcile that exact row.
          if (!committed) throw error;
          return committed;
        }
      },
      authorized: () =>
        authorized() && unchanged() && plan.validUntil !== null && deps.now() < plan.validUntil,
    });
    if (!written) return refused("confirmation-stale");
    const after = await store.history(account.binding);
    if (
      !authorized() ||
      !unchanged() ||
      !isDeepStrictEqual(after, [...rows, written]) ||
      !isDeepStrictEqual(written.plan, plan)
    )
      return refused("readback-unconfirmed");
    return { kind: "recorded" as const, plan, recordedAt: written.recordedAt, replaces };
  } catch {
    // intentional-swallow: database and identity errors can contain private data
    return refused("verification-unavailable");
  }
}
