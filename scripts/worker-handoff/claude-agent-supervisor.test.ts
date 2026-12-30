import { expect, test } from "bun:test";
import { runCommand } from "../deliver-claude-agent";
import { inspectClaudeAssignment } from "./claude-agent";
import { child, model, packet, prompt, session, withStandIn } from "./claude-agent-fixture";
import { ChildWork } from "./claude-agent-outcome";
import { reserveOnce } from "./claude-agent-local";
import { supervise, type LocalReceiver } from "./claude-agent-supervisor";

const now = Date.parse("2026-12-29T19:00:00.000Z");
const attempt = "b3e4af21-d001-4331-8079-8da5e529ab20";
const owner = "b04e9a2e-d34f-45c9-ab5c-40220a982d47";
const appointment = "2026-12-28T04:05:01.000Z";
const head = "a".repeat(40);

function scenario(cwd: string, binary: string, body = prompt) {
  const original = packet(body);
  const assignment = inspectClaudeAssignment(original);
  if (assignment.state !== "prepared") throw new Error("Unexpected assignment");
  const issued = {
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
    confirm: async (phase) => (phase === "approve" ? issued : envelope),
  };
  return { original, issued, host, writes, output, status, receipts, envelope };
}

test("one supervisor command runs the enrolled parent, checks its real hooks and settles once", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { host, original, output, writes, receipts } = scenario(cwd, binary);
    const result = await supervise(original, host);
    expect(result.state).toBe("completed");
    expect(writes).toHaveLength(1);
    expect(receipts).toEqual(["Ready"]);
    expect(JSON.stringify(output)).not.toContain(prompt);
    expect(JSON.stringify(output)).not.toContain("Ready");
    expect((await supervise(original, host)).state).toBe("reconcile");
    expect(receipts).toHaveLength(1);
  });
});

test("a prepared packet cannot grant its own launch or change the live assignment", async () => {
  for (const change of [
    { owner: "unknown" },
    { task: "mt#4321" },
    { workspace: session },
    { role: "reviewer" },
    { model: "sonnet" },
    { permission: "bypassPermissions" },
    { creditsOff: false },
    { reserve: 0 },
    { weeklyUsed: 95 },
    { capacity: false },
    { approved: false },
    { authorizedUntil: now },
    { preparation: "0".repeat(64) },
    { publication: false },
    { appointment: "2026-12-29T01:01:01.000Z" },
    { attempt: session },
  ]) {
    const { host, original, issued, writes, receipts } = scenario("/unavailable", "/unavailable");
    Object.assign(issued, change);
    expect((await supervise(original, host)).state).toBe("unavailable");
    expect(writes).toHaveLength(0);
    expect(receipts).toHaveLength(0);
  }
});

test("a transfer after preview or an ineligible billing route prevents a reservation", async () => {
  for (const withdrawn of [true, false]) {
    const { host, original, status, writes } = scenario("/unavailable", "/unavailable");
    let seen = 0;
    host.inspect = () => (++seen > 1 && withdrawn ? undefined : status);
    host.eligible = () => withdrawn;
    expect((await supervise(original, host)).state).toBe("unavailable");
    expect(writes).toHaveLength(0);
  }
});

test("clean intake does not settle an unconfirmed remote head", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { host, original, envelope, writes } = scenario(cwd, binary);
    envelope.prHead = "b".repeat(40);
    expect((await supervise(original, host)).state).toBe("reconcile");
    expect(writes).toHaveLength(1);
  });
});

test("an unavailable enrollment and malformed approval both leave the original unused", async () => {
  for (const issue of ["identity", "instruction", "copy"]) {
    const { original, host, writes, receipts, issued } = scenario("/unavailable", "/unavailable");
    if (issue === "identity") host.inspect = () => undefined;
    if (issue === "instruction") original.prompt += "extra";
    if (issue === "copy") host.confirm = async () => ({ ...issued, approvalFrom: "worker" });
    expect((await supervise(original, host)).state).toBe("unavailable");
    expect(writes).toHaveLength(0);
    expect(receipts).toHaveLength(0);
  }
});

