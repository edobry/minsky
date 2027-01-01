import { sql, type SQLWrapper } from "drizzle-orm";
import {
  type AnyPgColumn,
  type PgTable,
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";

const OUTCOMES = ["offered", "held", "unknown", "recorded"] as const;

function identity(value: SQLWrapper) {
  return sql`(${value} IS NOT NULL AND ${value} <> ''
    AND ${value} !~ '^[[:space:]]|[[:space:]]$|[[:cntrl:]]')`;
}

function scope() {
  return {
    projectId: uuid("project_id").notNull(),
    registerId: uuid("register_id").notNull(),
    area: text("area").notNull(),
  };
}

type ReceiptKey<Name extends string, Kind extends string> = AnyPgColumn<{
  tableName: "supervisor_transfer_receipts";
  name: Name;
  columnType: Kind;
  notNull: true;
}>;

type TransferReceipts = PgTable & {
  registerId: ReceiptKey<"register_id", "PgUUID">;
  area: ReceiptKey<"area", "PgText">;
  revision: ReceiptKey<"revision", "PgBigInt53">;
  tenure: ReceiptKey<"tenure", "PgBigInt53">;
};

// Build and register these relations together with the immutable transfer
// receipts. The current pointer may move while obligations remain outstanding.
// The writer must lock that pointer, check register scope, holder, issuer and grant,
// and compare the expected revision in the transaction that appends these rows.
// A reference names protected evidence. It cannot confer authority on its reader.
export function createConductorDecisionTables(receipts: TransferReceipts) {
  const conductorDecisionsTable = pgTable(
    "conductor_decisions",
    {
      ...scope(),
      revision: bigint("revision", { mode: "number" }).notNull(),
      priorRevision: bigint("prior_revision", { mode: "number" }),
      operationId: text("operation_id").notNull(),
      appointmentRevision: bigint("appointment_revision", { mode: "number" }).notNull(),
      tenure: bigint("tenure", { mode: "number" }).notNull(),
      issuer: text("issuer").notNull(),
      generation: text("generation").notNull(),
      grantRef: text("grant_ref").notNull(),
      inputRef: text("input_ref").notNull(),
      resultRef: text("result_ref").notNull(),
      outcome: text("outcome", { enum: OUTCOMES }).notNull(),
      // One proposal per cycle. The reservation reference pins the job, resource,
      // slots, scoped requirement and cost evidence, independently of today's queue.
      useId: text("use_id"),
      reservationRef: text("reservation_ref"),
      workOwner: text("work_owner"),
      workTenure: text("work_tenure"),
      offeredAt: timestamp("offered_at", { withTimezone: true }),
      expiresAt: timestamp("expires_at", { withTimezone: true }),
      recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    },
    (t) => {
      const keys = [t.projectId, t.registerId, t.area] as const;
      return [
        primaryKey({ name: "conductor_decisions_pk", columns: [...keys, t.revision] }),
        foreignKey({ columns: [t.projectId], foreignColumns: [projectsTable.id] }),
        foreignKey({
          name: "conductor_appointment",
          columns: [t.registerId, t.area, t.appointmentRevision, t.tenure],
          foreignColumns: [receipts.registerId, receipts.area, receipts.revision, receipts.tenure],
        }),
        foreignKey({
          name: "conductor_previous_decision",
          columns: [...keys, t.priorRevision],
          foreignColumns: [...keys, t.revision],
        }),
        // A retried request finds its original result, even after a change of holder.
        // Compare the immutable input and authority before serving that result.
        unique("conductor_operation").on(...keys, t.operationId),
        unique("conductor_use").on(...keys, t.useId),
        unique("conductor_origin").on(...keys, t.revision, t.useId),
        check(
          "conductor_offer",
          sql`(${t.outcome} = 'offered' AND ${identity(t.useId)} AND ${identity(t.reservationRef)}
            AND ${identity(t.workOwner)} AND ${identity(t.workTenure)}
            AND ${t.offeredAt} IS NOT NULL AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > ${t.offeredAt})
          OR (${t.outcome} IN ('held', 'unknown', 'recorded')
            AND ${t.useId} IS NULL AND ${t.reservationRef} IS NULL
            AND ${t.workOwner} IS NULL AND ${t.workTenure} IS NULL
            AND ${t.offeredAt} IS NULL AND ${t.expiresAt} IS NULL)`
        ),
        check(
          "conductor_sequence",
          sql`${t.revision} BETWEEN 1 AND 9007199254740991
          AND ${t.appointmentRevision} BETWEEN 1 AND 9007199254740991
          AND ${t.tenure} BETWEEN 1 AND ${t.appointmentRevision}
          AND ((${t.revision} = 1 AND ${t.priorRevision} IS NULL)
            OR (${t.revision} > 1 AND ${t.priorRevision} IS NOT NULL
              AND ${t.priorRevision} = ${t.revision} - 1))`
        ),
        check(
          "conductor_identifiers",
          sql`${identity(t.area)} AND ${identity(t.operationId)}
          AND ${identity(t.inputRef)} AND ${identity(t.resultRef)}
          AND ${identity(t.issuer)} AND ${identity(t.generation)} AND ${identity(t.grantRef)}`
        ),
      ];
    }
  );

  const d = conductorDecisionsTable;
  const decisionKey = [d.projectId, d.registerId, d.area, d.revision] as const;
  const EVENTS = [
    "accepted",
    "started",
    "interrupted",
    "returned",
    "expired",
    "withdrawn",
    "declined",
  ] as const;

  // A single cycle can observe several events for the same use before deciding
  // what to offer next. Position preserves their order even at equal timestamps.
  // Recover the original issuer, grant, worker and tenure via the immutable offer.
  // The writer verifies that the evidence matches them and that the transition
  // is valid. The current appointment can record a return but never reissue it.
  const conductorWorkEventsTable = pgTable(
    "conductor_work_events",
    {
      ...scope(),
      revision: bigint("revision", { mode: "number" }).notNull(),
      position: integer("position").notNull(),
      originRevision: bigint("origin_revision", { mode: "number" }).notNull(),
      useId: text("use_id").notNull(),
      kind: text("kind", { enum: EVENTS }).notNull(),
      evidenceRef: text("evidence_ref").notNull(),
      exitRef: text("exit_ref"),
      observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    },
    (t) => {
      const keys = [t.projectId, t.registerId, t.area] as const;
      return [
        primaryKey({
          name: "conductor_work_events_pk",
          columns: [...keys, t.revision, t.position],
        }),
        foreignKey({
          name: "conductor_recording_decision",
          columns: [...keys, t.revision],
          foreignColumns: [...decisionKey],
        }),
        foreignKey({
          name: "conductor_original_use",
          columns: [...keys, t.originRevision, t.useId],
          foreignColumns: [...decisionKey, d.useId],
        }),
        unique("conductor_observation").on(...keys, t.useId, t.kind),
        uniqueIndex("conductor_single_terminal")
          .on(...keys, t.useId)
          .where(sql`${t.kind} IN ('returned', 'expired', 'withdrawn', 'declined')`),
        check(
          "conductor_return",
          sql`(${t.kind} = 'returned' AND ${identity(t.exitRef)})
          OR (${t.kind} IN ('accepted', 'started', 'interrupted', 'expired', 'withdrawn', 'declined')
            AND ${t.exitRef} IS NULL)`
        ),
        check(
          "conductor_event_order",
          sql`${t.revision} > ${t.originRevision} AND ${t.position} >= 0 AND ${identity(t.evidenceRef)}`
        ),
      ];
    }
  );

  // Insert all duties with their originating decision. A lost response is recovered
  // by decision revision, never by creating a new request under the next holder.
  // The protected duty pins recipient, intent and scope. Interchat owns message
  // data, transport attempts and delivery state. A missing receipt stays unresolved.
  const conductorMessageRefsTable = pgTable(
    "conductor_message_refs",
    {
      ...scope(),
      revision: bigint("revision", { mode: "number" }).notNull(),
      obligationId: text("obligation_id").notNull(),
      requestId: uuid("request_id").notNull(),
      dutyRef: text("duty_ref").notNull(),
    },
    (t) => {
      const keys = [t.projectId, t.registerId, t.area] as const;
      return [
        primaryKey({ name: "conductor_message_refs_pk", columns: [...keys, t.obligationId] }),
        unique("conductor_request").on(t.projectId, t.requestId),
        foreignKey({
          name: "conductor_message_origin",
          columns: [...keys, t.revision],
          foreignColumns: [...decisionKey],
        }),
        index("conductor_decision_messages").on(...keys, t.revision),
        check(
          "conductor_message_identity",
          sql`${identity(t.obligationId)} AND ${identity(t.dutyRef)}`
        ),
      ];
    }
  );

  return { conductorDecisionsTable, conductorWorkEventsTable, conductorMessageRefsTable };
}
