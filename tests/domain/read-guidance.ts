// The Codex root delivers an instruction to read the canonical rule before a
// decision. Require both the specific trigger and a usable local path before
// checking the same substantive passages as the other instruction files.
import { expect } from "bun:test";

export const PRINCIPAL_CONTEXT = "principal-context";

const ROUTES = {
  "key-workflows": "Before halting or deferring work read `key-workflows`.",
  [PRINCIPAL_CONTEXT]:
    "Before explaining unfamiliar terms or asking the operator for evidence read `principal-context`.",
  "claim-confidence": "Before drawing a conclusion from a negative result read `claim-confidence`.",
  "work-completion":
    "Before filing an Ask, pausing for an operator decision or waiting on a pending decision read `work-completion` and its section Blocking operator Asks.",
};

export function readGuidance(
  read: (path: string) => string,
  surface: string,
  rule: keyof typeof ROUTES
): string {
  const content = read(surface);
  if (surface !== "AGENTS.md") return content;
  expect(content).toContain("open `.minsky/rules/<id>.mdc` directly");
  expect(content).toContain(ROUTES[rule]);
  expect(content).toContain("Check the body and exceptions.");
  return read(`.minsky/rules/${rule}.mdc`);
}
