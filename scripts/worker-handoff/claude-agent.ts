import { checkReviewInput, outsideReadyDuty, submission } from "./claude-agent-review";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readAssignment, type ClaudeAssignment } from "./claude-agent-contract";
import {
  AgentObservation,
  type Observation,
  type WorkerInference,
  type Diagnostic,
} from "./claude-agent-evidence";

export type { Observation, WorkerInference };
export type { ClaudeAssignment };

/** Inspect only. No process, credential, reservation or launch capability is created. */
export function inspectClaudeAssignment(value: unknown, batch = 1) {
  return readAssignment(value, batch)?.assignment ?? { state: "unavailable" as const };
}

/** Obtained from the current authenticated owners, never from the packet or Claude's output. */
export interface ClaudeGrant {
  assignment: ClaudeAssignment;
  cwd: string;
  session: string;
  mode: string;
  attemptId: string;
  owner: string;
  appointment: string;
  account: string;
  receiver: string;
  subscription: boolean;
  paidUsageDisabled: boolean;
  capacityApproved: boolean;
  deliverable: "findings" | "ready-pr";
  publicationControlled: boolean;
  editingAuthorized: boolean;
  reviewDiff?: string;
}

interface Input {
  args: readonly string[];
  stdin: string;
  cwd: string;
}

export interface ClaudeLease {
  readonly grant: ClaudeGrant;
  diagnose?: Diagnostic;
  /** Private projection only. The sink owns account, usage window and subscription proof. */
  onWorkerInference?(response: WorkerInference): void;
  /** Recheck the checkout, originating owner, receiver, billing and assigned publication duties. */
  current(): ClaudeGrant | undefined;
  /** Atomic and durable for the original batch across processes. An uncertain claim stays spent. */
  consume(): boolean;
  /** Run the enrolled Claude Code parent once, under ordinary checks including publication controls.
   * The receiver links private stream and hook data and returns independent verification.
   * The beforeAgent callback can only withhold an invocation, never override a denial.
   */
  run(input: Input, observer: Observation): Promise<unknown>;
  close(): void;
}

export interface ClaudeHost {
  /** Compare with the original assignment held by the issuer. Never authorize based on its digest alone. */
  open(assignment: ClaudeAssignment): ClaudeLease | undefined;
}

function known(value: string) {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    !!value &&
    !/^unknown(?:$|:)/i.test(value)
  );
}

function eligible(grant: ClaudeGrant, expected: ClaudeAssignment) {
  return (
    isDeepStrictEqual(grant.assignment, expected) &&
    [grant.owner, grant.appointment, grant.account, grant.receiver, grant.attemptId].every(known) &&
    grant.receiver !== grant.owner &&
    z.string().uuid().safeParse(grant.session).success &&
    grant.session !== expected.sessionId &&
    grant.cwd.startsWith("/") &&
    ["default", "acceptEdits", "dontAsk", "auto"].includes(grant.mode) &&
    grant.subscription === true &&
    grant.paidUsageDisabled === true &&
    grant.capacityApproved === true &&
    grant.editingAuthorized === true &&
    (grant.deliverable === "findings" ||
      (grant.deliverable === "ready-pr" &&
        !["reviewer", "auditor"].includes(expected.role) &&
        grant.publicationControlled === true))
  );
}

// Only routing data in argv. Send the original text through the private stdin pipe.
function parentInput(grant: ClaudeGrant, prompt: string): Input {
  const { alias, role, model } = grant.assignment;
  const instructions =
    "Use Agent exactly once in the foreground with the JSON object on stdin as the exact tool input. Preserve the prompt verbatim. Report its result. Do not do the assignment in the parent.";
  return {
    cwd: grant.cwd,
    args: [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--session-id",
      grant.session,
      "--model",
      model,
      "--permission-mode",
      grant.mode,
      "--include-hook-events",
      "--forward-subagent-text",
      "--append-system-prompt",
      instructions,
    ],
    stdin: JSON.stringify({
      description: "Deliver the assigned work",
      subagent_type: role,
      model: alias,
      prompt,
    }),
  };
}

