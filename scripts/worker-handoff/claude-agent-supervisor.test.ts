import { expect, test } from "bun:test";
import { inspectClaudeAssignment } from "./claude-agent";
import { runCommand } from "../deliver-claude-agent";
import { attempt, now, owner, scenario } from "./claude-agent-supervisor-fixture";
import { packet, prompt, session, withStandIn } from "./claude-agent-fixture";
import { reserveOnce } from "./claude-agent-local";
import { supervise } from "./claude-agent-supervisor";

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

test("the ordinary hook stops parent actions and publication after failed checks before execution", async () => {
  for (const probe of ["session_pr_merge", "git_push", "session_pr_create"] as const) {
    await withStandIn(
      prompt,
      async (cwd, binary) => {
        const { host, original, receipts } = scenario(cwd, binary);
        const outcome = await supervise(original, host);
        expect(await Bun.file(`${cwd}/publication-result`).text()).toBe("stopped");
        expect(outcome.state).toBe("reconcile");
        expect(receipts).toEqual([]);
      },
      undefined,
      false,
      probe
    );
  }
}, 30_000);

test("an echoed role or a replaced sibling cannot change the issuer's assignment", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const tries: string[] = [];
    for (const change of ["role", "sibling", "batch"] as const) {
      const { host, issued, original } = scenario(cwd, binary);
      host.reserve = () => {
        tries.push(change);
        return false;
      };
      if (change === "role") {
        original.agentType = original.handoff.launch.subagent_type = issued.role = "cleaner";
      }
      const group = (prompts: string[]) => ({
        ...packet(prompts[0]),
        batches: prompts.map((body, i) => ({
          prompt: body,
          agentType: "implementer",
          suggestedModel: original.suggestedModel,
          harness: original.harness,
          batchIndex: i + 1,
          totalBatches: prompts.length,
        })),
        handoff: {
          ...packet(prompts[0]).handoff,
          batchIdentities: prompts.map((p) => packet(p).handoff.prepared),
        },
      });
      const sibling = "Other assignment";
      const source = group([prompt, sibling]);
      const candidate =
        change === "sibling" ? group([prompt, "Changed"]) : group([sibling, prompt]);
      if (change !== "role") {
        const held = inspectClaudeAssignment(change === "batch" ? candidate : source);
        if (held.state !== "prepared") throw new Error("Missing issuer copy");
        Object.assign(issued, {
          issuer: { role: held.role, batch: held.batch, assignmentDigest: held.assignmentDigest },
        });
      }
      const input = change === "role" ? original : candidate;
      const batch = change === "batch" ? 2 : 1;
      expect(inspectClaudeAssignment(input, batch)).toMatchObject({
        state: "prepared",
        preparationId: issued.preparation,
      });
      await supervise(input, host, batch);
    }
    expect(tries).toEqual([]);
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

test("registered status cannot settle a different checkout", async () => {
  await withStandIn(prompt, async (cwd, binary) => {
    const { original, host, envelope, writes } = scenario(cwd, binary);
    envelope.direct.checkout.branch = "task/mt-4321";
    expect((await supervise(original, host)).state).toBe("reconcile");
    expect(writes).toHaveLength(1);
  });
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
    expect(JSON.stringify(output)).not.toContain(issued.issuer.assignmentDigest);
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

for (const origin of ["registered", "direct"]) {
  test(`a ${origin} owner must corroborate live Codex and the exact task on both sides`, async () => {
    await withStandIn(prompt, async (cwd, binary) => {
      const { host, original, issued, envelope, status } = scenario(cwd, binary);
      if (origin === "direct") status.appointment = issued.appointment = "direct";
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
}

test("ordinary project findings use one approved private role with the exact existing instructions", async () => {
  for (const role of ["reviewer", "auditor"] as const) {
    // The installed reviewer requires the approved diff path. A task ID alone selects posting.
    const reviewDiff = role === "reviewer" ? "/tmp/section.diff" : undefined;
    const brief = reviewDiff ? `Review ${reviewDiff} lines 2-8 privately.` : prompt;
    await withStandIn(
      brief,
      async (cwd, binary) => {
        const { original, issued, host, receipts, writes, envelope } = scenario(cwd, binary, brief);
        original.agentType = role;
        original.handoff.launch.subagent_type = role;
        host.confirm = async (phase) =>
          phase === "approve"
            ? {
                ...issued,
                issuer: { ...issued.issuer, role },
                role,
                duty: "findings",
                publication: false,
                projectReads: true,
                reviewDiff,
              }
            : {
                attempt,
                direct: envelope.direct,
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

// Each independent stand-in gets the normal test deadline, including its hook subprocesses.
for (const checked of [false, true]) {
  test(`an owner-approved test-first pair ${checked ? "passes with" : "requires"} independent verification through the live hook`, async () => {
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
  });
}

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
