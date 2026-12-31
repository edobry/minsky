import { describe, expect, test } from "bun:test";

import {
  readWorkerRecord,
  workerReports,
  writeWorkerRecord,
  type WorkerRecord,
} from "./worker-record";

const RECORD: WorkerRecord = {
  sessionId: "session_01InventedForTests",
  machine: "claude-cloud-0a1b2c3d",
  workspaceId: "11111111-2222-3333-4444-555555555555",
  assignedAt: "2026-12-31T21:00:00.000Z",
  reportsBefore: 0,
  wasInReview: false,
};
const LINE =
  "- Claude session session_01InventedForTests " +
  "(https://claude.ai/code/session_01InventedForTests) · machine claude-cloud-0a1b2c3d · " +
  "workspace 11111111-2222-3333-4444-555555555555 · assigned 2026-12-31T21:00:00.000Z · " +
  "reports before: 0";

const SPEC = "## Summary\n\nAn invented task.\n\n## Scope\n\nSmall.";

describe("the cloud worker's line in a task's text", () => {
  test("is added at the end, with every other byte kept", () => {
    const written = writeWorkerRecord(SPEC, RECORD);

    expect(written).toBe(`${SPEC}\n\n## Cloud worker\n\n${LINE}\n`);
    expect(readWorkerRecord(written)).toEqual({ kind: "record", record: RECORD });
  });

  test("survives an edit of the text around it", () => {
    const edited = `# Title\n\n${writeWorkerRecord(SPEC, RECORD).replace(
      LINE,
      `A note by a person.\n\n${LINE}\n\nAnother one.`
    )}\n## Worker report, 2026-12-31T22:00:00Z\n\nDone.\n`;

    expect(readWorkerRecord(edited)).toEqual({ kind: "record", record: RECORD });
  });

  test("is replaced where it stands, and nothing else changes", () => {
    const before = `${writeWorkerRecord(SPEC, RECORD)}\n## After\n\nKept.\n`;
    const next = { ...RECORD, assignedAt: undefined, reportsBefore: 2, wasInReview: true };

    const written = writeWorkerRecord(before, next);

    expect(written).toBe(
      before.replace(
        "assigned 2026-12-31T21:00:00.000Z · reports before: 0",
        "assigned not yet · reports before: 2 · was IN-REVIEW"
      )
    );
    expect(readWorkerRecord(written)).toEqual({ kind: "record", record: next });
  });

  test("is not taken from a code block", () => {
    const quoted = `${SPEC}\n\n\`\`\`\n## Cloud worker\n\n${LINE}\n\`\`\`\n`;

    expect(readWorkerRecord(quoted)).toEqual({ kind: "none" });
  });

  test("that cannot be read is told apart from none", () => {
    expect(readWorkerRecord(SPEC)).toEqual({ kind: "none" });
    expect(readWorkerRecord(`${SPEC}\n\n## Cloud worker\n\nsomething else\n`)).toEqual({
      kind: "unreadable",
    });
  });
});

describe("workerReports", () => {
  test("gives each report section, in the order of the text", () => {
    const spec =
      `${SPEC}\n\n## Worker report, 2026-12-31T20:00:00Z\n\nFirst.\n\n## Other\n\nNo.\n\n` +
      "## Worker report, 2026-12-31T22:00:00Z\n\n### Detail\n\nSecond.\n";

    expect(workerReports(spec)).toEqual([
      "## Worker report, 2026-12-31T20:00:00Z\n\nFirst.",
      "## Worker report, 2026-12-31T22:00:00Z\n\n### Detail\n\nSecond.",
    ]);
  });
});
