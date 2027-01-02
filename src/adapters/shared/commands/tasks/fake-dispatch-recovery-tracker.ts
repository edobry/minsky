import type {
  SubagentInvocationRecord,
  SubagentInvocationInsert,
  SubagentInvocationOutcome,
} from "@minsky/domain/storage/schemas/subagent-invocations-schema";

export const NOW = new Date("2026-07-17T12:00:00.000Z");

export class FakeTracker {
  private rows = new Map<string, SubagentInvocationRecord>();
  private nextId = 1;
  public recordedAttempts: Array<SubagentInvocationInsert & { attemptNumber: number }> = [];
  /** Every `recordSubagentInvocation` call this fake received (mt#2831 R1 — the original-row closeout). */
  public recordedInvocationCalls: SubagentInvocationInsert[] = [];
  /** Every `closeInvocations` call (mt#5610). */
  public closeCalls: Array<{ ids: string[]; endedAt: Date; note: string }> = [];

  seed(row: Partial<SubagentInvocationRecord> & { taskId: string }): SubagentInvocationRecord {
    const full: SubagentInvocationRecord = {
      id: row.id ?? `row-${this.nextId++}`,
      taskId: row.taskId,
      sessionId: row.sessionId ?? null,
      agentSessionId: row.agentSessionId ?? null,
      parentSessionId: row.parentSessionId ?? null,
      parentTaskId: row.parentTaskId ?? null,
      subagentSessionId: row.subagentSessionId ?? null,
      parentAgentSessionId: row.parentAgentSessionId ?? null,
      parentToolUseId: row.parentToolUseId ?? null,
      runtimeProvider: row.runtimeProvider ?? null,
      runtimeAttemptId: row.runtimeAttemptId ?? null,
      runtimeState: row.runtimeState ?? null,
      runtimeObservedAt: row.runtimeObservedAt ?? null,
      preparedAt: row.preparedAt ?? null,
      agentType: row.agentType ?? "implementer",
      suggestedModel: row.suggestedModel ?? null,
      actualModel: row.actualModel ?? null,
      startedAt: row.startedAt ?? NOW,
      endedAt: row.endedAt ?? null,
      durationMs: row.durationMs ?? null,
      toolUseCount: row.toolUseCount ?? null,
      totalTokens: row.totalTokens ?? null,
      outcome: row.outcome ?? ("crashed-no-output" as SubagentInvocationOutcome),
      errorSummary: row.errorSummary ?? null,
      summary: row.summary ?? null,
      prUrl: row.prUrl ?? null,
      lastCommitHash: row.lastCommitHash ?? null,
      handoffWritten: row.handoffWritten ?? null,
      resumedFromInvocationId: row.resumedFromInvocationId ?? null,
      attemptNumber: row.attemptNumber ?? 1,
    };
    this.rows.set(full.id, full);
    return full;
  }

  async getLatestInvocationForTask(taskId: string): Promise<SubagentInvocationRecord | null> {
    const matches = Array.from(this.rows.values())
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
    return matches[0] ?? null;
  }

  async getInvocationChainForTask(taskId: string): Promise<SubagentInvocationRecord[]> {
    return Array.from(this.rows.values())
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }

  async readInvocationChainForTask(taskId: string): Promise<SubagentInvocationRecord[] | null> {
    return this.getInvocationChainForTask(taskId);
  }

  /** mt#5610: mirrors the real UPDATE, which only touches rows that are still open. */
  async closeInvocations(input: {
    ids: string[];
    endedAt: Date;
    note: string;
  }): Promise<string[] | null> {
    this.closeCalls.push(input);
    const closed: string[] = [];
    for (const id of input.ids) {
      const existing = this.rows.get(id);
      if (!existing || existing.endedAt) continue;
      this.rows.set(id, { ...existing, endedAt: input.endedAt, summary: input.note });
      closed.push(id);
    }
    return closed;
  }

  async recordDispatchRecoveryAttempt(
    input: SubagentInvocationInsert & { resumedFromInvocationId: string; attemptNumber: number }
  ): Promise<string | null> {
    this.recordedAttempts.push(input);
    const row = this.seed({
      ...input,
      taskId: input.taskId,
      startedAt:
        input.startedAt instanceof Date ? input.startedAt : new Date(input.startedAt as never),
    });
    return row.id;
  }

  /**
   * mt#2831 R1: the command now closes out the ORIGINAL row (by `id`) before
   * inserting the resumed attempt. This fake mirrors the real tracker's
   * strong-binding UPDATE-by-id path closely enough for the command's tests:
   * when `input.id` matches an existing row, update it in place; otherwise
   * insert (matching the real tracker's fallback-to-insert behavior).
   */
  async recordSubagentInvocation(input: SubagentInvocationInsert): Promise<string | null> {
    this.recordedInvocationCalls.push(input);
    if (input.id && this.rows.has(input.id)) {
      const existing = this.rows.get(input.id) as SubagentInvocationRecord;
      const updated: SubagentInvocationRecord = {
        ...existing,
        ...input,
        id: existing.id,
        startedAt: existing.startedAt,
        endedAt:
          input.endedAt === undefined
            ? existing.endedAt
            : input.endedAt instanceof Date
              ? input.endedAt
              : input.endedAt
                ? new Date(input.endedAt as never)
                : null,
      } as SubagentInvocationRecord;
      this.rows.set(existing.id, updated);
      return existing.id;
    }
    const row = this.seed({
      ...input,
      taskId: input.taskId,
      startedAt:
        input.startedAt instanceof Date ? input.startedAt : new Date(input.startedAt as never),
    });
    return row.id;
  }
}
