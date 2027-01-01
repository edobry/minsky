/**
 * Implementation-dispatch holds that withhold commit, push, or pull-request steps (mt#6886).
 */

export type ImplementationHoldStep = "commit" | "push" | "pull request";

const STEP_ORDER: readonly ImplementationHoldStep[] = ["commit", "push", "pull request"];

const PROHIBITION = /\b(?:do not(?: ever)?|don't|never|must not|should not)\b/gi;

export interface ImplementationHoldInput {
  instructions: string;
  intent?: string;
  type?: string;
  principalHoldQuote?: string;
}

export interface AuthorizedImplementationHold {
  quote: string;
  steps: ImplementationHoldStep[];
}

function skipHoldCheck(params: ImplementationHoldInput): boolean {
  return (
    params.intent === "read-only" ||
    params.intent === "parent-publishes" ||
    params.type === "review" ||
    params.type === "audit"
  );
}

function clauseAfter(text: string, start: number): string {
  const window = text.slice(start, start + 160);
  return window.split(/[.!?\n]/)[0] ?? window;
}

function stepsInClause(clause: string): ImplementationHoldStep[] {
  const found = new Set<ImplementationHoldStep>();
  if (/\bcommit(?:ting)?\b/i.test(clause) || /\bdirty\b/i.test(clause)) found.add("commit");
  if (/\bpush(?:ing)?\b/i.test(clause)) found.add("push");
  if (/\b(?:pull requests?|prs?)\b/i.test(clause)) found.add("pull request");
  return STEP_ORDER.filter((step) => found.has(step));
}

export function withheldImplementationSteps(instructions: string): ImplementationHoldStep[] {
  const found = new Set<ImplementationHoldStep>();
  if (
    /\bleave the workspace dirty\b/i.test(instructions) ||
    /\bwithout committing\b/i.test(instructions)
  ) {
    found.add("commit");
  }
  const prohibition = new RegExp(PROHIBITION.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = prohibition.exec(instructions))) {
    for (const step of stepsInClause(clauseAfter(instructions, match.index))) {
      found.add(step);
    }
  }
  return STEP_ORDER.filter((step) => found.has(step));
}

export function withheldImplementationStep(instructions: string): string | undefined {
  return withheldImplementationSteps(instructions)[0];
}

function quoteCoversStep(quote: string, step: ImplementationHoldStep): boolean {
  if (step === "commit") return /\bcommit/i.test(quote) || /\bdirty\b/i.test(quote);
  if (step === "push") return /\bpush/i.test(quote);
  return /\bpull request\b/i.test(quote) || /\bprs?\b/i.test(quote);
}

export function uncoveredHoldSteps(
  quote: string,
  steps: readonly ImplementationHoldStep[]
): ImplementationHoldStep[] {
  return steps.filter((step) => !quoteCoversStep(quote, step));
}

export function refuseUnauthorizedImplementationHold(params: ImplementationHoldInput): void {
  if (skipHoldCheck(params)) return;
  const steps = withheldImplementationSteps(params.instructions);
  if (steps.length === 0) return;
  const quote = params.principalHoldQuote?.trim() ?? "";
  if (!quote) {
    throw new Error(
      `Implementation dispatch instructions withhold ${steps.join(", ")}. ` +
        "Keep commit, push, and pull-request steps unless the call carries a " +
        "principal-quoted authorization for that hold."
    );
  }
  const uncovered = uncoveredHoldSteps(quote, steps);
  if (uncovered.length > 0) {
    throw new Error(
      `Implementation dispatch instructions withhold ${steps.join(", ")}. ` +
        `The principal-quoted authorization does not cover ${uncovered.join(", ")}.`
    );
  }
}

export function authorizedImplementationHold(
  params: ImplementationHoldInput
): AuthorizedImplementationHold | undefined {
  if (skipHoldCheck(params)) return undefined;
  const steps = withheldImplementationSteps(params.instructions);
  const quote = params.principalHoldQuote?.trim() ?? "";
  if (steps.length === 0 || !quote || uncoveredHoldSteps(quote, steps).length > 0) {
    return undefined;
  }
  return { quote, steps };
}

export function renderAuthorizedHoldSection(hold: AuthorizedImplementationHold): string {
  return `
## Principal-authorized hold

The principal authorized withholding: ${hold.steps.join(", ")}.
Quoted authorization: "${hold.quote}"
Follow that hold. Do not perform the withheld steps.`;
}
