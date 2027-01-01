/**
 * Exercise the AuthorshipJudge schema round trip with a supplied JSONL transcript.
 * Use a disposable database with exactly one scoped PR row for the selected key
 * and a workspace ID. Execution needs permission for the input, Anthropic call
 * and database writes. It ingests a synthetic conversation and updates the PR tier.
 *
 * Preview the target without reading the transcript or calling a model
 *   bun scripts/test-provenance-e2e.ts github.com/org/repo#42 fixture.jsonl
 * Run the paid check only with separate approval
 *   bun scripts/test-provenance-e2e.ts github.com/org/repo#42 fixture.jsonl --execute
 */
import "reflect-metadata";
import { setupConfiguration } from "@minsky/domain/config-setup";
import { getConfiguration } from "@minsky/domain/configuration/index";
import { PersistenceService } from "@minsky/domain/persistence/service";
import { AuthorshipJudge } from "@minsky/domain/provenance/authorship-judge";
import { createCompletionService } from "@minsky/domain/ai/service-factory";
import type { ResolvedConfig } from "@minsky/domain/configuration/types";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { parseRequest, runCheck } from "./lib/provenance-harness";

const request = parseRequest(process.argv.slice(2));
await setupConfiguration();
const persistence = new PersistenceService();
await persistence.initialize();
const provider = persistence.getProvider() as SqlCapablePersistenceProvider;
try {
  const db = await provider.getDatabaseConnection();
  if (!db) throw new Error("No database connection");
  const judge = request.execute
    ? new AuthorshipJudge(createCompletionService(getConfiguration() as ResolvedConfig))
    : undefined;
  const result = await runCheck(db, request, judge);
  if (!request.execute) {
    console.log(
      "Preview only. --execute will store a transcript, call Anthropic and update the PR tier."
    );
  }
  console.log(result);
} finally {
  await provider.close();
}