const sha = z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const evidence = z
  .object({
    preparationId: z.string(),
    attemptId: z.string(),
    childId: z.string(),
    account: z.string(),
    taskId: z.string(),
    workspace: z.string(),
    cwd: z.string(),
    role: z.string(),
    model: z.string(),
    answerDigest: z.string(),
    tools: z.array(z.string()),
    failures: z.array(z.unknown()).length(0),
    verifiedReads: z.literal(true),
    allChecksPassed: z.literal(true),
    scopedDiffVerified: z.literal(true),
    commit: sha.optional(),
    remote: sha.optional(),
    prHead: sha.optional(),
    draft: z.literal(false).optional(),
    exitCode: z.literal(0),
    complete: z.literal(true),
  })
  .strict();

const unavailable = { state: "unavailable", mayRetry: false } as const;
const reconcile = { state: "reconcile", mayRetry: false } as const;
const used = new WeakSet<ClaudeGrant>();

function confirm(
  value: unknown,
  grant: ClaudeGrant,
  observed: ReturnType<AgentObservation["finish"]>
) {
  const parsed = evidence.safeParse(value);
  if (!observed || !parsed.success) return reconcile;
  const row = parsed.data;
  const { assignment } = grant;
  if (
    row.childId !== observed.childId ||
    row.answerDigest !== observed.answerDigest ||
    row.attemptId !== grant.attemptId ||
    row.account !== grant.account ||
    row.preparationId !== assignment.preparationId ||
    row.taskId !== assignment.taskId ||
    row.workspace !== assignment.sessionId ||
    row.cwd !== grant.cwd ||
    row.model !== assignment.model ||
    row.role !== assignment.role ||
    !["session_read_file", "memory_search", "memory_get"].every((name) => row.tools.includes(name))
  )
    return reconcile;
  if (grant.deliverable === "ready-pr") {
    if (
      !row.commit ||
      row.commit !== row.remote ||
      row.remote !== row.prHead ||
      row.draft !== false ||
      row.tools.some(outsideReadyDuty) ||
      !row.tools.includes("session_commit") ||
      !row.tools.includes("session_pr_create")
    )
      return reconcile;
  } else if (
    row.commit ||
    row.remote ||
    row.prHead ||
    row.draft !== undefined ||
    row.tools.some((name) => submission.test(name))
  )
    return reconcile;
  return {
    state: "completed",
    mayRetry: false,
    childId: observed.childId,
    model: row.model,
    preparationId: row.preparationId,
    attemptId: row.attemptId,
    head: row.prHead,
  } as const;
}

/** Invoke one ordinary project worker with the prepared role and the original deliverable. Receipt checks never create publication authority. */
export async function deliverClaudeAgent(value: unknown, host: ClaudeHost, batch = 1) {
  try {
    const packet = readAssignment(value, batch);
    if (!packet) return unavailable;
    const lease = host.open(packet.assignment);
    if (!lease) return unavailable;
    try {
      const grant = lease.grant;
      if (!eligible(grant, packet.assignment) || used.has(grant)) return unavailable;
      if (!checkReviewInput(packet.assignment.role, packet.prompt, grant.reviewDiff))
        return {
          ...unavailable,
          reason:
            "A private reviewer needs the assigned diff file in the original brief and matching live approval. Task IDs alone select posting. Never change or resend a refused packet.",
        };
      used.add(grant);
      const expected = structuredClone(grant);
      const current = () =>
        lease.current() === grant && lease.grant === grant && isDeepStrictEqual(grant, expected);
      if (!current()) return unavailable;
      const input = parentInput(expected, packet.prompt);
      const observation = new AgentObservation(
        expected,
        current,
        lease.onWorkerInference?.bind(lease),
        lease.diagnose?.bind(lease)
      );
      lease.diagnose?.("reservation");
      if (lease.consume() !== true || !current()) {
        lease.diagnose?.("reservation", "not-confirmed");
        return reconcile;
      }
      lease.diagnose?.("parent-start");
      const result = await lease.run(input, {
        privateFindings: expected.deliverable === "findings",
        beforeAgent: (event) => observation.beforeAgent(event),
        stream: (event) => observation.stream(event),
        hook: (event) => observation.hook(event),
        liveChild: () => observation.liveChild(),
        verified: () => observation.finish(),
      });
      return confirm(result, expected, observation.finish());
    } finally {
      lease.close();
    }
  } catch {
    // intentional-swallow: transport exceptions may contain prompts, tool results and local paths.
    return reconcile;
  }
}
