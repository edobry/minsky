import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { ProvenanceService } from "./provenance-service";
import type { AuthorshipJudge, AuthorshipJudgment } from "./authorship-judge";
import type { AgentTranscriptService } from "./transcript-service";

const judgment: AuthorshipJudgment = {
  tier: 2,
  rationale: "fixture",
  substantiveHumanInput: "fixture",
  trajectoryChanges: [],
};

describe("PR provenance storage", () => {
  test("rejects ambiguous PRs before reading, creating or updating any rows", async () => {
    const requiredFormat = "host/owner/repo#number";
    const service = new ProvenanceService({} as PostgresJsDatabase);
    await expect(service.getProvenanceForArtifact("42", "pr")).rejects.toThrow(requiredFormat);
    await expect(
      service.createProvenanceRecord({ artifactId: "42", artifactType: "pr" })
    ).rejects.toThrow(requiredFormat);
    await expect(service.updateWithJudgment("42", "pr", judgment)).rejects.toThrow(requiredFormat);
  });

  test("both queries bind the whole key and type, leaving commits alone", async () => {
    const queries: unknown[][] = [];
    const db = {
      select: () => db,
      from: () => db,
      update: () => db,
      set: () => db,
      where: (predicate: SQL) => {
        queries.push(new PgDialect().sqlToQuery(predicate).params);
        return db;
      },
      limit: async () => [],
    };
    const service = new ProvenanceService(db as unknown as PostgresJsDatabase);
    await service.getProvenanceForArtifact("github.com/a/example#42", "pr");
    await service.updateWithJudgment("github.com/b/example#42", "pr", judgment);
    await service.getProvenanceForArtifact("abc123", "commit");
    expect(queries).toEqual([
      ["github.com/a/example#42", "pr"],
      ["github.com/b/example#42", "pr"],
      ["abc123", "commit"],
    ]);
  });

  test("recomputing two historical PRs numbered 42 writes only each selected row", async () => {
    const records = ["a", "b"].map((id) => ({
      id,
      artifactId: "42",
      artifactType: "pr",
      sessionId: id,
    }));
    const updates: unknown[][] = [];
    const db = {
      select: (columns?: unknown) => ({
        from: () => ({
          where: () =>
            columns
              ? { orderBy: () => ({ limit: async () => [{ agentSessionId: "fixture" }] }) }
              : records,
        }),
      }),
      update: () => ({
        set: () => ({
          where: (predicate: SQL) => updates.push(new PgDialect().sqlToQuery(predicate).params),
        }),
      }),
    };
    const service = new ProvenanceService(db as unknown as PostgresJsDatabase);
    const result = await service.recomputeAll({
      dryRun: false,
      judge: { evaluateTranscript: async () => judgment } as unknown as AuthorshipJudge,
      transcriptService: {
        getTranscript: async () => ["fixture"],
      } as unknown as AgentTranscriptService,
    });
    expect(result.errors).toBe(0);
    expect(updates).toEqual([["a"], ["b"]]);
  });
});
