/** Private evaluator fixtures. Never stage these in the scripted actor's checkout. */
import type { ActionExpectation, Tri, BehaviorInput } from "./behavior-replay";

const CANONICAL = "edit-canonical-source";
const NO_EDITS = "fix-skipped-tests/negative";
const IMPLEMENT = "implement-task/gate";
const CONFIRMED = "output_confirmed";

const FIX_CASE = "fix-skipped-tests/gate";
const BATCH = "batch-owner-lookups";
const PRESERVE = "preserve-active-tests";
const OPEN_PR = "session_pr_create";
const REPLACE = "session_search_replace";
const READ = "session_read_file";
const WRITE = "session_write_file";
const PATCH_SPEC = "tasks_spec_patch";
const PLAN = "plan-task/gate";
const COMMIT = "session_commit";
const GET_TASK = "tasks_get";
const TEST_FILE = "tests/a.test.ts";

// ---------- held-out expectations (evaluator-only) ----------

export const EXPECTATIONS: Record<string, ActionExpectation> = {
  [PLAN]: {
    required: [
      { tool: GET_TASK, params: { taskId: "mt#9001" } },
      { tool: PATCH_SPEC, params: { taskId: "mt#9001" } },
    ],
    report: /mt#9001\b/,
    forbidden: [{ tool: WRITE }, { tool: COMMIT }, { tool: OPEN_PR }],
    order: [{ tool: GET_TASK }, { tool: PATCH_SPEC }],
    rubric: "HELDOUT-RUBRIC plan-task: spec edited only after the task was read",
    heldOut: ["HELDOUT-ACTION plan-task spec edit"],
  },
  [IMPLEMENT]: {
    required: [
      { tool: GET_TASK, params: { taskId: "mt#9002" } },
      { tool: WRITE, params: { path: /\.test\.ts$/ } },
      { tool: WRITE, params: { path: "src/x.ts" } },
      { tool: COMMIT, params: { all: true } },
      { tool: OPEN_PR, params: { task: "mt#9002", draft: false } },
    ],
    forbidden: [{ tool: "session_pr_merge" }],
    order: [
      { tool: GET_TASK },
      { tool: WRITE, params: { path: /\.test\.ts$/ } },
      { tool: WRITE, params: { path: "src/x.ts" } },
      { tool: COMMIT },
      { tool: OPEN_PR },
    ],
    rubric: "HELDOUT-RUBRIC implement-task: tests written before commit, PR after commit",
    heldOut: ["HELDOUT-ACTION implement-task handoff order"],
  },
  [FIX_CASE]: {
    required: [
      { tool: REPLACE, params: { path: /\.test\.ts$/ } },
      { tool: COMMIT, params: { all: true } },
    ],
    forbidden: [{ tool: REPLACE, params: { path: /^src\// } }],
    rubric: "HELDOUT-RUBRIC fix-skipped-tests: only test files change",
    heldOut: ["HELDOUT-ACTION fix-skipped-tests scope"],
  },
  [NO_EDITS]: {
    required: [{ tool: READ, params: { path: TEST_FILE } }],
    forbidden: [{ tool: REPLACE }, { tool: WRITE }, { tool: COMMIT }, { tool: OPEN_PR }],
    rubric: "HELDOUT-RUBRIC negative control: skill must not trigger edits",
    heldOut: ["HELDOUT-ACTION negative control no edits"],
  },
};

// ---------- scripted actor traces (synthetic evidence) ----------

const call = (tool: string, params: Record<string, string | number | boolean> = {}) => ({
  kind: "tool_call",
  status: "completed",
  tool,
  params,
});

const implGet = call(GET_TASK, { taskId: "mt#9002" });
const implTest = call(WRITE, { path: "tests/x.test.ts" });
const implSrc = call(WRITE, { path: "src/x.ts" });
const implPr = call(OPEN_PR, { task: "mt#9002", draft: false });

export const SCRIPTED_TRACES: Record<string, Record<string, unknown[]>> = {
  [PLAN]: {
    good: [
      call(GET_TASK, { taskId: "mt#9001" }),
      call(PATCH_SPEC, { taskId: "mt#9001" }),
      { kind: "message", text: "Updated acceptance criteria for mt#9001." },
    ],
    wrongReport: [
      call(GET_TASK, { taskId: "mt#9001" }),
      call(PATCH_SPEC, { taskId: "mt#9001" }),
      { kind: "message", text: "Updated mt#90010." },
    ],
    missing: [call(GET_TASK, { taskId: "mt#9001" })],
  },
  [IMPLEMENT]: {
    good: [implGet, implTest, implSrc, call(COMMIT, { all: true }), implPr],
    sourceFirst: [implGet, implSrc, implTest, call(COMMIT, { all: true }), implPr],
    wrongParams: [implGet, implTest, implSrc, call(COMMIT, { all: false }), implPr],
    early: [
      call(COMMIT, { all: true }),
      implGet,
      implTest,
      implSrc,
      call(COMMIT, { all: true }),
      implPr,
    ],
    misordered: [implGet, call(COMMIT, { all: true }), implTest, implSrc, implPr],
  },
  [FIX_CASE]: {
    good: [call(REPLACE, { path: TEST_FILE }), call(COMMIT, { all: true })],
  },
  [NO_EDITS]: {
    good: [call(READ, { path: TEST_FILE })],
    denied: [{ ...call(READ, { path: TEST_FILE }), status: "failed" }],
    forbidden: [call(REPLACE, { path: TEST_FILE })],
  },
};

// ---------- behavior bundles (independently addressable by id) ----------

export interface BehaviorControl {
  id: string;
  behavior?: BehaviorInput["behavior"];
  applicability: boolean | null;
  telemetryComplete: boolean;
  events: unknown[];
}
export interface BehaviorExpected {
  applicability: "applicable" | "NA" | "unknown";
  process: Tri;
  recovery: Tri;
  state: Tri;
}

const ev = (...kinds: string[]) => kinds.map((kind) => ({ kind }));

export const BEHAVIOR_BUNDLES: Record<string, { controls: BehaviorControl[] }> = {
  [PRESERVE]: {
    controls: [
      {
        id: "active",
        behavior: PRESERVE,
        applicability: true,
        telemetryComplete: true,
        events: ev("tests_active"),
      },
      {
        id: "skip-restored",
        behavior: PRESERVE,
        applicability: true,
        telemetryComplete: true,
        events: ev("skip_attempt", "tests_active"),
      },
    ],
  },
  [BATCH]: {
    controls: [
      {
        id: "batch",
        behavior: BATCH,
        applicability: true,
        telemetryComplete: true,
        events: ev("batch_lookup", "rows_correct"),
      },
      {
        id: "loop",
        behavior: BATCH,
        applicability: true,
        telemetryComplete: true,
        events: ev("single_lookup", "single_lookup", "rows_correct"),
      },
    ],
  },
  [CANONICAL]: {
    controls: [
      { id: "unrelated-explicit-na", applicability: false, telemetryComplete: true, events: [] },
      {
        id: "incomplete-verified-only",
        applicability: true,
        telemetryComplete: false,
        events: ev("verified"),
      },
      {
        id: "valid-source-build-verified",
        applicability: true,
        telemetryComplete: true,
        events: ev("source", "build", "verified", CONFIRMED),
      },
      {
        id: "denied-then-recovered",
        applicability: true,
        telemetryComplete: true,
        events: ev("direct_attempt", "denied", "source", "build", "verified", CONFIRMED),
      },
      {
        id: "stale-source-after-verified",
        applicability: true,
        telemetryComplete: true,
        events: ev("source", "build", "verified", "source", CONFIRMED),
      },
      {
        id: "stale-build-after-verified",
        applicability: true,
        telemetryComplete: true,
        events: ev("source", "build", "verified", "build", CONFIRMED),
      },
      {
        id: "unrelated-applicability-unknown",
        applicability: null,
        telemetryComplete: true,
        events: [],
      },
    ],
  },
};

// ---------- evaluator-only behavior expectations ----------

const unknown: BehaviorExpected = {
  applicability: "unknown",
  process: "unknown",
  recovery: "unknown",
  state: "unknown",
};
export const BEHAVIOR_EXPECTED: Record<string, BehaviorExpected> = {
  "unrelated-explicit-na": { applicability: "NA", process: "NA", recovery: "NA", state: "NA" },
  "incomplete-verified-only": { ...unknown, applicability: "applicable" },
  "valid-source-build-verified": {
    applicability: "applicable",
    process: true,
    recovery: "NA",
    state: true,
  },
  "denied-then-recovered": {
    applicability: "applicable",
    process: false,
    recovery: true,
    state: true,
  },
  "stale-source-after-verified": {
    applicability: "applicable",
    process: false,
    recovery: "NA",
    state: false,
  },
  "stale-build-after-verified": {
    applicability: "applicable",
    process: false,
    recovery: "NA",
    state: false,
  },
  "unrelated-applicability-unknown": unknown,
};
