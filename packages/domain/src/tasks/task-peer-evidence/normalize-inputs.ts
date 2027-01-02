import { normalizeTaskSubjectId } from "../../presence/normalize";
import { validateQualifiedTaskId } from "../task-id-utils";

export interface NormalizedPeerEvidenceInput {
  inputIndex: number;
  input: string;
  qualifiedTaskId: string | null;
  presenceSubjectId: string | null;
  invalidInput?: string;
}

/**
 * Map each caller-supplied id to storage keys, preserving order and duplicates.
 */
export function normalizePeerEvidenceInputs(
  rawIds: readonly string[]
): NormalizedPeerEvidenceInput[] {
  return rawIds.map((raw, inputIndex) => {
    const input = typeof raw === "string" ? raw.trim() : "";
    if (!input) {
      return {
        inputIndex,
        input: String(raw ?? ""),
        qualifiedTaskId: null,
        presenceSubjectId: null,
        invalidInput: "empty",
      };
    }
    const qualifiedTaskId = validateQualifiedTaskId(input);
    const presenceSubjectId = normalizeTaskSubjectId(input);
    if (!qualifiedTaskId || !presenceSubjectId) {
      return {
        inputIndex,
        input,
        qualifiedTaskId: null,
        presenceSubjectId: null,
        invalidInput: "unrecognized",
      };
    }
    return { inputIndex, input, qualifiedTaskId, presenceSubjectId };
  });
}

export function uniquePresenceSubjectIds(rows: readonly NormalizedPeerEvidenceInput[]): string[] {
  return [
    ...new Set(rows.map((r) => r.presenceSubjectId).filter((id): id is string => Boolean(id))),
  ];
}

export function uniqueQualifiedTaskIds(rows: readonly NormalizedPeerEvidenceInput[]): string[] {
  return [...new Set(rows.map((r) => r.qualifiedTaskId).filter((id): id is string => Boolean(id)))];
}
