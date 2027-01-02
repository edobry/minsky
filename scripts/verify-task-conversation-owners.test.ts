import { expect, test } from "bun:test";
import * as fixture from "./verify-task-conversation-owners";

test("the ownership exercise starts from the project's constrained task and package schema", async () => {
  const sql = await fixture.baselineSql();
  for (const name of [
    "projects",
    "tasks",
    "task_specs",
    "work_package_members",
    "work_package_transfers",
    "system_events",
  ]) {
    expect(sql).toContain(`CREATE TABLE "${name}"`);
  }
  // The baseline must reject invalid projects and task states. A hand-written
  // text column would let the very same fixtures pass with impossible data.
  expect(sql).toMatch(/FOREIGN KEY\s*\("project_id"\)\s*REFERENCES (?:"public"\.)?"projects"/);
  expect(sql).toContain('"status" "task_status"');
  expect(sql).toContain('"event_type" "system_event_type"');
  expect(sql).toContain('PRIMARY KEY("package_task_id","seq")');
  // Only the separately generated migration may introduce the owner table.
  expect(sql).not.toContain('"task_conversation_owners"');
});
