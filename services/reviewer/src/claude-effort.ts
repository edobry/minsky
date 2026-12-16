/** Reasoning-effort levels the `claude` CLI accepts (`--effort`). */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];
