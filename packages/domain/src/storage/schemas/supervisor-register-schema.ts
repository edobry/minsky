import { sql, type SQLWrapper } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";

const APPS = ["claude", "antigravity", "codex", "grok"] as const;
const PHASES = ["active", "preparing", "released"] as const;
const ACTORS = ["conversation", "operator", "legacy"] as const;
const OPERATIONS = [
  "enroll",
  "import",
  "prepare",
  "cancel",
  "release",
  "claim",
  "recover",
] as const;

// A CHECK accepts SQL NULL. Make required identities explicitly present and keep
// whitespace and line breaks from turning one app's opaque ID into another.
function identity(value: SQLWrapper) {
  return sql`(${value} IS NOT NULL AND ${value} <> ''
    AND ${value} !~ '^[[:space:]]|[[:space:]]$|[[:cntrl:]]')`;
}

function conversation(app: SQLWrapper, id: SQLWrapper) {
  return sql`(${app} IN ('claude', 'antigravity', 'codex', 'grok') AND ${identity(id)}) IS TRUE`;
}

/** One shared register for this installation. Project registers use the stable project UUID. */
export const supervisorRegistersTable = pgTable(
  "supervisor_registers",
  {
    id: uuid("id").primaryKey(),
    scope: text("scope", { enum: ["shared", "project"] }).notNull(),
    projectId: uuid("project_id").references(() => projectsTable.id),
  },
  (t) => [
    unique("supervisor_register_project").on(t.projectId).nullsNotDistinct(),
    check(
      "supervisor_register_scope",
      sql`(${t.scope} = 'shared' AND ${t.projectId} IS NULL)
        OR (${t.scope} = 'project' AND ${t.projectId} IS NOT NULL)`
    ),
  ]
);

/**
 * A committed operation records its resulting appointment exactly once. The
 * predecessor identifies the complete prior state, even for a cancellation.
 * References identify sealed evidence, never a body, grant or bearer token.
 * Imported evidence does not attribute old actions to the importer.
 */
export const supervisorTransferReceiptsTable = pgTable(
  "supervisor_transfer_receipts",
  {
    registerId: uuid("register_id")
      .notNull()
      .references(() => supervisorRegistersTable.id),
    area: text("area").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    tenure: bigint("tenure", { mode: "number" }).notNull(),
    priorRevision: bigint("prior_revision", { mode: "number" }),
    priorTenure: bigint("prior_tenure", { mode: "number" }),
    operationId: text("operation_id").notNull(),
    operation: text("operation", { enum: OPERATIONS }).notNull(),
    phase: text("phase", { enum: PHASES }).notNull(),
    holderApp: text("holder_app", { enum: APPS }),
    holderId: text("holder_id"),
    nomineeApp: text("nominee_app", { enum: APPS }),
    nomineeId: text("nominee_id"),
    handoverRef: text("handover_ref"),
    actorKind: text("actor_kind", { enum: ACTORS }).notNull(),
    actorApp: text("actor_app", { enum: APPS }),
    actorId: text("actor_id"),
    requestRef: text("request_ref").notNull(),
    evidenceRef: text("evidence_ref").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (t) => {
    const holder = conversation(t.holderApp, t.holderId);
    const nominee = conversation(t.nomineeApp, t.nomineeId);
    const incumbent = sql`${t.actorApp} = ${t.holderApp} AND ${t.actorId} = ${t.holderId}`;
    return [
      primaryKey({ columns: [t.registerId, t.area, t.revision] }),
      unique("supervisor_once_per_register").on(t.registerId, t.operationId),
      unique("supervisor_position").on(t.registerId, t.area, t.revision, t.tenure),
      foreignKey({
        name: "supervisor_predecessor",
        columns: [t.registerId, t.area, t.priorRevision, t.priorTenure],
        foreignColumns: [t.registerId, t.area, t.revision, t.tenure],
      }),
      check(
        "supervisor_identity",
        sql`${identity(t.area)} AND ${identity(t.operationId)}
          AND ${identity(t.requestRef)} AND ${identity(t.evidenceRef)}`
      ),
      check(
        "supervisor_sequence",
        sql`${t.revision} BETWEEN 1 AND 9007199254740991
          AND ${t.tenure} BETWEEN 1 AND ${t.revision}
          AND ((${t.revision} = 1 AND ${t.priorRevision} IS NULL AND ${t.priorTenure} IS NULL)
            OR (${t.revision} > 1 AND ${t.priorRevision} IS NOT NULL AND ${t.priorTenure} IS NOT NULL
              AND ${t.priorRevision} = ${t.revision} - 1))`
      ),
      check(
        "supervisor_phase",
        sql`CASE ${t.phase}
          WHEN 'active' THEN ${holder} AND ${t.nomineeApp} IS NULL
            AND ${t.nomineeId} IS NULL AND ${t.handoverRef} IS NULL
          WHEN 'preparing' THEN ${holder} AND ${nominee}
            AND ${t.nomineeId} <> ${t.holderId} AND ${t.handoverRef} IS NULL
          WHEN 'released' THEN ${t.holderId} IS NULL AND ${t.holderApp} IS NULL
            AND ${nominee} AND ${identity(t.handoverRef)}
          ELSE false END IS TRUE`
      ),
      check(
        "supervisor_actor",
        sql`CASE ${t.actorKind}
          WHEN 'legacy' THEN ${t.operation} = 'import'
            AND ${t.actorApp} IS NULL AND ${t.actorId} IS NULL
          WHEN 'operator' THEN ${t.operation} IN ('enroll', 'recover')
            AND ${t.actorApp} IS NULL AND ${identity(t.actorId)}
          WHEN 'conversation' THEN ${conversation(t.actorApp, t.actorId)}
            AND (${t.operation} = 'release'
              OR (${t.operation} IN ('prepare', 'cancel', 'claim') AND ${incumbent}))
          ELSE false END IS TRUE`
      ),
      check(
        "supervisor_transition",
        sql`CASE ${t.operation}
          WHEN 'import' THEN ${t.revision} = 1
          WHEN 'enroll' THEN ${t.revision} = 1 AND ${t.phase} = 'active'
          WHEN 'prepare' THEN ${t.phase} = 'preparing' AND ${t.tenure} = ${t.priorTenure}
          WHEN 'cancel' THEN ${t.phase} = 'active' AND ${t.tenure} = ${t.priorTenure}
          WHEN 'release' THEN ${t.phase} = 'released' AND ${t.tenure} = ${t.priorTenure} + 1
          WHEN 'claim' THEN ${t.phase} = 'active' AND ${t.tenure} = ${t.priorTenure} + 1
          WHEN 'recover' THEN ${t.phase} = 'active' AND ${t.tenure} = ${t.priorTenure} + 1
          ELSE false END IS TRUE`
      ),
    ];
  }
);

/**
 * The current row is the per-area lock target. Store a pointer instead of a
 * second copy of the holder. The writer must commit both rows together and
 * prove the new position is the latest accepted transition.
 */
export const supervisorAppointmentsTable = pgTable(
  "supervisor_appointments",
  {
    registerId: uuid("register_id").notNull(),
    area: text("area").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.registerId, t.area] }),
    foreignKey({
      name: "supervisor_current_receipt",
      columns: [t.registerId, t.area, t.revision],
      foreignColumns: [
        supervisorTransferReceiptsTable.registerId,
        supervisorTransferReceiptsTable.area,
        supervisorTransferReceiptsTable.revision,
      ],
    }),
  ]
);
