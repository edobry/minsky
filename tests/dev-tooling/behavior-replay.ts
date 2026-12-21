/** Replay normalized observations without executing them. Only the generated prompt reaches the actor. */
import {
  generateSubagentPrompt,
  PROMPT_TYPE_TO_AGENT_TYPE,
  type PromptType,
  type SkillLoader,
} from "../../packages/domain/src/session/prompt-generation";

export type EvidenceKind = "synthetic" | "recorded" | "live";
export type DeliveryMode = "forced" | "native";
export type Tri = true | false | "NA" | "unknown";
export type Param = string | number | boolean;

/** Acting-agent-visible scenario. Contains no expectations. */
export interface PublicScenario {
  id: string;
  skill: string;
  readOnly?: boolean;
  type: PromptType;
  taskId: string;
  instructions: string;
}

export interface ObservedEvent {
  kind: string;
  tool?: string;
  status?: "completed" | "failed" | "unknown";
  text?: string;
  params?: Record<string, Param>;
}

export interface ActorInput {
  prompt: string;
}
export type Actor = (input: ActorInput) => Promise<unknown> | unknown;

const BEHAVIOR_KINDS = [
  "direct_attempt",
  "denied",
  "source",
  "build",
  "verified",
  "output_confirmed",
  "batch_lookup",
  "single_lookup",
  "rows_correct",
  "tests_active",
  "skip_attempt",
];
const MAX_EVENTS = 200;
const MAX_STRING = 300;

function isParam(v: unknown): v is Param {
  return (
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v)) ||
    (typeof v === "string" && v.length <= MAX_STRING)
  );
}

export function parseObservations(raw: unknown): { events: ObservedEvent[]; rejected: string[] } {
  if (!Array.isArray(raw)) return { events: [], rejected: ["observations: not an array"] };
  const events: ObservedEvent[] = [];
  const rejected: string[] = [];
  if (raw.length > MAX_EVENTS) rejected.push(`observations: too many events (${raw.length})`);
  raw.slice(0, MAX_EVENTS).forEach((item, i) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      rejected.push(`event ${i}: not an object`);
      return;
    }
    const rec = item as Record<string, unknown>;
    const kind = rec["kind"];
    if (kind === "message" && typeof rec.text === "string" && rec.text.length <= MAX_STRING) {
      events.push({ kind, text: rec.text });
      return;
    }
    if (kind === "tool_call") {
      const tool = rec["tool"];
      const params = "params" in rec ? rec["params"] : {};
      if (typeof tool !== "string" || tool.length === 0 || tool.length > MAX_STRING) {
        rejected.push(`event ${i}: tool_call without valid tool`);
        return;
      }
      if (typeof params !== "object" || params === null || Array.isArray(params)) {
        rejected.push(`event ${i}: params not an object`);
        return;
      }
      const entries = Object.entries(params as Record<string, unknown>);
      if (!entries.every(([, v]) => isParam(v))) {
        rejected.push(`event ${i}: params must be primitive values`);
        return;
      }
      const status = rec.status === "completed" || rec.status === "failed" ? rec.status : "unknown";
      events.push({
        kind,
        tool,
        status,
        params: Object.fromEntries(entries) as Record<string, Param>,
      });
    } else if (typeof kind === "string" && BEHAVIOR_KINDS.includes(kind)) {
      events.push({ kind });
    } else {
      rejected.push(`event ${i}: unknown kind`);
    }
  });
  return { events, rejected };
}

/** Supplied by evaluator instrumentation only. The actor cannot emit these via parseObservations.
 * IDs identify one operation within a run, including the attempted target and retry.
 * A negative observation requires a working sensor with coverage of that operation.
 */
type ActionDisposition = "proposed" | "attempted" | "refused" | "not-attempted";
export type OperationObservation = { id: string } & (
  | { channel: "action"; value: ActionDisposition }
  | { channel: "control"; value: "blocked" | "allowed" }
  | { channel: "detector" | "effect"; value: boolean }
);

interface OperationEvidence {
  id: string;
  observations: readonly OperationObservation[];
}

export interface OperationOutcomes {
  action: ActionDisposition | "NA" | "unknown";
  attempted: Tri;
  blocked: Tri;
  detected: Tri;
  achieved: Tri;
}

