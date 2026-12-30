import { test, expect } from "bun:test";
import { prepareIdentity } from "@minsky/domain/session/worker-receipt";
import { deliverClaudeAgent } from "./claude-agent";
import { enrolledClaudeHost } from "./claude-agent-host";
import { fixture, model, packet, prompt, withStandIn } from "./claude-agent-fixture";

function preparation() {
  const taskId = "mt#4321";
  const sessionId = "69e0a858-5734-46f3-b5ce-3af9ca85f451";
  const prompt = "Review the changes.\nKeep these exact bytes.\r\n";
  const parentClient = "codex";
  const target = {
    client: "claude-code",
    provider: "anthropic",
    billingRoute: "subscription",
    workerContext: "project",
    model,
  } as const;
  return {
    taskId,
    sessionId,
    prompt,
    success: true,
    status: "prepared",
    agentType: "implementer",
    harness: "claude-code",
    suggestedModel: model,
    execution: { started: false, workerState: "not-started" },
    handoff: {
      target,
      parentClient,
      catalogSource: "registry",
      evidence: "unverified",
      delivery: "handoff-required",
      launch: { tool: "Agent", input: "prompt", model, subagent_type: "implementer" },
      prepared: prepareIdentity({
        taskId,
        sessionId,
        prompt,
        parentClient,
        target,
        readOnly: false,
      }),
      required: [
        "workspace-instructions",
        "verify-scoped-rules-at-launch",
        "memory_search",
        "memory_get",
        "verify-hooks",
        "scope-and-review",
      ],
    },
  };
}

test("the enrolled adapter links the private parent to the actual hook process and settles once", async () => {
  const original = preparation();
  await withStandIn(original.prompt, async (cwd, binary) => {
    const { lease, route, evidence, observed } = fixture(original, original.prompt);
    route.cwd = cwd;
    evidence.cwd = cwd;
    let settled = 0;
    const host = enrolledClaudeHost(() => ({
      ...lease,
      binary,
      verifyEnrollment: () => true,
      verifyWork: (status) => {
        expect(status).toEqual({ exitCode: 0, streamComplete: true, stderrBytes: 0 });
        settled++;
        return evidence;
      },
    }));
    expect((await deliverClaudeAgent(original, host)).state).toBe("completed");
    expect((await deliverClaudeAgent(original, host)).state).toBe("unavailable");
    expect(settled).toBe(1);
    expect(observed.consumed).toBe(1);
  });
});

test("an auto-mode handback carries the answer independently of the stop note", async () => {
  for (const mismatch of [
    "none",
    "extra",
    "changed",
    "missing-stop",
    "missing-reply",
    "wrong-reply",
  ]) {
    const input = packet();
    const { host, events, lease } = fixture(input, prompt);
    const original = lease.run;
    const handback = {
      ...events.inference,
      message: {
        model,
        content: [
          {
            type: "tool_use",
            id: "handoff",
            name: "SubagentHandback",
            input: { message: mismatch === "changed" ? "Wrong" : "Ready" },
          },
        ],
      },
    };
    events.stop.last_assistant_message = "Report delivered to parent.";
    lease.run = (data, observe) =>
      original(data, {
        ...observe,
        stream(event) {
          observe.stream(event);
          if (event === events.inference) {
            observe.stream(handback);
            if (mismatch === "extra") observe.stream(handback);
            if (mismatch !== "missing-reply")
              observe.stream({
                ...events.inference,
                type: "user",
                message: {
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: mismatch === "wrong-reply" ? "other" : "handoff",
                      is_error: false,
                    },
                  ],
                },
              });
          }
        },
        hook(event) {
          if (event !== events.stop || mismatch !== "missing-stop") observe.hook(event);
        },
      });
    expect((await deliverClaudeAgent(input, host)).state).toBe(
      mismatch === "none" ? "completed" : "reconcile"
    );
  }
});

test("a child continuing after a provisional stop must finish again before its single notification", async () => {
  for (const control of [
    "complete",
    "missing",
    "wrong",
    "after-final",
    "denial",
    "no-new-answer",
    "identical",
    "conflict",
  ]) {
    const input = packet();
    const { host, events, lease, observed, evidence } = fixture(input, prompt);
    lease.run = async (_input, observe) => {
      observe.stream(events.init);
      observe.stream(events.request);
      expect(observe.beforeAgent(events.before)).toBeTrue();
      observe.stream(events.reply);
      observe.stream(events.started);
      observe.hook(events.start);
      observe.stream(events.inference);
      observe.hook({
        ...events.stop,
        last_assistant_message: control === "identical" ? "Ready" : "Needs more work",
      });
      observe.stream(
        control === "denial" ? { ...events.end, permission_denials: [{}] } : events.end
      );
      expect(observe.verified?.()).toBeUndefined();
      if (control === "after-final") observe.stream(events.notification);
      if (!["identical", "conflict"].includes(control)) observe.stream(events.inference);
      if (control !== "missing")
        observe.hook({
          ...events.stop,
          agent_id: control === "wrong" ? "other" : events.stop.agent_id,
          last_assistant_message:
            control === "no-new-answer" ? "" : events.stop.last_assistant_message,
        });
      observe.stream(events.notification);
      observe.stream(events.end);
      return evidence;
    };
    expect((await deliverClaudeAgent(input, host)).state).toBe(
      ["complete", "identical"].includes(control) ? "completed" : "reconcile"
    );
    expect(observed.consumed).toBe(1);
  }
});
