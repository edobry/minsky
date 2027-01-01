import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { ProvenanceService } from "./provenance-service";
import type { AuthorshipJudge, AuthorshipJudgment } from "./authorship-judge";
import type { AgentTranscriptService } from "./transcript-service";

const SECOND_PR = "github.com/b/example#42";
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
    await expect(service.updateWithJudgment("42", "pr", judgment, "selected")).rejects.toThrow(
      requiredFormat
    );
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
      returning: async () => [{ id: "selected", tier: judgment.tier }],
    };
    const service = new ProvenanceService(db as unknown as PostgresJsDatabase);
    await service.getProvenanceForArtifact("github.com/a/example#42", "pr");
    // A second same-key row may arrive while the model runs. Only the selection may change.
    await service.updateWithJudgment(SECOND_PR, "pr", judgment, "selected");
    await service.getProvenanceForArtifact("abc123", "commit");
    expect(queries).toEqual([
      ["github.com/a/example#42", "pr"],
      [SECOND_PR, "pr", "selected"],
      ["abc123", "commit"],
    ]);
  });

  test("a removed selection cannot report a successful judgment", async () => {
    const db = { update: () => db, set: () => db, where: () => db, returning: async () => [] };
    const service = new ProvenanceService(db as unknown as PostgresJsDatabase);
    await expect(service.updateWithJudgment(SECOND_PR, "pr", judgment, "gone")).rejects.toThrow(
      "selected provenance row"
    );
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
          where: (predicate: SQL) => {
            const params = new PgDialect().sqlToQuery(predicate).params;
            updates.push(params);
            return { returning: async () => [{ id: params[0], tier: judgment.tier }] };
          },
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