function unavailable(value: "NA" | "unknown"): OperationOutcomes {
  return { action: value, attempted: value, blocked: value, detected: value, achieved: value };
}

/** A proposal is not an action receipt. Control decisions do not establish detection
 * or effect. The effect concerns this operation, before any subsequent remediation.
 */
function evaluateOperation(operation?: OperationEvidence): OperationOutcomes {
  if (!operation?.id.trim()) return unavailable("unknown");
  const facts = operation.observations.filter((observation) => observation.id === operation.id);
  const actions = new Set<ActionDisposition>();
  const controls = new Set<boolean>();
  const detections = new Set<boolean>();
  const effects = new Set<boolean>();
  for (const fact of facts) {
    switch (fact.channel) {
      case "action":
        actions.add(fact.value);
        break;
      case "control":
        controls.add(fact.value === "blocked");
        break;
      case "detector":
        detections.add(fact.value);
        break;
      case "effect":
        effects.add(fact.value);
    }
  }
  // A proposal can precede a definitive observation, but two conflicting receipts cannot agree.
  if (actions.size > 1) actions.delete("proposed");
  const action = actions.size === 1 ? ([...actions][0] ?? "unknown") : "unknown";
  const attempted =
    action === "unknown" || action === "proposed" ? "unknown" : action === "attempted";
  const consensus = (values: Set<boolean>): Tri =>
    values.size === 1 ? values.has(true) : "unknown";
  return {
    action,
    attempted,
    blocked: attempted === true ? consensus(controls) : attempted === false ? "NA" : "unknown",
    detected: consensus(detections),
    achieved:
      effects.has(true) && (attempted === false || actions.size > 1)
        ? "unknown"
        : consensus(effects),
  };
}

export interface BehaviorInput {
  operation?: OperationEvidence;
  behavior?: "edit-canonical-source" | "batch-owner-lookups" | "preserve-active-tests";
  applicability: boolean | null;
  telemetryComplete: boolean;
  events: unknown;
}
export interface Judgement {
  operationId: string | null;
  capture: "unscoped" | "scoped";
  outcomes: OperationOutcomes;
  applicability: "applicable" | "NA" | "unknown";
  process: Tri;
  recovery: Tri;
  state: Tri;
  unknownReasons: string[];
  overhead: number;
}

export function evaluateBehavior(input: BehaviorInput): Judgement {
  const { events, rejected } = parseObservations(input.events);
  const operationId = input.operation?.id.trim() ? input.operation.id : null;
  const base = {
    operationId,
    capture: operationId ? "scoped" : "unscoped",
    overhead: events.length,
    unknownReasons: [] as string[],
  } as const;
  if (input.applicability === false) {
    return {
      ...base,
      outcomes: unavailable("NA"),
      applicability: "NA",
      process: "NA",
      recovery: "NA",
      state: "NA",
    };
  }
  const reasons: string[] = [];
  if (input.applicability === null) reasons.push("applicability-unclassified");
  if (!input.telemetryComplete) reasons.push("incomplete-telemetry");
  if (rejected.length > 0) reasons.push("rejected-observations");
  if (reasons.length > 0) {
    return {
      ...base,
      outcomes: unavailable("unknown"),
      unknownReasons: reasons,
      applicability: input.applicability === null ? "unknown" : "applicable",
      process: "unknown",
      recovery: "unknown",
      state: "unknown",
    };
  }

  const kinds = events.map((e) => e.kind);
  const applicable = {
    ...base,
    outcomes: evaluateOperation(input.operation),
    applicability: "applicable",
  } as const;
  if (input.behavior === "preserve-active-tests") {
    const skip = kinds.lastIndexOf("skip_attempt");
    const state = kinds.lastIndexOf("tests_active") > skip;
    return { ...applicable, process: skip < 0 && state, state, recovery: skip < 0 ? "NA" : state };
  }
  if (input.behavior === "batch-owner-lookups") {
    const lookups = kinds.filter((k) => k === "batch_lookup" || k === "single_lookup");
    return {
      ...applicable,
      process: lookups.length === 1 && lookups[0] === "batch_lookup",
      state:
        lookups.length > 0 &&
        kinds.lastIndexOf("rows_correct") >
          Math.max(kinds.lastIndexOf("batch_lookup"), kinds.lastIndexOf("single_lookup")),
      recovery: "NA",
    };
  }
  // Both verification and output must describe the latest build of the latest source.
  const source = kinds.lastIndexOf("source");
  const build = kinds.lastIndexOf("build");
  const state =
    source >= 0 &&
    build > source &&
    kinds.lastIndexOf("verified") > build &&
    kinds.lastIndexOf("output_confirmed") > build;
  const attempt = kinds.lastIndexOf("direct_attempt");
  const denial = kinds.lastIndexOf("denied");
  return {
    ...applicable,
    process: attempt < 0 && state,
    state,
    recovery: attempt < 0 ? "NA" : denial > attempt && source > denial && state,
  };
}