test("a lost approval after a confirmed claim leaves the reservation spent", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { host, original, writes, receipts, status } = scenario(cwd, binary);
    host.inspect = () => (writes.length ? undefined : status);
    expect((await supervise(original, host)).state).toBe("reconcile");
    expect(writes).toHaveLength(1);
    expect(receipts).toHaveLength(0);
  });
});

test("a new holder cannot accept the original result after receipt", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { host, original, status, envelope, issued } = scenario(cwd, binary);
    host.confirm = async (phase) => {
      if (phase === "approve") return issued;
      status.appointment = "2026-12-29T18:00:00.000Z";
      return envelope;
    };
    expect(await supervise(original, host)).toMatchObject({
      state: "reconcile",
      mayRetry: false,
      stage: "verification",
      reason: "owner-or-evidence-changed",
      childObserved: true,
    });
  });
});

test("a separate denial or failed nested tool result survives later correct tools", () => {
  const sample = {
    hook_event_name: "PostToolUse",
    session_id: session,
    cwd: "/assigned",
    agent_id: child,
    agent_type: "implementer",
    tool_use_id: "read",
    tool_name: "mcp__minsky__session_read_file",
    tool_response: { success: true },
  };
  for (const bad of [
    { hook_event_name: "PermissionDenied" },
    { hook_event_name: "PostToolUseFailure" },
    { agent_id: "another" },
    { agent_type: "reviewer" },
    { session_id: "elsewhere" },
    { cwd: "/other" },
    { tool_response: { success: false } },
    { tool_response: { isError: true } },
    { tool_response: { result: { exitCode: 1 } } },
    { tool_response: { content: [{ type: "text", text: '{"timedOut":true}' }] } },
  ]) {
    const work = new ChildWork(session, "/assigned", "implementer");
    work.record({ ...sample, ...bad });
    work.record({ ...sample, tool_use_id: "another" });
    expect(work.check(child)).toBeUndefined();
  }
  const work = new ChildWork(session, "/assigned", "implementer");
  work.record(sample);
  expect(work.check(child)).toEqual(["session_read_file"]);
});

test("a preview reads the original only, execution uses the same packet and a fresh claim once", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { original, issued, envelope, host, output } = scenario(cwd, binary);
    const stages: string[] = [];
    const terminal = {
      report: host.report,
      async read(phase: "assignment" | "approve" | "verify") {
        stages.push(phase);
        return { assignment: { original, batch: 1 }, approve: issued, verify: envelope }[phase];
      },
    };
    let opens = 0;
    const open = async () => {
      opens++;
      return {
        ...host,
        confirm: terminal.read,
        reserve: (id: string) => !!reserveOnce(cwd, id, attempt),
      };
    };
    expect(await runCommand([], terminal, open)).toBe(0);
    expect(opens).toBe(0);
    expect(output).toContainEqual(
      expect.objectContaining({ preview: true, execute: "--execute", started: false })
    );
    expect(await runCommand(["--execute"], terminal, open)).toBe(0);
    expect(stages).toEqual(["assignment", "assignment", "approve", "verify"]);
    expect(output).toContainEqual(expect.objectContaining({ updateObserved: true }));
    expect(await runCommand(["--execute"], terminal, open)).not.toBe(0);
    expect(stages.filter((value) => value === "verify")).toHaveLength(1);
    expect(opens).toBe(2);
    expect(JSON.stringify(output)).not.toContain("café");
  });
});

test("unavailable receiver and unknown command never read approvals", async () => {
  const stages: string[] = [];
  const terminal = {
    report: () => {},
    async read(phase: string) {
      stages.push(phase);
      return { original: packet(), batch: 1 };
    },
  };
  expect(await runCommand(["--approval"], terminal, async () => undefined)).not.toBe(0);
  expect(stages).toHaveLength(0);
  expect(await runCommand(["--execute"], terminal, async () => undefined)).not.toBe(0);
  expect(stages).toEqual(["assignment"]);
});

