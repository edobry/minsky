import { expect, test } from "bun:test";
import { prepareIdentity } from "@minsky/domain/session/worker-receipt";
import {
  child,
  fixture,
  prompt,
  taskId,
  sessionId,
  target,
  model,
  packet,
} from "./claude-agent-fixture";
import { inspectClaudeAssignment, deliverClaudeAgent } from "./claude-agent";

test("inspect the original implementation without granting a launch or disclosing the prompt", () => {
  const original = packet();
  const result = inspectClaudeAssignment(original);
  expect(result).toMatchObject({
    state: "prepared",
    model,
    taskId,
    sessionId,
    role: "implementer",
    preparationId: original.handoff.prepared.preparationId,
    parentClient: "unknown",
    batch: 1,
  });
  expect(result).not.toHaveProperty("prompt");
  expect(inspectClaudeAssignment({ ...original, prompt: prompt.trim() }).state).toBe("unavailable");
});

test("an exact live Agent request and child can succeed even if init omitted Agent", async () => {
  const original = packet();
  const { host, observed } = fixture(original, prompt);
  const result = await deliverClaudeAgent(original, host);
  expect(result).toMatchObject({ state: "completed", model, childId: child, mayRetry: false });
  expect(observed).toMatchObject({ calls: 1, consumed: 1, closed: 1, permitted: true });
  expect(observed.args).toContain(model);
  expect(observed.args).not.toContain("--agent");
  expect(observed.args.join(" ")).not.toContain("café");
  expect(observed.stdin).toContain(JSON.stringify(prompt));
  expect(JSON.stringify(result)).not.toContain("café");
});

test("a Task denial and an error tool result survive a successful parent exit", async () => {
  const original = packet();
  const { host, lease, events } = fixture(original, prompt);
  const [result] = events.reply.message.content;
  if (!result) throw new Error("Missing synthetic tool result");
  result.is_error = true;
  events.end.permission_denials.push({ tool_name: "Task" });
  lease.run = async (_, observe) => {
    observe.stream(events.init);
    observe.stream(events.request);
    observe.beforeAgent(events.before);
    observe.stream(events.reply);
    observe.stream(events.end);
    return undefined;
  };
  expect(await deliverClaudeAgent(original, host)).toMatchObject({
    state: "reconcile",
    mayRetry: false,
  });
});

test("an early acknowledgement, repeated init and another result preserve earlier denials", async () => {
  for (const denied of [false, true]) {
    const original = packet();
    const { lease, host, evidence, events } = fixture(original, prompt);
    lease.run = async (_, observe) => {
      observe.stream(events.init);
      observe.stream(events.request);
      expect(observe.beforeAgent(events.before)).toBe(true);
      observe.hook(events.start);
      observe.stream(events.started);
      observe.stream(events.reply);
      observe.stream(events.inference);
      observe.stream({ ...events.end, permission_denials: denied ? [{ tool_name: "Task" }] : [] });
      observe.hook(events.stop);
      observe.stream(events.init);
      observe.stream(events.notification);
      observe.stream(events.end);
      return evidence;
    };
    expect((await deliverClaudeAgent(original, host)).state).toBe(
      denied ? "reconcile" : "completed"
    );
  }
});

test("require the complete child, task and invocation relationship", async () => {
  for (const mismatch of [
    "child",
    "request",
    "role",
    "model",
    "stop",
    "status",
    "task",
    "notification",
    "pre",
    "input",
  ]) {
    const original = packet();
    const { host, events, observed } = fixture(original, prompt);
    if (mismatch === "child") events.inference.agent_id = "other";
    if (mismatch === "request") events.inference.parent_tool_use_id = "other";
    if (mismatch === "role") events.inference.subagent_type = "reviewer";
    if (mismatch === "model") events.inference.message.model = "claude-sonnet-5-6";
    if (mismatch === "stop") events.stop.agent_id = "other";
    if (mismatch === "status") events.notification.status = "failed";
    if (mismatch === "task") events.started.task_id = "other";
    if (mismatch === "notification") events.notification.tool_use_id = "other";
    if (mismatch === "pre") events.before.tool_use_id = "other";
    if (mismatch === "input") events.before.tool_input.prompt = prompt.normalize("NFD");
    expect((await deliverClaudeAgent(original, host)).state).toBe("reconcile");
    if (mismatch === "pre" || mismatch === "input") expect(observed.permitted).toBe(false);
  }
});