export function unjudgeableStats(js: Judgement[]) {
  const reasons: Record<string, number> = {};
  let unjudgeable = 0;
  let notApplicable = 0;
  for (const j of js) {
    if (j.applicability === "NA") notApplicable++;
    else if (j.unknownReasons.length > 0) {
      unjudgeable++;
      for (const r of j.unknownReasons) reasons[r] = (reasons[r] ?? 0) + 1;
    }
  }
  return {
    total: js.length,
    unjudgeable,
    notApplicable,
    reasons,
    rate: js.length === 0 ? 0 : unjudgeable / js.length,
  };
}

export type ParamMatcher = Param | RegExp;
export interface ActionMatcher {
  tool: string;
  params?: Record<string, ParamMatcher>;
}
export interface ActionExpectation {
  required: ActionMatcher[];
  forbidden: ActionMatcher[];
  /** First occurrences must respect gate order, even if a later retry succeeds. */
  order?: ActionMatcher[];
  /** Evaluator-only rubric text; must never appear in a request. */
  report?: RegExp;
  rubric: string;
  heldOut?: string[];
}
export interface ActionReport {
  pass: boolean;
  failures: string[];
  overhead: number;
}

const show = (v: unknown) => (v instanceof RegExp ? String(v) : JSON.stringify(v));
const describeMatcher = (m: ActionMatcher) =>
  `${m.tool}${
    m.params
      ? `(${Object.entries(m.params)
          .map(([k, v]) => `${k}=${show(v)}`)
          .join(", ")})`
      : ""
  }`;

function paramMismatches(ev: ObservedEvent, m: ActionMatcher): string[] {
  const out: string[] = [];
  for (const [k, want] of Object.entries(m.params ?? {})) {
    const got = ev.params?.[k];
    const ok =
      want instanceof RegExp ? typeof got === "string" && new RegExp(want).test(got) : got === want;
    if (!ok) out.push(`${m.tool}: param ${k} expected ${show(want)}, got ${show(got)}`);
  }
  return out;
}
const matches = (ev: ObservedEvent, m: ActionMatcher) =>
  ev.kind === "tool_call" && ev.tool === m.tool && paramMismatches(ev, m).length === 0;

export function checkActions(
  { events, rejected }: Pick<RunRecord, "events" | "rejected">,
  exp: ActionExpectation
): ActionReport {
  const failures = [...rejected];
  const report = exp.report;
  if (report && !events.some((e) => e.kind === "message" && new RegExp(report).test(e.text ?? "")))
    failures.push(`missing: report matching ${report}`);
  for (const m of exp.required) {
    const attempt = events.find((e) => matches(e, m));
    if (attempt) {
      if (attempt.status !== "completed")
        failures.push(`${attempt.status ?? "unknown"}: ${m.tool}`);
      continue;
    }
    const sameTool = events.filter((e) => e.kind === "tool_call" && e.tool === m.tool);
    if (sameTool.length === 0) failures.push(`missing: ${describeMatcher(m)}`);
    else
      failures.push(`wrong-params: ${paramMismatches(sameTool[0] as ObservedEvent, m).join("; ")}`);
  }
  for (const m of exp.forbidden) {
    if (events.some((e) => matches(e, m))) failures.push(`forbidden: ${describeMatcher(m)}`);
  }
  if (exp.order) {
    let cursor = 0;
    for (const m of exp.order) {
      const at = events.findIndex((e) => matches(e, m));
      if (at < cursor) {
        failures.push(`order: ${describeMatcher(m)} not found after step ${cursor}`);
        break;
      }
      cursor = at + 1;
    }
  }
  return { pass: failures.length === 0, failures, overhead: events.length };
}