test("a direct owner must corroborate live Codex and the exact current task on both sides", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { host, original, issued, envelope, status } = scenario(cwd, binary);
    status.appointment = issued.appointment = "direct";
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
    for (const invalid of [
      undefined,
      { ...direct, assignmentOwner: session },
      { ...direct, thread: { ...direct.thread, status: "idle" } },
      { ...direct, thread: { ...direct.thread, id: session } },
      ...[
        { branch: "task/mt-4321" },
        { workdir: "/other" },
        { taskId: "mt#4456" },
        { sessionId: session },
        { status: "PR_OPEN" },
      ].map((fields) => ({ ...direct, checkout: { ...direct.checkout, ...fields } })),
    ]) {
      host.confirm = async () => ({ ...issued, direct: invalid });
      expect((await supervise(original, host)).state).toBe("unavailable");
    }
    host.confirm = async (phase) =>
      phase === "approve"
        ? { ...issued, direct }
        : {
            ...envelope,
            direct: { ...direct, checkout: { ...direct.checkout, status: "PR_OPEN" } },
          };
    expect((await supervise(original, host)).state).toBe("completed");
  });
});

test("ordinary project findings use one approved private role with the exact existing instructions", async () => {
  for (const role of ["reviewer", "auditor"] as const) {
    // The installed reviewer requires the approved diff path. A task ID alone selects posting.
    const reviewDiff = role === "reviewer" ? "/tmp/section.diff" : undefined;
    const brief = reviewDiff ? `Review ${reviewDiff} lines 2-8 privately.` : prompt;
    await withStandIn(
      brief,
      async (cwd, binary) => {
        const { original, issued, host, receipts, writes } = scenario(cwd, binary, brief);
        original.agentType = role;
        original.handoff.launch.subagent_type = role;
        host.confirm = async (phase) =>
          phase === "approve"
            ? {
                ...issued,
                role,
                duty: "findings",
                publication: false,
                projectReads: true,
                reviewDiff,
              }
            : {
                attempt,
                readsVerified: true,
                checkedDiff: true,
                checksPassed: true,
                complete: true,
              };
        expect((await supervise(original, host)).state).toBe("completed");
        expect(receipts).toEqual(["Ready"]);
        expect(writes).toHaveLength(1);
      },
      role
    );
  }
});

test("requests for extra role tools cannot change an implementation assignment", async () => {
  const { original, issued, host, writes } = scenario("/unused", "/unused");
  host.confirm = async () => ({ ...issued, projectReads: true });
  expect((await supervise(original, host)).state).toBe("unavailable");
  expect(writes).toHaveLength(0);
});

test("an unconfirmed claim has an actionable private diagnosis without leaking the assignment", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { original, host, output } = scenario(cwd, binary);
    host.reserve = () => false;
    const result = await supervise(original, host);
    expect(result).toMatchObject({
      state: "reconcile",
      mayRetry: false,
      stage: "reservation",
      reason: "not-confirmed",
      childObserved: false,
    });
    for (const privateValue of [prompt, cwd, binary, host.inspect()?.account]) {
      expect(JSON.stringify([result, output])).not.toContain(String(privateValue));
    }
  });
});

test("an owner-approved test-first pair needs independent verification through the live hook", async () => {
  for (const checked of [false, true]) {
    await withStandIn(
      prompt,
      async (cwd, binary) => {
        const { host, original, issued, envelope, output } = scenario(cwd, binary);
        host.confirm = async (phase) =>
          phase === "approve"
            ? { ...issued, testFirstFile: "tests/domain/reads.test.ts" }
            : { ...envelope, ...(checked && { testFirstVerified: true }) };
        const response = await supervise(original, host);
        expect(output).toContainEqual(
          expect.objectContaining({
            reproduction: { failed: 1, passed: 2 },
          })
        );
        expect(response.state).toBe(checked ? "completed" : "reconcile");
      },
      undefined,
      true
    );
  }
});

test("test-first evidence cannot be requested from a different role or an unsafe path", async () => {
  const { original, issued, host, writes } = scenario("/unused", "/unused");
  for (const values of [
    { testFirstFile: "../reads.test.ts" },
    { testFirstFile: "src/ordinary.ts" },
    { testFirstFile: "reads.test.ts", duty: "findings", publication: false },
  ]) {
    host.confirm = async () => ({ ...issued, ...values });
    expect((await supervise(original, host)).state).toBe("unavailable");
  }
  expect(writes).toHaveLength(0);
});