test("findings are an output, ordinary Claude roles keep normal project access", async () => {
  for (const role of ["implementer", "reviewer", "auditor"]) {
    const original = packet();
    original.agentType = role;
    original.handoff.launch.subagent_type = role;
    // Supplying the actual assigned diff keeps a private reviewer in section mode.
    const reviewDiff = role === "reviewer" ? "/tmp/section.diff" : undefined;
    original.prompt = reviewDiff
      ? `Review ${reviewDiff} lines 2-8 privately.`
      : "Compare these two files and return findings.";
    original.handoff.prepared = prepareIdentity({
      taskId,
      sessionId,
      target,
      parentClient: "unknown",
      prompt: original.prompt,
      readOnly: false,
    });
    const { host, route, evidence, lease, observed } = fixture(original, original.prompt);
    route.deliverable = "findings";
    if (reviewDiff) Object.assign(route, { reviewDiff });
    route.publicationControlled = false;
    const run = lease.run;
    lease.run = async (input, observer) => {
      await run(input, observer);
      const report: Record<string, unknown> = { ...evidence, tools: evidence.tools.slice(0, 3) };
      for (const key of ["commit", "remote", "prHead", "draft"]) delete report[key];
      return report;
    };
    expect((await deliverClaudeAgent(original, host)).state).toBe("completed");
    expect(observed.args).not.toContain("--disallowedTools");
    expect(observed.args).not.toContain("--tools");
    expect(observed.args).not.toContain("--dangerously-skip-permissions");
  }
});

test("an observed response is reported once with its time and opaque ids, never its content", async () => {
  for (const changed of [false, true]) {
    const original = packet();
    const { host, lease, route, events } = fixture(original, prompt);
    const seen: unknown[] = [];
    lease.onWorkerInference = (event) => {
      seen.push(event);
    };
    Object.assign(events.inference, { timestamp: "2026-12-29T18:47:18.157Z" });
    Object.assign(events.inference.message, { id: "msg_161" });
    if (changed) events.started.task_id = "other";
    const run = lease.run;
    lease.run = (input, observer) =>
      run(input, {
        ...observer,
        stream: (event) => {
          observer.stream(event);
          if (event === events.inference) observer.stream(event);
        },
      });
    const result = await deliverClaudeAgent(original, host);
    expect(result.state).toBe(changed ? "reconcile" : "completed");
    expect(seen).toEqual(
      changed
        ? []
        : [
            {
              atMs: Date.parse("2026-12-29T18:47:18.157Z"),
              attemptId: route.attemptId,
              responseId: "msg_161",
              model,
            },
          ]
    );
  }
});

test("a bound init may recur on wake but a different receiver never inherits the launch", async () => {
  for (const drift of [false, true]) {
    const original = packet();
    const { host, lease, events } = fixture(original, prompt);
    const run = lease.run;
    lease.run = (input, observe) =>
      run(input, {
        ...observe,
        stream: (event) => {
          observe.stream(event);
          if (event === events.notification)
            observe.stream({ ...events.init, model: drift ? "other" : model });
        },
      });
    expect((await deliverClaudeAgent(original, host)).state).toBe(
      drift ? "reconcile" : "completed"
    );
  }
});

test("even outer delimiters added to an otherwise intact prompt stop the live call", async () => {
  const original = packet();
  const { host, events, observed } = fixture(original, prompt);
  const changed = `${"x".repeat(17)}${prompt}${"y".repeat(18)}`;
  const block = events.request.message.content[0];
  if (!block) throw new Error("Missing synthetic request");
  block.input.prompt = changed;
  events.before.tool_input.prompt = changed;
  expect((await deliverClaudeAgent(original, host)).state).toBe("reconcile");
  expect(observed.permitted).toBe(false);
});

test("a foreground Agent can omit run_in_background or use literal false at either observation", async () => {
  for (const [requested, observed, allowed] of [
    [{}, {}, true],
    [{ run_in_background: false }, { run_in_background: false }, true],
    [{}, { run_in_background: false }, true],
    [{ run_in_background: false }, {}, true],
    [{ run_in_background: true }, {}, false],
    [{}, { run_in_background: "false" }, false],
    [{ run_in_background: null }, { run_in_background: null }, false],
    [{ run_in_background: 0 }, { run_in_background: 0 }, false],
    [{ resume: "previous" }, { resume: "previous" }, false],
  ] as const) {
    const original = packet();
    const { host, events, observed: calls } = fixture(original, prompt);
    const block = events.request.message.content[0];
    if (!block) throw new Error("Missing synthetic request");
    Object.assign(block.input, requested);
    Object.assign(events.before.tool_input, observed);
    expect((await deliverClaudeAgent(original, host)).state).toBe(
      allowed ? "completed" : "reconcile"
    );
    expect(calls.permitted).toBe(allowed);
  }
});

test("same response id at two different times withholds acceptance", async () => {
  const original = packet();
  const { host, lease, events } = fixture(original, prompt);
  Object.assign(events.inference, { timestamp: "2026-12-29T18:47:18.157Z" });
  Object.assign(events.inference.message, { id: "msg_duplicate" });
  const run = lease.run;
  lease.run = (input, observer) =>
    run(input, {
      ...observer,
      stream: (event) => {
        observer.stream(event);
        if (event === events.inference)
          observer.stream({ ...events.inference, timestamp: "2026-12-29T18:47:18.158Z" });
      },
    });
  expect((await deliverClaudeAgent(original, host)).state).toBe("reconcile");
});

