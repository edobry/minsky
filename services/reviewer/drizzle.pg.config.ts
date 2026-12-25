/**
 * Drizzle Kit config for the reviewer service.
 *
 * Owns ONLY reviewer-side schemas. Outputs migrations to
 * services/reviewer/migrations/pg/ — independent of the root Minsky
 * migration folder (src/domain/storage/migrations/pg/).
 *
 * It names no database, because only `generate` uses it, and that compares files. So no command
 * with this config can reach a database by accident. Migrations go through scripts/migrate.ts.
 */

import type { Config } from "drizzle-kit";

export default {
  schema: [
    "./src/db/schemas/convergence-metrics-schema.ts",
    "./src/db/schemas/webhook-events-schema.ts",
    "./src/db/schemas/inflight-reviews-schema.ts",
    "./src/db/schemas/review-timing-schema.ts",
    "./src/db/schemas/submission-failures-schema.ts",
    "./src/db/schemas/findings-schema.ts",
    "./src/db/schemas/review-evidence-schema.ts",
  ],
  out: "./migrations/pg",
  dialect: "postgresql",
} satisfies Config;
