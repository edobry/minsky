/**
 * `asks.edit`: the parts that do not need the command registry.
 *
 * The parameter check, and what an edit tells its caller about the receipt that takes the
 * operator's answer. The command itself is registered in `./asks`.
 */
import { z } from "zod";
import { backgroundWaitCommand, backgroundWaitSteps } from "@minsky/domain/ask/blocking-wait";
import {
  FORBIDDEN_METADATA_KEYS,
  providedEditableFields,
  type EditAskContentParams,
  type EditedReceipt,
} from "@minsky/domain/ask/edit";
import { ValidationError } from "@minsky/domain/errors/index";
import type { Ask } from "@minsky/domain/ask/types";
import { assertOperatorPresentationMetadata } from "@minsky/shared/operator-presentation";

export const asksEditWaiterIdParam = {
  schema: z.string().uuid().optional(),
  description:
    "The receipt you hold for this Ask. Pass it whenever you edit an Ask that you filed: it proves that you filed it where the server cannot tell (the command line, Codex). When the Ask holds a receipt, an edit of its wording with any other waiterId is refused.",
  required: false,
};

/** The end of the `asks.edit` description: what an edit does to a receipt. */
export const ASKS_EDIT_RECEIPT_NOTE =
  "A receipt (waiterId) is bound to the title, question, options and context refs, so an edit " +
  "that names one of them ends it. When the chat that filed an unanswered Ask makes that edit " +
  "and passes its waiterId, the result carries a new waiterId, and for a Claude chat a new " +
  "waitCommand: use those from then on. Naming a field again with its present value is enough " +
  "to replace a receipt that an earlier edit ended. An edit by anyone else returns no receipt " +
  "and says that the filing chat's one no longer works. Once an Ask has an answer, the chat " +
  "that filed it takes the answer before it edits.";

/** What an `asks.edit` result says about the receipt. All absent when the edit left it alone. */
export type EditReceiptFields = {
  /** The receipt that takes the operator's answer from now on. The one from before is dead. */
  waiterId?: string;
  /** What a Claude chat runs in the background in place of the command it was given before. */
  waitCommand?: string;
  /** How to start it, and what to do when it stops. */
  waitNext?: string;
  /** What this edit did to the receipt, when it did anything. */
  receipt?: string;
};

const RECEIPT_REPLACED =
  "This edit replaced the receipt. Wait and claim with this waiterId from now on. The receipt from before no longer works, and a wait that still runs with it ends as edited.";

export function editedReceiptFields(
  edited: { ask: Pick<Ask, "id">; receipt?: EditedReceipt },
  callerActorId: string | undefined
): EditReceiptFields {
  const { ask, receipt } = edited;
  if (!receipt) return {};
  if (!receipt.renewed) return { receipt: receipt.reason };
  const waitCommand = backgroundWaitCommand(ask.id, receipt.waiterId, callerActorId);
  return {
    waiterId: receipt.waiterId,
    ...(waitCommand ? { waitCommand, waitNext: backgroundWaitSteps(waitCommand) } : {}),
    receipt: RECEIPT_REPLACED,
  };
}

/** Validate `metadata.operatorPresentation` when the edit names metadata. */
export function validateOperatorPresentationMetadataField(
  metadata: Record<string, unknown> | undefined
): void {
  if (metadata === undefined) return;
  try {
    assertOperatorPresentationMetadata(metadata);
  } catch (err: unknown) {
    throw new ValidationError(
      err instanceof Error ? err.message : "operatorPresentation metadata is invalid"
    );
  }
}

/**
 * Cross-field validation for `asks.edit` MCP params:
 *
 * 1. At least one editable field must be provided — an edit that touches
 *    nothing is a caller error caught at the parameter boundary, not a
 *    silent no-op.
 * 2. `metadata` must not contain forbidden keys (`__proto__`, `prototype`,
 *    `constructor`) — prototype-pollution hardening at the MCP boundary,
 *    aligned with the domain layer's `sanitizeMetadata` on the same
 *    `FORBIDDEN_METADATA_KEYS` policy constant (PR #1831 review,
 *    defense-in-depth at both layers).
 * 3. `metadata.operatorPresentation`, when present, must be a valid
 *    presentation payload or `{ readLinks: [] }` to clear the links.
 *
 * Exported for direct testing without the full command factory setup. The
 * `asks.edit` command's `validate` hook delegates to this function.
 *
 * @throws {ValidationError} when no editable field is provided, or when
 *         metadata contains a forbidden key
 */
export function validateAsksEditParams(
  params: Pick<EditAskContentParams, "title" | "question" | "options" | "contextRefs" | "metadata">
): void {
  if (providedEditableFields(params).length === 0) {
    throw new ValidationError(
      "asks.edit: at least one editable field (title, question, options, contextRefs, metadata) must be provided."
    );
  }
  if (params.metadata !== undefined) {
    const forbidden = Object.keys(params.metadata).filter((key) =>
      (FORBIDDEN_METADATA_KEYS as readonly string[]).includes(key)
    );
    if (forbidden.length > 0) {
      throw new ValidationError(
        `asks.edit: metadata contains forbidden key(s): ${forbidden.join(", ")}. ` +
          `The keys __proto__, prototype, and constructor are rejected (prototype-pollution hardening).`
      );
    }
    validateOperatorPresentationMetadataField(params.metadata);
  }
}
