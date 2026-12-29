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

const ALGORITHM = "AES-GCM";
const IV_BYTES = 12;
const ENCODING = "base64url";
const UNREADABLE = "Unreadable delivery record";

function addressOf({ projectId, requestId, attemptId }: Binding): Address {
  return { projectId, requestId, attemptId };
}

function transition(current: Evidence, next: Update) {
  return (
    current.state === "reserved" ||
    (current.state === "accepted" &&
      next.state === "inserted" &&
      current.turnId === next.receipt.turnId)
  );
}

/** The host supplies a dedicated, non-exportable key. No key goes into the row or a peer.
 * The database writer is exclusive. AEAD cannot detect deletion or rollback of a whole row. */
export function createArchive(rows: Rows, web: Crypto, key: CryptoKey): Archive {
  if (
    key.extractable ||
    key.type !== "secret" ||
    key.algorithm.name !== ALGORITHM ||
    (key.algorithm as AesKeyAlgorithm).length !== 256 ||
    !key.usages.includes("encrypt") ||
    !key.usages.includes("decrypt")
  ) {
    throw new Error("Invalid delivery key");
  }
  const encoder = new TextEncoder();
  function context(address: Address, original?: string) {
    const { projectId, requestId, attemptId } = address;
    // Bind evidence to the exact sealed original too, including its random nonce.
    return encoder.encode(
      JSON.stringify(["minsky.delivery.v1", projectId, requestId, attemptId, original ?? null])
    );
  }

  async function seal(value: unknown, additionalData: Uint8Array<ArrayBuffer>) {
    const iv = web.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await web.subtle.encrypt(
      { name: ALGORITHM, iv, additionalData },
      key,
      encoder.encode(JSON.stringify(value))
    );
    return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString(ENCODING);
  }

  async function open(text: string, additionalData: Uint8Array<ArrayBuffer>): Promise<unknown> {
    const bytes = Buffer.from(text, ENCODING);
    if (bytes.toString(ENCODING) !== text) throw new Error(UNREADABLE);
    const iv = new Uint8Array(bytes.subarray(0, IV_BYTES));
    const value = await web.subtle.decrypt(
      { name: ALGORITHM, iv, additionalData },
      key,
      new Uint8Array(bytes.subarray(IV_BYTES))
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value));
  }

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
