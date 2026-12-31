/** Why the person receiving a decision is needed, and the current work it affects. */
export interface OperatorNeed {
  whyOperator: string;
  whyNow: string;
}

export const OPERATOR_NEED_KEY = "operatorNeed";

export function readOperatorNeed(metadata: unknown): OperatorNeed | undefined {
  if (!metadata || typeof metadata !== "object") return;
  const need = (metadata as Record<string, unknown>)[OPERATOR_NEED_KEY];
  if (!need || typeof need !== "object") return;
  const { whyOperator, whyNow } = need as Partial<OperatorNeed>;
  if (typeof whyOperator !== "string" || typeof whyNow !== "string") return;
  if (!whyOperator.trim() || !whyNow.trim()) return;
  return { whyOperator: whyOperator.trim(), whyNow: whyNow.trim() };
}
