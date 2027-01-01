import { computeArgFingerprint } from "../transcripts/tool-call-projection-fields";
import type { CommandInputCounts, CommandRecurrence } from "./types";

export const DEFAULT_COMMAND_SUPPORT = { minFrequency: 3, minSessions: 2 } as const;
type Floors = { minFrequency: number; minSessions: number };

interface Occurrences {
  calls: number;
  conversations: Set<string>;
}

/**
 * A key is either a full projected input or the exact text in a local sample.
 * Never mix the two or pool sources. Only counts leave the accumulator.
 */
export class InputRecurrence {
  private readonly groups = new Map<string, Occurrences>();
  private readonly conversations = new Set<string>();
  private observed = 0;
  private comparable = 0;

  add(conversation: string, key: string | null): void {
    this.observed++;
    if (key === null || typeof conversation !== "string" || !conversation.trim()) return;
    this.comparable++;
    this.conversations.add(conversation);
    let group = this.groups.get(key);
    if (!group) {
      group = { calls: 0, conversations: new Set() };
      this.groups.set(key, group);
    }
    group.calls++;
    group.conversations.add(conversation);
  }

  counts({ minFrequency, minSessions }: Floors): CommandInputCounts {
    let recurringInputs = 0;
    let recurringCalls = 0;
    const recurringConversations = new Set<string>();
    for (const group of this.groups.values()) {
      if (group.calls < minFrequency || group.conversations.size < minSessions) continue;
      recurringInputs++;
      recurringCalls += group.calls;
      for (const id of group.conversations) recurringConversations.add(id);
    }
    return {
      observedCalls: this.observed,
      comparableCalls: this.comparable,
      unsupportedCalls: this.observed - this.comparable,
      conversations: this.conversations.size,
      distinctInputs: this.groups.size,
      recurringInputs,
      recurringCalls,
      recurringConversations: recurringConversations.size,
    };
  }
}

interface ProjectedCall {
  agentSessionId: string;
  server: string | null;
  toolName: string;
  argFingerprint: string;
}

// The projector hashes even absent inputs. Known empty markers must not look like
// popular commands. Other well-formed hashes cannot tell us what the input contained.
const EMPTY_INPUTS = new Set([null, {}, [], "", { command: "" }].map(computeArgFingerprint));

/** Count each projected call once, independently of all n-gram windows and proposal caps. */
export function measureProjectedCommands(
  rows: readonly ProjectedCall[],
  floors: Floors
): CommandRecurrence {
  const bash = new InputRecurrence();
  const exec = new InputRecurrence();
  for (const { agentSessionId, server, toolName, argFingerprint } of rows) {
    if (toolName !== "Bash" && toolName !== "session_exec") continue;
    const builtIn = toolName === "Bash";
    const sourceMatches = builtIn ? server === null : server === "minsky";
    const known =
      sourceMatches &&
      typeof argFingerprint === "string" &&
      /^[a-f0-9]{16}$/.test(argFingerprint) &&
      !EMPTY_INPUTS.has(argFingerprint);
    const target = builtIn ? bash : exec;
    target.add(agentSessionId, known ? argFingerprint : null);
  }
  return {
    projectedCalls: rows.length,
    minFrequency: floors.minFrequency,
    minConversations: floors.minSessions,
    Bash: bash.counts(floors),
    session_exec: exec.counts(floors),
  };
}