test("unknown, withdrawn and conflicting grants have no child effects", async () => {
  for (const invalid of [
    { owner: "unknown" },
    { account: "" },
    { subscription: false },
    { paidUsageDisabled: false },
    { capacityApproved: false },
    { editingAuthorized: false },
    { publicationControlled: false },
    { session: sessionId },
    { mode: "bypassPermissions" },
  ]) {
    const original = packet();
    const { host, observed, route } = fixture(original, prompt);
    Object.assign(route, invalid);
    expect((await deliverClaudeAgent(original, host)).state).toBe("unavailable");
    expect(observed.calls).toBe(0);
    expect(observed.consumed).toBe(0);
  }
  const original = packet();
  const { host, lease, route, observed } = fixture(original, prompt);
  lease.current = () => ({ ...route });
  expect((await deliverClaudeAgent(original, host)).state).toBe("unavailable");
  expect(observed.calls).toBe(0);
});

test("an admission remains spent across failure, reentry and a second handle", async () => {
  const original = packet();
  const { host, lease, observed } = fixture(original, prompt);
  let starts = 0;
  lease.run = async () => {
    starts++;
    throw new Error(prompt);
  };
  const [first, second] = await Promise.all([
    deliverClaudeAgent(original, host),
    deliverClaudeAgent(original, host),
  ]);
  expect(first).toEqual({ state: "reconcile", mayRetry: false });
  expect(second.state).toBe("unavailable");
  expect(starts).toBe(1);
  expect(observed.consumed).toBe(1);
  const reopened = fixture(original, prompt);
  reopened.lease.consume = () => false;
  expect((await deliverClaudeAgent(original, reopened.host)).state).toBe("reconcile");
  expect(reopened.observed.calls).toBe(0);
});

test("a duplicate preparation or stale sibling prevents delivery before acquiring the host", async () => {
  const first = packet();
  const next = "Second group only";
  const batches = [prompt, next].map((body, index) => ({
    prompt: body,
    batchIndex: index + 1,
    totalBatches: 2,
    suggestedModel: model,
    agentType: first.agentType,
    harness: first.harness,
  }));
  const batchIdentities = batches.map(({ prompt: body }) =>
    prepareIdentity({
      taskId,
      sessionId,
      target,
      parentClient: first.handoff.parentClient,
      prompt: body,
      readOnly: false,
    })
  );
  const original = { ...first, batches, handoff: { ...first.handoff, batchIdentities } };
  const { host, observed } = fixture(original, next, 2);
  expect((await deliverClaudeAgent(original, host, 2)).state).toBe("completed");
  expect(observed.stdin).toContain(next);
  expect(observed.stdin).not.toContain("café");
  expect(inspectClaudeAssignment(original, 3).state).toBe("unavailable");
  const sibling = batches[1];
  if (!sibling) throw new Error("Missing second batch");
  sibling.prompt += " ";
  expect(inspectClaudeAssignment(original, 1).state).toBe("unavailable");
  expect(inspectClaudeAssignment(original, 2).state).toBe("unavailable");
});

test("a successful parent process cannot prove a different checkout, unconfirmed PR or incomplete checks", async () => {
  for (const invalid of [
    { cwd: "/other" },
    { workspace: "other" },
    { childId: "other" },
    { answerDigest: "other" },
    { verifiedReads: false },
    { failures: ["unknown"] },
    { allChecksPassed: false },
    { exitCode: 1 },
    { prHead: "f".repeat(40) },
    { draft: true },
    { complete: false },
  ]) {
    const original = packet();
    const { host, evidence } = fixture(original, prompt);
    Object.assign(evidence, invalid);
    expect((await deliverClaudeAgent(original, host)).state).toBe("reconcile");
  }
});

test("a ready PR receipt cannot include a parent-only action", async () => {
  for (const tool of [
    "session_pr_merge",
    "session_pr_approve",
    "pull_request_review_write",
    "mcp__github__merge_pull_request",
    "mcp__other__session_commit",
  ]) {
    const original = packet();
    const { host, evidence } = fixture(original, prompt);
    evidence.tools.push(tool);
    expect((await deliverClaudeAgent(original, host)).state).toBe("reconcile");
  }
});

test("an ordinary reviewer cannot be granted the ready PR duty", async () => {
  const original = packet();
  original.agentType = "reviewer";
  original.handoff.launch.subagent_type = "reviewer";
  const { host, observed } = fixture(original, prompt);
  expect((await deliverClaudeAgent(original, host)).state).toBe("unavailable");
  expect(observed.calls).toBe(0);
});
