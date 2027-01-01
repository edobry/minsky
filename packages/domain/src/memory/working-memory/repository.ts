import { isDeepStrictEqual } from "node:util";
import type { Checkpoint, Permission, Repository, Result } from "./contract";

export interface Transaction {
  /** Validate the operation, including the transfer pair, and lock the active appointment. */
  lockCurrentAppointment(permit: Permission): Promise<unknown>;
  head(scope: Permission["scope"]): Promise<unknown>;
  resolve(permit: Permission): Promise<unknown>;
  append(row: Checkpoint): Promise<boolean>;
}

type Atomic = (work: (tx: Transaction) => Promise<Result>) => Promise<Result>;

function requireCurrent(ok: boolean) {
  if (!ok) throw new Error("Working memory unavailable");
}

/** A false return after a successful INSERT would still commit. Abort by throwing instead. */
export function guardedRepository(atomic: Atomic): Repository {
  return {
    run(permit, fresh, decide) {
      return atomic(async (tx) => {
        requireCurrent(fresh());
        const actual = await tx.lockCurrentAppointment(structuredClone(permit));
        const { scope, owner, operation } = permit;
        const active = { scope, owner, phase: "active" };
        const required =
          operation.action === "transfer"
            ? {
                ...active,
                transfer: { from: operation.from, expectedRevision: operation.expectedRevision },
              }
            : active;
        requireCurrent(fresh() && isDeepStrictEqual(actual, required));
        const head = await tx.head(scope);
        requireCurrent(fresh());
        const { result, append } = await decide(head, () => {
          requireCurrent(fresh());
          return tx.resolve(structuredClone(permit));
        });
        requireCurrent(fresh());
        if (append) {
          requireCurrent(await tx.append(append));
          requireCurrent(fresh());
        }
        return result;
      });
    },
  };
}
