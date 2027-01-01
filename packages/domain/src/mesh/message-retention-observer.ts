import { isProxy } from "node:util/types";

/**
 * Offline observation only. Evidence must come from an independent check of the source and
 * access to the exact original. No result here authorizes a read, a send or a retention change.
 */
export interface MessageRetentionInput {
  readonly enabled?: boolean;
  readonly body: string;
  readonly sourceVerified?: boolean;
  readonly observation?: {
    readonly kind: "display-counter.v1";
    readonly samples: readonly number[];
  };
  readonly reference?: {
    readonly id: string;
    readonly original: string;
    readonly verifiedReadable: boolean;
  };
}

/** Use the same local serializer, sender and tokenizer for both complete envelopes. */
export type MeasureEnvelope = (body: string) => number | null;

export type MessageRetentionObservation =
  | { outcome: "disabled" | "ineligible" | "unmeasured" }
  | {
      outcome: "candidate" | "noReduction";
      originalTokens: number;
      noticeTokens: number;
    };

// Reject extensions to any part of the event. A future schema may carry instructions,
// failures or supersession evidence alongside the readings.
function exactRecord(value: unknown, fields: readonly string[]): boolean {
  if (!value || typeof value !== "object" || isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return (
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => {
      const property = Object.getOwnPropertyDescriptor(value, field);
      return property !== undefined && "value" in property;
    })
  );
}

function matchesReadings(body: string, samples: readonly number[]): boolean {
  if (
    isProxy(samples) ||
    !Array.isArray(samples) ||
    samples.length === 0 ||
    samples.length > body.length ||
    Reflect.ownKeys(samples).length !== samples.length + 1 // Each index plus length.
  ) {
    return false;
  }
  const value: unknown = Object.getOwnPropertyDescriptor(samples, 0)?.value;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false;

  let offset = 0;
  for (let i = 0; i < samples.length; i++) {
    if (Object.getOwnPropertyDescriptor(samples, i)?.value !== value) return false;
    const line = `${i === 0 ? "" : "\n"}Display sample ${i + 1}. Read-only check succeeded, ${value} tiles visible.`;
    if (!body.startsWith(line, offset)) return false;
    offset += line.length;
  }
  return offset === body.length;
}

function comparisonNotice(input: MessageRetentionInput): string | null {
  if (!exactRecord(input, ["enabled", "body", "sourceVerified", "observation", "reference"])) {
    return null;
  }
  const { body, sourceVerified, observation, reference } = input;
  if (
    sourceVerified !== true ||
    typeof body !== "string" ||
    !observation ||
    !exactRecord(observation, ["kind", "samples"]) ||
    observation.kind !== "display-counter.v1" ||
    !reference ||
    !exactRecord(reference, ["id", "original", "verifiedReadable"]) ||
    reference.verifiedReadable !== true ||
    reference.original !== body ||
    typeof reference.id !== "string" ||
    !/^obs-[a-z0-9]{16}$/.test(reference.id) ||
    !matchesReadings(body, observation.samples)
  ) {
    return null;
  }

  const { samples } = observation;
  return `No action. ${samples.length} display checks succeeded. Unchanged at ${samples[0]} tiles. Record ${reference.id}.`;
}

function validMeasurement(tokens: number | null): tokens is number {
  // Both envelopes contain text. A zero delta is meaningful, an empty envelope is not.
  return tokens !== null && Number.isSafeInteger(tokens) && tokens > 0;
}

export function observeMessageRetention(
  input: MessageRetentionInput,
  measureEnvelope: MeasureEnvelope
): MessageRetentionObservation {
  // Even descriptor reads can call user code or throw on a revoked proxy.
  if (isProxy(input)) return { outcome: "ineligible" };
  if (!input || Object.getOwnPropertyDescriptor(input, "enabled")?.value !== true) {
    return { outcome: "disabled" };
  }
  const notice = comparisonNotice(input);
  if (notice === null) return { outcome: "ineligible" };

  try {
    const originalTokens = measureEnvelope(input.body);
    const noticeTokens = measureEnvelope(notice);
    if (validMeasurement(originalTokens) && validMeasurement(noticeTokens)) {
      return {
        outcome: originalTokens > noticeTokens ? "candidate" : "noReduction",
        originalTokens,
        noticeTokens,
      };
    }
  } catch {
    // intentional-swallow: tokenizer errors can contain the body or the reference.
  }
  return { outcome: "unmeasured" };
}
