import { testFirstFile } from "./claude-agent-reproduction";
import { submission } from "./claude-agent-review";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { deliverClaudeAgent, inspectClaudeAssignment, type ClaudeGrant } from "./claude-agent";
import { enrolledClaudeHost } from "./claude-agent-host";
import { ChildWork } from "./claude-agent-outcome";

// The supervisor supplies these projections independently for every owner from the live conversation
// and workspace tools, before dispatch and again on return. The packet supplies none.
const directEvidence = z.strictObject({
  thread: z.strictObject({
    id: z.string().uuid(),
    kind: z.literal("codex"),
    status: z.literal("active"),
    createdAt: z.number().int().positive(),
  }),
  checkout: z.strictObject({
    taskId: z.string(),
    sessionId: z.string().uuid(),
    workdir: z.string(),
    branch: z.string(),
    status: z.enum(["CREATED", "ACTIVE", "PR_OPEN"]),
  }),
  assignmentOwner: z.string().uuid(),
});

const approval = z.strictObject({
  // Retained at issuance, separately from the packet and approval display fields.
  issuer: z.strictObject({
    role: z.string().min(1),
    batch: z.number().int().positive(),
    assignmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  attempt: z.string().uuid(),
  direct: directEvidence,
  task: z.string(),
  workspace: z.string().uuid(),
  owner: z.string().uuid(),
  appointment: z.string(),
  preparation: z.string(),
  model: z.string(),
  role: z.string(),
  duty: z.enum(["findings", "ready-pr"]),
  permission: z.enum(["default", "auto", "dontAsk", "acceptEdits"]),
  authorizedUntil: z.number().int().positive(),
  weeklyUsed: z.number().nonnegative().lt(100),
  reserve: z.number().min(5).max(100),
  approved: z.literal(true),
  creditsOff: z.literal(true),
  capacity: z.literal(true),
  publication: z.boolean(),
  testFirstFile: testFirstFile.optional(),
  projectReads: z.literal(true).optional(),
  reviewDiff: z.string().optional(),
});

const revision = z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const publication = z.strictObject({
  attempt: z.string().uuid(),
  challenge: z.string().uuid(),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  direct: directEvidence,
  checkedDiff: z.literal(true),
  checksPassed: z.literal(true),
});

const confirmation = z.strictObject({
  attempt: z.string().uuid(),
  direct: directEvidence,
  readsVerified: z.literal(true),
  checkedDiff: z.literal(true),
  checksPassed: z.literal(true),
  testFirstVerified: z.literal(true).optional(),
  complete: z.literal(true),
  commit: revision.optional(),
  remote: revision.optional(),
  prHead: revision.optional(),
  draft: z.literal(false).optional(),
});

export interface ReceiverState {
  owner: string;
  appointment: string;
  cwd: string;
  binary: string;
  account: string;
}

/** The supervisor controls this terminal. No approvals are read from the worker or the packet. */
export interface LocalReceiver {
  attempt: string;
  session: string;
  now(): number;
  inspect(): ReceiverState | undefined;
  eligible(): boolean;
  reserve(preparation: string): boolean;
  saveAnswer(answer: string): void;
  report(data: Record<string, unknown>): void;
  verifyPublication(request: {
    attempt: string;
    challenge: string;
    workspace: string;
    requestDigest: string;
    action: string;
    childId: string;
  }): Promise<unknown>;
  confirm(phase: "approve" | "verify"): Promise<unknown>;
}

function refuse(reason: string) {
  return { state: "unavailable", reason, mayRetry: false } as const;
}

export async function supervise(original: unknown, receiver: LocalReceiver, batch = 1) {
  const assignment = inspectClaudeAssignment(original, batch);
  if (assignment.state !== "prepared")
    return refuse("Check the ordinary project packet and batch.");
  const initial = receiver.inspect();
  if (!initial || !receiver.eligible())
    return refuse("Check the active holder, checkout and included subscription.");
  const { owner, appointment, cwd, binary, account } = initial;
  const { taskId, sessionId, model, role, preparationId } = assignment;
  const { attempt, session } = receiver;
  if (!account || attempt === session || session === sessionId)
    return refuse("Check the receiver identity.");
  const directOwner = appointment === "direct";
  receiver.report({
    taskId,
    sessionId,
    model,
    role,
    batch,
    attempt,
    preparationId,
    origin: directOwner ? "direct" : "registered",
  });
  const parsed = approval.safeParse(await receiver.confirm("approve"));
  if (!parsed.success) return refuse("Missing live approval or usage controls.");
  const permit = parsed.data;
  function authorizedOrigin(
    evidence: z.infer<typeof directEvidence> | undefined,
    settling: boolean
  ) {
    if (!evidence) return false;
    const { thread, checkout, assignmentOwner } = evidence;
    return (
      assignmentOwner === owner &&
      thread.id === owner &&
      thread.createdAt * 1000 <= receiver.now() &&
      (!settling || thread.createdAt === permit.direct.thread.createdAt) &&
      checkout.taskId === taskId &&
      checkout.sessionId === sessionId &&
      checkout.workdir === cwd &&
      checkout.branch === `task/${taskId.replace("#", "-")}` &&
      (checkout.status !== "PR_OPEN" || (settling && permit.duty === "ready-pr"))
    );
  }
  const current = () =>
    receiver.now() < permit.authorizedUntil && isDeepStrictEqual(initial, receiver.inspect());
  if (
    !authorizedOrigin(permit.direct, false) ||
    (permit.projectReads &&
      (permit.duty !== "findings" || !["reviewer", "auditor"].includes(role))) ||
    (permit.testFirstFile && (role !== "implementer" || permit.duty !== "ready-pr")) ||
    permit.attempt !== attempt ||
    permit.task !== taskId ||
    permit.workspace !== sessionId ||
    permit.preparation !== preparationId ||
    permit.issuer.role !== role ||
    permit.issuer.batch !== batch ||
    permit.issuer.assignmentDigest !== assignment.assignmentDigest ||
    permit.model !== model ||
    permit.role !== role ||
    permit.owner !== owner ||
    permit.appointment !== appointment ||
    permit.weeklyUsed >= 100 - permit.reserve ||
    permit.publication !== (permit.duty === "ready-pr") ||
    (permit.duty === "ready-pr" && ["reviewer", "auditor"].includes(role)) ||
    !current() ||
    !receiver.eligible()
  )
    return refuse("The approval, assignment, account or remaining capacity changed.");

  const grant: ClaudeGrant = {
    assignment,
    owner,
    appointment,
    receiver: session,
    cwd,
    session,
    account,
    attemptId: attempt,
    mode: permit.permission,
    subscription: true,
    paidUsageDisabled: permit.creditsOff,
    capacityApproved: permit.capacity,
    editingAuthorized: permit.approved,
    publicationControlled: permit.publication,
    deliverable: permit.duty,
    reviewDiff: permit.reviewDiff,
  };
  let stage = "approval";
  let reason: string | undefined;
  let childObserved = false;
  const diagnose = (next: string, failure?: string) => {
    if (next === "child-verified") childObserved = true;
    if (reason) return;
    stage = next;
    reason = failure;
  };
  const plan = permit.testFirstFile
    ? { workspace: sessionId, file: permit.testFirstFile }
    : undefined;
  const work = new ChildWork(session, cwd, role, diagnose, plan);
  async function verifyPublication(action: string, childId: string, requestDigest: string) {
    if (!current()) return false;
    const challenge = crypto.randomUUID();
    const proof = publication.safeParse(
      await receiver.verifyPublication({
        attempt,
        challenge,
        action,
        childId,
        workspace: sessionId,
        requestDigest,
      })
    );
    return (
      proof.success &&
      proof.data.attempt === attempt &&
      proof.data.challenge === challenge &&
      proof.data.requestDigest === requestDigest &&
      authorizedOrigin(proof.data.direct, false) &&
      proof.data.direct.thread.createdAt === permit.direct.thread.createdAt &&
      current() &&
      receiver.eligible()
    );
  }

  const host = enrolledClaudeHost((request) => {
    if (!isDeepStrictEqual(request, assignment)) return;
    return {
      grant,
      diagnose,
      binary,
      supplementReads: permit.projectReads,
      current: () => (current() ? grant : undefined),
      verifyEnrollment: () => receiver.eligible(),
      consume: () => current() && receiver.reserve(preparationId),
      close: () => undefined,
      tool: (event) => work.record(event),
      beforePublication:
        permit.duty === "ready-pr"
          ? (event, liveChild) =>
              work.beforePublication(event, {
                workspace: sessionId,
                liveChild,
                verify: verifyPublication,
              })
          : undefined,
      async verifyWork(status, observed) {
        const { childId, answerDigest, answer } = observed;
        const tools = work.check(childId);
        if (
          !tools ||
          !current() ||
          !["session_read_file", "memory_search", "memory_get"].every((name) =>
            tools.includes(name)
          )
        ) {
          diagnose(
            "work",
            !tools
              ? "unlinked-child-tools"
              : !current()
                ? "owner-changed"
                : "missing-required-reads"
          );
          return;
        }
        const writes = ["session_commit", "session_pr_create"];
        if (
          permit.duty === "ready-pr"
            ? !writes.every((name) => tools.includes(name))
            : tools.some((name) => submission.test(name))
        ) {
          diagnose("work", "publication-duty-mismatch");
          return;
        }
        diagnose("verification");
        receiver.saveAnswer(answer);
        receiver.report({
          attempt,
          childId,
          model,
          role,
          answerDigest,
          toolCount: tools.length,
          ...(plan && { reproduction: work.reproductionProof() }),
          stderrBytes: status.stderrBytes,
          duty: permit.duty,
          updateObserved: tools.includes("session_update"),
        });
        const proof = confirmation.safeParse(await receiver.confirm("verify"));
        if (
          !proof.success ||
          proof.data.attempt !== attempt ||
          Boolean(proof.data.testFirstVerified) !== Boolean(plan) ||
          !authorizedOrigin(proof.data.direct, true) ||
          !current() ||
          !receiver.eligible()
        ) {
          diagnose("verification", "owner-or-evidence-changed");
          return;
        }
        diagnose("settlement");
        const { commit, remote, prHead, draft } = proof.data;
        return {
          preparationId,
          attemptId: attempt,
          childId,
          account,
          taskId,
          workspace: sessionId,
          cwd,
          role,
          model,
          answerDigest,
          tools,
          failures: [],
          verifiedReads: proof.data.readsVerified,
          allChecksPassed: proof.data.checksPassed,
          scopedDiffVerified: proof.data.checkedDiff,
          commit,
          remote,
          prHead,
          draft,
          exitCode: status.exitCode,
          complete: proof.data.complete,
        };
      },
    };
  });
  const returned = await deliverClaudeAgent(original, host, batch);
  if (returned.state === "completed") return returned;
  return {
    ...returned,
    stage,
    childObserved,
    reason:
      reason ??
      ("reason" in returned
        ? returned.reason
        : stage === "settlement"
          ? "receipt-mismatch"
          : "unconfirmed"),
  };
}
