import { CALLBACK_FORMAT, deliveryCodec, transition, UNREADABLE } from "./delivery-codec";
import { isDeepStrictEqual } from "node:util";
import {
  bindingSchema,
  originalSchema,
  updateSchema,
  type Archive,
  type Binding,
  type Evidence,
  type RecordState,
  type Update,
} from "./types";

type Address = Pick<Binding, "projectId" | "requestId" | "attemptId">;
export type SealedRow = Address & { original: string; evidence: string | null };

/** insert and replaceEvidence return true only for one committed change. */
export interface Rows {
  insert(row: SealedRow): Promise<boolean>;
  find(address: Address): Promise<SealedRow | undefined>;
  replaceEvidence(before: SealedRow, value: string, fresh: () => boolean): Promise<boolean>;
}

function addressOf({ projectId, requestId, attemptId }: Binding): Address {
  return { projectId, requestId, attemptId };
}

/** The host supplies a dedicated, non-exportable key. No key goes into the row or a peer.
 * The database writer is exclusive. AEAD cannot detect deletion or rollback of a whole row. */
export function createArchive(rows: Rows, web: Crypto, key: CryptoKey): Archive {
  const { open, seal, context } = deliveryCodec(web, key, CALLBACK_FORMAT);

  async function load(input: Binding) {
    const binding = bindingSchema.parse(input);
    const address = addressOf(binding);
    const row = await rows.find(address);
    if (
      !row ||
      row.projectId !== address.projectId ||
      row.requestId !== address.requestId ||
      row.attemptId !== address.attemptId
    )
      return undefined;
    try {
      const original = originalSchema.parse(await open(row.original, context(address)));
      if (!isDeepStrictEqual(original.binding, binding)) return undefined;
      const evidence: Evidence =
        row.evidence === null
          ? { state: "reserved" }
          : updateSchema.parse(await open(row.evidence, context(address, row.original)));
      return { row, state: { original, evidence } };
    } catch {
      // Avoid exposing encrypted rows, plaintext or validation input in an error.
      throw new Error(UNREADABLE);
    }
  }

  return {
    async reserve(input) {
      const original = originalSchema.parse(input);
      const address = addressOf(original.binding);
      const sealed = await seal(original, context(address));
      return rows.insert({ ...address, original: sealed, evidence: null });
    },
    async read(binding) {
      return (await load(binding))?.state;
    },
    async advance(previous: RecordState, input: Update, guard) {
      const next = updateSchema.parse(input);
      const prior = await load(previous.original.binding);
      if (
        !prior ||
        !isDeepStrictEqual(previous, prior.state) ||
        !transition(prior.state.evidence, next)
      )
        return false;
      const { row } = prior;
      const value = await seal(next, context(row, row.original));
      // A policy can expire or be replaced during decryption or sealing.
      return guard.commit((fresh) => rows.replaceEvidence(row, value, fresh));
    },
  };
}
