import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";
import {
  supervisorAppointmentsTable,
  supervisorRegistersTable,
  supervisorTransferReceiptsTable,
} from "./supervisor-register-schema";

const registers = getTableConfig(supervisorRegistersTable);
const appointments = getTableConfig(supervisorAppointmentsTable);
const receipts = getTableConfig(supervisorTransferReceiptsTable);
const register = "register_id";
const area = "area";
const revision = "revision";
const tenure = "tenure";
const position = [register, area, revision];
const dialect = new PgDialect();

function names(columns: readonly { name: string }[]) {
  return columns.map((column) => column.name);
}

function keys(table: ReturnType<typeof getTableConfig>) {
  return table.foreignKeys.map((foreignKey) => {
    const key = foreignKey.reference();
    return {
      local: names(key.columns),
      target: getTableName(key.foreignTable),
      remote: names(key.foreignColumns),
    };
  });
}

describe("supervisor register storage", () => {
  test("a shared register cannot be duplicated using null project IDs", () => {
    expect(registers.name).toBe("supervisor_registers");
    expect(supervisorRegistersTable.id.primary).toBe(true);
    expect(supervisorRegistersTable.projectId.notNull).toBe(false);
    expect(registers.foreignKeys[0]?.reference().foreignTable).toBe(projectsTable);
    expect(registers.uniqueConstraints.map((u) => [names(u.columns), u.nullsNotDistinct])).toEqual([
      [["project_id"], true],
    ]);
    expect(supervisorRegistersTable.scope.enumValues).toEqual(["shared", "project"]);
  });

  test("the sole current pointer names an exact receipt in the same register and area", () => {
    expect(appointments.name).toBe("supervisor_appointments");
    expect(appointments.primaryKeys.map((key) => names(key.columns))).toEqual([[register, area]]);
    expect(names(appointments.columns)).toEqual(position);
    expect(appointments.columns.every((column) => column.notNull)).toBe(true);
    expect(keys(appointments)).toContainEqual({
      local: position,
      target: receipts.name,
      remote: position,
    });
  });

  test("one revision per area and one outcome per operation across the whole register", () => {
    expect(receipts.name).toBe("supervisor_transfer_receipts");
    expect(receipts.primaryKeys.map((key) => names(key.columns))).toEqual([position]);
    expect(receipts.uniqueConstraints.map((key) => names(key.columns))).toContainEqual([
      register,
      "operation_id",
    ]);
    expect(supervisorTransferReceiptsTable.operationId.notNull).toBe(true);
    expect(keys(receipts)).toContainEqual({
      local: [register],
      target: registers.name,
      remote: ["id"],
    });
  });

  test("each predecessor is pinned to the same area, exact revision and prior tenure", () => {
    const predecessor = [...position, tenure];
    expect(receipts.uniqueConstraints.map((key) => names(key.columns))).toContainEqual(predecessor);
    expect(keys(receipts)).toContainEqual({
      local: [register, area, "prior_revision", "prior_tenure"],
      target: receipts.name,
      remote: predecessor,
    });
    expect(supervisorTransferReceiptsTable.tenure.notNull).toBe(true);
    expect(supervisorTransferReceiptsTable.priorTenure.notNull).toBe(false);
    expect(supervisorTransferReceiptsTable.recordedAt.hasDefault).toBe(false);
  });

  test("only typed state and references are retained, including actorless legacy evidence", () => {
    expect(names(receipts.columns).sort()).toEqual(
      [
        ...position,
        tenure,
        "prior_revision",
        "prior_tenure",
        "operation_id",
        "operation",
        "phase",
        "holder_app",
        "holder_id",
        "nominee_app",
        "nominee_id",
        "handover_ref",
        "actor_kind",
        "actor_app",
        "actor_id",
        "request_ref",
        "evidence_ref",
        "recorded_at",
      ].sort()
    );
    expect(supervisorTransferReceiptsTable.actorKind.enumValues).toEqual([
      "conversation",
      "operator",
      "legacy",
    ]);
    expect(supervisorTransferReceiptsTable.phase.enumValues).toEqual([
      "active",
      "preparing",
      "released",
    ]);
    expect(supervisorTransferReceiptsTable.holderApp.enumValues).toEqual([
      "claude",
      "antigravity",
      "codex",
      "grok",
    ]);
    expect(supervisorTransferReceiptsTable.actorId.notNull).toBe(false);
    expect(supervisorTransferReceiptsTable.evidenceRef.notNull).toBe(true);
    expect(supervisorTransferReceiptsTable.requestRef.notNull).toBe(true);
  });

  test("phase, grant provenance and sequence checks compile as database constraints", () => {
    const checks = [...registers.checks, ...receipts.checks];
    const byName = new Map(checks.map((c) => [c.name, dialect.sqlToQuery(c.value)]));
    expect([...byName.keys()].sort()).toEqual([
      "supervisor_actor",
      "supervisor_identity",
      "supervisor_phase",
      "supervisor_register_scope",
      "supervisor_sequence",
      "supervisor_transition",
    ]);
    for (const query of byName.values()) {
      expect(query.params).toHaveLength(0);
    }
    expect(byName.get("supervisor_sequence")?.sql).toContain(String(Number.MAX_SAFE_INTEGER));
    expect(byName.get("supervisor_phase")?.sql).toContain("'released'");
    expect(byName.get("supervisor_actor")?.sql).toContain("'legacy'");
    expect(byName.get("supervisor_transition")?.sql).toContain("'claim'");
  });

  test("schema is registered in drizzle.pg.config.ts", async () => {
    const config = await import("../../../../../drizzle.pg.config");
    expect(config.default.schema).toContain(
      "./packages/domain/src/storage/schemas/supervisor-register-schema.ts"
    );
  });
});
