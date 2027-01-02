import { inspectClaudeAssignment } from "./claude-agent";
import { model, packet, prompt, session } from "./claude-agent-fixture";
import type { LocalReceiver } from "./claude-agent-supervisor";

export const now = Date.parse("2026-12-29T19:00:00.000Z");
export const attempt = "b3e4af21-d001-4331-8079-8da5e529ab20";
export const owner = "b04e9a2e-d34f-45c9-ab5c-40220a982d47";
const appointment = "2026-12-28T04:05:01.000Z";
const head = "a".repeat(40);

export function scenario(cwd: string, binary: string, body = prompt) {
  const original = packet(body);
  const assignment = inspectClaudeAssignment(original);
  if (assignment.state !== "prepared") throw new Error("Unexpected assignment");
  const direct = {
    thread: { id: owner, kind: "codex", status: "active", createdAt: 1798199111 },
    checkout: {
      taskId: original.taskId,
      sessionId: original.sessionId,
      status: "CREATED",
      branch: "task/mt-8887",
      workdir: cwd,
    },
    assignmentOwner: owner,
  };
  const issued = {
    issuer: {
      role: assignment.role,
      batch: assignment.batch,
      assignmentDigest: assignment.assignmentDigest,
    },
    direct,
    attempt,
    task: original.taskId,
    workspace: original.sessionId,
    owner,
    appointment,
    preparation: assignment.preparationId,
    model,
    role: "implementer",
    duty: "ready-pr",
    permission: "default",
    authorizedUntil: now + 60000,
    weeklyUsed: 3,
    reserve: 5,
    approved: true,
    creditsOff: true,
    capacity: true,
    publication: true,
  };
  const status = { owner, appointment, cwd, binary, account: "bound-to-local-included-plan" };
  const writes: string[] = [];
  const output: unknown[] = [];
  const receipts: string[] = [];
  const envelope = {
    direct: structuredClone(direct),
    attempt,
    readsVerified: true,
    checkedDiff: true,
    checksPassed: true,
    complete: true,
    commit: head,
    remote: head,
    prHead: head,
    draft: false,
  };
  const host: LocalReceiver = {
    now: () => now,
    attempt,
    session,
    inspect: () => ({ ...status }),
    eligible: () => true,
    reserve: (id) => {
      if (writes.includes(id)) return false;
      writes.push(id);
      return true;
    },
    saveAnswer: (answer) => {
      receipts.push(answer);
    },
    report: (row) => output.push(row),
    verifyPublication: async ({ challenge, requestDigest }) => ({
      attempt,
      challenge,
      requestDigest,
      direct: structuredClone(direct),
      checkedDiff: true,
      checksPassed: true,
    }),
    confirm: async (phase) => (phase === "approve" ? issued : envelope),
  };
  return { original, issued, host, writes, output, status, receipts, envelope };
}
