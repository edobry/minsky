/**
 * Transport-shaping for `session.commit`'s result (mt#4417).
 *
 * An MCP result is not read only by the caller that asked for it. When the
 * harness backgrounds a slow call — which `session_commit` routinely is, since
 * its pre-commit hook runs the gated suite — it pastes the entire result into a
 * `<task-notification>` turn on completion. That turn lands in the operator's
 * conversation view AND in the agent's context, in full, whether or not anyone
 * reads a single field of it.
 *
 * Two fields dominate that payload and neither earns its place on the wire:
 *
 *   - **`message`** is, on the ordinary path, the exact string the CALLER just
 *     supplied: `sessionCommit` returns `params.message` verbatim
 *     (`session-commands.ts:588`, `:791`). Echoing it back is a round trip of
 *     the caller's own input. For this repo's multi-paragraph commit style that
 *     is the bulk of the payload — roughly 2,000 of an observed 3,127 characters
 *     (the notification behind mt#4417's report).
 *   - **`files`** is the complete changed-file list, where `filesChanged`
 *     already carries the count. Ordinary commits here are single-digit, but a
 *     `compile` regeneration or a codemod is not, and nothing bounds it.
 *
 * **Why this keys on the transport rather than trimming unconditionally.** The
 * CLI genuinely renders both fields: `result-formatter.ts:381` falls back to
 * `message` when `subject` is missing, and `:405-406` prints every `files`
 * entry. Trimming for everyone would regress `minsky session commit`'s output to
 * fix a problem the CLI does not have. `context.interface` is the existing
 * discriminator for exactly this kind of split — `commands/security.ts` already
 * gates a process exit on `interface === "cli"`.
 *
 * @see src/adapters/shared/commands/session/workflow-commands.ts — the caller
 * @see src/adapters/shared/bridges/cli/result-formatter.ts — the CLI consumer this protects
 */

/**
 * Files returned over the wire before the list is capped.
 *
 * Grounded in observed commit sizes rather than a round number
 * (`decision-defaults.mdc §Thresholds`): commits sampled from this repo while
 * specifying mt#4417 carried 6, 9 and 9 changed files, so ordinary work sits an
 * order of magnitude below this cap and is returned whole. The cap exists for
 * the class that is genuinely unbounded — a `compile` run regenerating every
 * rule output, or a codemod sweep — where the list is both enormous and the
 * least likely to be read entry-by-entry.
 */
export const MAX_WIRE_FILES = 50;

/** What replaced a dropped `message`, so a reader is never left guessing. */
export type MessageOmissionReason = "echoed-caller-input";

export interface FilesTruncation {
  returned: number;
  total: number;
}

/**
 * What {@link shapeCommitResultForTransport} returns (PR #3239 R1).
 *
 * `Partial<T>` rather than `T`: the whole point of the shaping is that a field
 * may be absent on the MCP branch, and a return type promising `T` would let a
 * caller read `.message` as a `string` on a payload that no longer carries one.
 * The two additions are optional for the same reason — they appear only on the
 * branch that dropped or capped something.
 *
 * Callers keep their own field types either way, which a bare
 * `Record<string, unknown>` return threw away.
 */
export type ShapedCommitResult<T extends Record<string, unknown>> = Partial<T> & {
  messageOmitted?: MessageOmissionReason;
  filesTruncated?: FilesTruncation;
  pushNote?: string;
};

const PUSH_NOT_CERTAIN =
  "Push not certain: read `pushed`, `pushUnconfirmed` and `pushConfirmedVia` before you say it landed.";

/**
 * Shape a `session.commit` result for the transport carrying it.
 *
 * Returns `result` untouched for every transport but MCP — the CLI, and any
 * caller that supplies no interface at all (tests, direct domain use), keep
 * today's payload exactly.
 *
 * **`message` is dropped ONLY when it is byte-identical to what the caller
 * passed.** That condition is doing real work: every path that puts something
 * ELSE in the field is load-bearing, and each survives untouched.
 *
 *   - `"Nothing to commit, working tree clean"` — the caller never sent this,
 *     and it is the whole outcome of the call.
 *   - The mt#3660 stash-restore warning, which reports that work parked by an
 *     earlier `session_update` is NOT in this commit. Dropping that would
 *     reintroduce the exact defect mt#3660 shipped to fix — a commit whose
 *     message describes work still sitting in a stash.
 *   - `--amend` with no message, where git reuses the previous commit's body.
 *     The caller has never seen that text, so it is new information.
 *
 * Comparing against the caller's own input is what makes those safe without
 * enumerating them: anything the caller did not write is, by construction, worth
 * returning. A length cap would have had to guess at each one instead.
 */
export function shapeCommitResultForTransport<T extends Record<string, unknown>>(
  result: T,
  suppliedMessage: unknown,
  transport: string | undefined
): ShapedCommitResult<T> {
  if (transport !== "mcp") return result;

  // The working copy is deliberately untyped (PR #3239 R1). This function
  // removes and adds keys, which `Partial<T>` cannot express for a generic
  // `T`: TS will not resolve a literal key against an unresolved type
  // parameter, so `shaped.files` is an error even though `T extends
  // Record<string, unknown>` guarantees the access is sound. Mutating an
  // untyped bag and asserting ONCE, at the boundary, keeps the assertion in one
  // reviewable place rather than scattering a cast per property — and the
  // signature is what callers see, so they still get their own field types back.
  const shaped: Record<string, unknown> = { ...result };

  // MCP results can become stored conversation turns. Keep Git attribution on the CLI.
  delete shaped.authorName;
  delete shaped.authorEmail;

  // No separate `typeof shaped.message === "string"` guard, and it would be
  // dead code if added (PR #3239 R1): `suppliedMessage` is narrowed to `string`
  // on the left, and `===` is strict, so the right side can only match when it
  // is that same string. A non-string `message` fails the comparison rather
  // than passing it loosely.
  if (typeof suppliedMessage === "string" && shaped.message === suppliedMessage) {
    delete shaped.message;
    shaped.messageOmitted = "echoed-caller-input" satisfies MessageOmissionReason;
  }

  const unsure =
    shaped.pushUnconfirmed === true ||
    shaped.pushState === "in-flight" ||
    shaped.pushState === "unknown";
  if (shaped.pushed === false && unsure) shaped.pushNote = PUSH_NOT_CERTAIN;

  const files = shaped.files;
  if (Array.isArray(files) && files.length > MAX_WIRE_FILES) {
    shaped.files = files.slice(0, MAX_WIRE_FILES);
    shaped.filesTruncated = {
      returned: MAX_WIRE_FILES,
      total: files.length,
    } satisfies FilesTruncation;
  }

  return shaped as ShapedCommitResult<T>;
}