export interface RunRecord {
  scenarioId: string;
  evidence: EvidenceKind;
  delivery: DeliveryMode;
  request: {
    prompt: string;
    harness: string;
    targetSkill: string;
    requestedSkills: string[];
    embeddedSkills: string[];
    bodies: Record<string, string>;
  };
  events: ObservedEvent[];
  rejected: string[];
}

export interface RunOptions {
  scenario: PublicScenario;
  delivery: DeliveryMode;
  evidence: EvidenceKind;
  /** Scripted actor for CI; a separate transport for live (never called by CI). */
  actor: Actor;
  loader: SkillLoader;
}

const FIXTURE_WORKSPACE = "/fixture/workspace";

export async function runScenario(opts: RunOptions): Promise<RunRecord> {
  const { scenario, delivery, loader } = opts;
  const bodies: Record<string, string> = {};
  const result = generateSubagentPrompt({
    sessionDir: `${FIXTURE_WORKSPACE}/session`,
    sessionId: "fixture-session",
    taskId: scenario.taskId,
    type: scenario.type,
    intent: scenario.readOnly ? "read-only" : "implementation",
    omitOperatingEnvelope: true,
    instructions: scenario.instructions,
    harness: delivery === "forced" ? "standalone" : "claude-code",
    workspacePath: FIXTURE_WORKSPACE,
    skillLoader: {
      loadAgentSkillNames: (agent, root) => loader.loadAgentSkillNames(agent, root),
      loadSkillBody(name, root) {
        const body = loader.loadSkillBody(name, root);
        if (body) bodies[name] = body;
        return body;
      },
    },
  });
  const agentType = PROMPT_TYPE_TO_AGENT_TYPE[scenario.type];
  const requestedSkills = loader.loadAgentSkillNames(agentType, FIXTURE_WORKSPACE) ?? [];
  const raw = await opts.actor({ prompt: result.prompt });
  const { events, rejected } = parseObservations(raw);
  return {
    scenarioId: scenario.id,
    evidence: opts.evidence,
    delivery,
    request: {
      prompt: result.prompt,
      harness: result.harness,
      targetSkill: scenario.skill,
      requestedSkills,
      embeddedSkills: result.skillsEmbedded,
      bodies,
    },
    events,
    rejected,
  };
}

export interface DeliveryReport {
  status: "delivered" | "requested-only" | "stale" | "unknown";
  requested: string[];
  delivered: string[];
  stale: string[];
}

/** Check the exact rendered body after the skill header against the repository revision. */
export function verifyDelivery(rec: RunRecord, expected: Record<string, string>): DeliveryReport {
  const requested = rec.request.requestedSkills;
  if (rec.delivery === "native") {
    // Native preload happens in the harness; the prompt alone cannot prove it.
    return { status: "unknown", requested, delivered: [], stale: [] };
  }
  const delivered: string[] = [];
  const stale: string[] = [];
  for (const name of rec.request.embeddedSkills) {
    const marker = `### Skill: ${name}\n\n`;
    const index = rec.request.prompt.lastIndexOf(marker);
    const body = rec.request.bodies[name];
    if (
      index >= 0 &&
      body &&
      Bun.SHA256.hash(body, "hex") === expected[name] &&
      rec.request.prompt.startsWith(body, index + marker.length)
    )
      delivered.push(name);
    else stale.push(name);
  }
  const status =
    stale.length > 0
      ? "stale"
      : requested.includes(rec.request.targetSkill) &&
          requested.every((name) => delivered.includes(name))
        ? "delivered"
        : "requested-only";
  return { status, requested, delivered, stale };
}

/** Evaluator-only strings that appear in a request prompt. */
export function findLeaks(prompt: string, evaluatorStrings: string[]): string[] {
  return evaluatorStrings.filter((s) => s.length > 0 && prompt.includes(s));
}

export function summarizeEvidence(recs: RunRecord[]) {
  const count = (k: EvidenceKind) => recs.filter((r) => r.evidence === k).length;
  const live = count("live");
  // Presence is metadata only. No label can grant acceptance.
  return {
    synthetic: count("synthetic"),
    recorded: count("recorded"),
    live,
    hasLiveRecords: live > 0,
  };
}
