import type { Original } from "./types";

export const PROJECT = "10101010-0000-4000-8000-000000000001";
export const REQUEST = "10101010-0000-4000-8000-000000000002";
export const ATTEMPT = "10101010-0000-4000-8000-000000000003";
export const FROM = "10101010-0000-4000-8000-000000000004";
export const TO = "10101010-0000-4000-8000-000000000005";
export const SINCE = "2026-12-25T00:00:00.000Z";
export const TURN = "turn-a";
export const ITEM = "item-a";
export const TEXT = "Hold orders 🐾\nKeep  two spaces and e\u0301.";
export function example(): Original {
  return {
    binding: {
      projectId: PROJECT,
      requestId: REQUEST,
      attemptId: ATTEMPT,
      scope: "orders",
      revision: "version-a",
      sender: { chat: "Rules supervisor", holder: FROM, since: SINCE, tenure: 1 },
      recipient: { chat: "Tests and CI supervisor", holder: TO, since: SINCE, tenure: 7 },
      expiresAtMs: Date.parse("2026-12-26T00:00:00Z"),
    },
    body: TEXT,
    presentation: { kind: "full" },
  };
}

export const GENERATION = "10101010-0000-4000-8000-000000000006";
export const NOW = Date.parse(SINCE);
export function owner(holder: string, since = SINCE) {
  return { holder, since, app: "codex", phase: "active", log: [] };
}

export function register() {
  return { rules: owner(FROM), "tests-ci": owner(TO) };
}
