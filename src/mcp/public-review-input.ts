// The shared registry uses dotted names. MCP also advertises underscored aliases.
// Only the registered operation selects this boundary, never a caller-supplied flag.
const reviewNames = new Set([
  "session.prepare_public_review",
  "session.prepare_public_codex_review",
  "session_prepare_public_review",
  "session_prepare_public_codex_review",
]);

export function isPublicReviewCommand(name: string): boolean {
  return reviewNames.has(name);
}

const fields = ["assignmentId", "type", "instructions", "model", "workerCatalog"] as const;

class InvalidReviewInput extends Error {
  constructor() {
    super("Invalid public review input");
  }
}

/** Snapshot own data properties before any default, conversion, diagnostic or command. */
export function readPublicReviewInput(
  input: unknown,
  accepts: (key: (typeof fields)[number], value: string) => boolean
): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InvalidReviewInput();
  const prototype = Object.getPrototypeOf(input);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Reflect.ownKeys(input).length !== fields.length
  ) {
    throw new InvalidReviewInput();
  }

  const entries = fields.map((key) => {
    const field = Object.getOwnPropertyDescriptor(input, key);
    const value: unknown = field?.value;
    if (!field?.enumerable || typeof value !== "string") throw new InvalidReviewInput();
    return [key, value] as const;
  });
  for (const [key, value] of entries) {
    if (!accepts(key, value)) throw new InvalidReviewInput();
  }
  return Object.freeze(Object.fromEntries(entries));
}

/** Never forward the thrown object, stack, cause, code, or cancellation reason. */
export function publicReviewFailure(
  caught: unknown,
  signal: AbortSignal | undefined,
  validating: boolean
): Error {
  let cancelled = signal?.aborted === true;
  let invalid = validating;
  try {
    cancelled ||= caught instanceof Error && caught.name === "AbortError";
    invalid ||= caught instanceof InvalidReviewInput;
  } catch {
    // intentional-swallow: a thrown object can itself throw during inspection.
  }
  if (cancelled) {
    const error = new Error("Public review cancelled");
    error.name = "AbortError";
    return error;
  }
  return invalid ? new InvalidReviewInput() : new Error("Public review preparation failed");
}
