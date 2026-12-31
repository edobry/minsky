import { isDeepStrictEqual } from "node:util";
import type postgres from "postgres";
import type { Rows, SealedRow } from "./archive";
import { INTERCHAT_FORMAT, deliveryCodec, transition, UNREADABLE } from "./delivery-codec";
import type { ProtectedArchive } from "./dispatch";
import { protectedAttempt, type ProtectedAttempt, type StoredAttempt } from "./dispatch-model";
import { committedRows, insertSealedRow } from "./postgres";
import { updateSchema, type Evidence } from "./types";

interface DispatchRows<Tx> extends Pick<Rows, "find" | "replaceEvidence"> {
  insert(tx: Tx, row: SealedRow): Promise<boolean>;
}

function addressOf({ grant, deliveryId, attemptId }: ProtectedAttempt) {
  return { projectId: grant.projectId, requestId: deliveryId, attemptId };
}

/** The insert must participate in the caller's transaction. Subsequent reads use committed data. */
export function createDispatchArchive<Tx>(
  rows: DispatchRows<Tx>,
  web: Crypto,
  key: CryptoKey
): ProtectedArchive<Tx> {
  const { open, seal, context } = deliveryCodec(web, key, INTERCHAT_FORMAT);

  async function load(expected: ProtectedAttempt) {
    const bound = protectedAttempt.parse(expected);
    const address = addressOf(bound);
    const row = await rows.find(address);
    if (
      !row ||
      row.projectId !== address.projectId ||
      row.requestId !== address.requestId ||
      row.attemptId !== address.attemptId
    )
      return undefined;
    try {
      const attempt = protectedAttempt.parse(await open(row.original, context(address)));
      if (!isDeepStrictEqual(attempt, bound)) return undefined;
      const evidence: Evidence =
        row.evidence === null
          ? { state: "reserved" }
          : updateSchema.parse(await open(row.evidence, context(address, row.original)));
      const state: StoredAttempt = { attempt, evidence };
      return { row, state };
    } catch {
      // The archive never includes ciphertext or its decoded contents in errors.
      throw new Error(UNREADABLE);
    }
  }

  return {
    async insert(tx, input) {
      const attempt = protectedAttempt.parse(input);
      const address = addressOf(attempt);
      const original = await seal(attempt, context(address));
      return rows.insert(tx, { ...address, original, evidence: null });
    },
    async read(attempt) {
      return (await load(attempt))?.state;
    },
    async advance(prior, update, fresh) {
      if (!fresh()) return false;
      const next = updateSchema.parse(update);
      const current = await load(prior.attempt);
      if (
        !current ||
        !isDeepStrictEqual(current.state, prior) ||
        !transition(current.state.evidence, next) ||
        !fresh()
      )
        return false;
      const { row } = current;
      const sealed = await seal(next, context(row, row.original));
      return fresh() && rows.replaceEvidence(row, sealed, fresh);
    },
  };
}

/** Never commit a reservation independently of the logical link. */
export function postgresDispatchArchive(sql: postgres.Sql, web: Crypto, key: CryptoKey) {
  return createDispatchArchive<postgres.TransactionSql>(
    {
      ...committedRows(sql),
      insert(tx, row) {
        if (typeof tx.savepoint !== "function" || "begin" in tx) {
          throw new Error("A protected writer transaction is required");
        }
        return insertSealedRow(tx, row);
      },
    },
    web,
    key
  );
}
