import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import { ClaudeResponses } from "./claude-agent-responses";
import type { ClaudeGrant } from "./claude-agent";

export interface WorkerInference {
  atMs: number;
  attemptId: string;
  responseId: string;
  model: string;
}

// Only static event names and reason codes. Never pass event content or exception text.
export type Diagnostic = (stage: string, reason?: string) => void;
export interface Observation {
  readonly privateFindings?: boolean;
  /** Feed the private parent's complete, ordered stream. Never log the raw events. */
  stream(event: unknown): void;
  /** Synchronous additional veto at the live call. Never override an ordinary denial. */
  beforeAgent(event: unknown): boolean;
  hook(event: unknown): void;
  tool?(event: unknown): void;
  liveChild?(): string | undefined;
  verified?(): { childId: string; answer: string; answerDigest: string } | undefined;
}

const id = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);
const input = z
  .object({
    prompt: z.string(),
    model: id,
    subagent_type: id,
    description: z.string().optional(),
    run_in_background: z.literal(false).default(false),
  })
  .strict();
const context = z.object({ session_id: id, cwd: id });
const init = context.extend({
  permissionMode: id,
  apiKeySource: z.literal("none").nullish(),
  model: id,
  agents: z.array(id),
  mcp_servers: z.array(z.object({ name: id, status: id })),
});
const before = context.extend({
  hook_event_name: z.literal("PreToolUse"),
  tool_use_id: id,
  tool_name: z.literal("Agent"),
  tool_input: input,
  agent_id: z.never().optional(),
});
const lifecycle = context.extend({
  hook_event_name: z.enum(["SubagentStart", "SubagentStop"]),
  agent_type: id,
  agent_id: id,
  last_assistant_message: z.string().optional(),
});
const block = z.object({
  type: id,
  id: id.optional(),
  name: id.optional(),
  input: z.unknown().optional(),
  tool_use_id: id.optional(),
  is_error: z.boolean().optional(),
});
const message = z.object({
  timestamp: z.string().optional(),
  subagent_type: id.nullish(),
  agent_id: id.nullish(),
  parent_tool_use_id: id.nullish(),
  message: z.object({ id: id.optional(), model: id.optional(), content: z.array(block) }),
});
const task = z.object({ task_id: id, tool_use_id: id, status: id.optional() });
const terminal = z.object({
  subtype: z.literal("success"),
  is_error: z.literal(false),
  permission_denials: z.array(z.unknown()).length(0),
  modelUsage: z.record(z.string(), z.object({ outputTokens: z.number().int().positive() })),
});
const envelope = z.object({
  type: id,
  subtype: id.optional(),
  session_id: id,
  error: z.unknown().optional(),
});

type Phase = "opening" | "ready" | "requested" | "admitted" | "running" | "stopped";

/** One parent, one live Agent invocation, one child. The init tool list may be deferred. */
export class AgentObservation implements Observation {
  private phase: Phase = "opening";
  private failed = false;
  private request?: { id: string; input: z.infer<typeof input> };
  private childId?: string;
  private started?: string;
  private notification = false;
  private acknowledgement = false;
  private terminal = false;
  private inferred = false;
  private readonly responses = new ClaudeResponses();
  private reported = false;
  private answer?: string;
  private provisional?: string;
  private handback?: { id: string; message: string; returned: boolean };

  constructor(
    private readonly grant: ClaudeGrant,
    private readonly current: () => boolean,
    private readonly report?: (response: WorkerInference) => void,
    private readonly diagnose?: Diagnostic
  ) {}

  private refuse(stage: string, reason: string): false {
    if (!this.failed) this.diagnose?.(stage, reason);
    this.failed = true;
    return false;
  }

  private sameContext(row: z.infer<typeof context>) {
    return row.cwd === this.grant.cwd && row.session_id === this.grant.session;
  }

  private taskEvent(event: unknown, started: boolean) {
    const parsed = task.safeParse(event);
    if (!parsed.success || !this.request || parsed.data.tool_use_id !== this.request.id)
      return this.refuse("task", "call-id");
    const { task_id, status } = parsed.data;
    if (started) {
      if (
        this.started ||
        !["admitted", "running"].includes(this.phase) ||
        (this.childId && task_id !== this.childId)
      )
        return this.refuse("task", "start-link");
      this.started = task_id;
    } else {
      if (
        this.notification ||
        this.phase !== "stopped" ||
        status !== "completed" ||
        task_id !== this.started
      )
        return this.refuse("task", "completion-link");
      this.notification = true;
      this.diagnose?.("child-terminal");
    }
  }

  private begin(event: unknown) {
    const parsed = init.safeParse(event);
    if (!parsed.success || !this.sameContext(parsed.data))
      return this.refuse("parent", "init-context");
    const { model, permissionMode, agents, mcp_servers } = parsed.data;
    const servers = mcp_servers.filter((server) => server.name === "minsky");
    if (
      model !== this.grant.assignment.model ||
      permissionMode !== this.grant.mode ||
      agents.filter((agent) => agent === this.grant.assignment.role).length !== 1 ||
      servers.length !== 1 ||
      servers[0]?.status !== "connected"
    )
      return this.refuse("parent", "model-mode-role-or-mcp");
    if (this.phase === "opening") this.phase = "ready";
    else if (!this.terminal && !this.notification) return this.refuse("parent", "init-order");
    this.terminal = false;
  }

  private recordRequest(item: z.infer<typeof block>) {
    const parsed = input.safeParse(item.input);
    const { role, alias, promptDigest } = this.grant.assignment;
    if (
      !parsed.success ||
      this.phase !== "ready" ||
      item.name !== "Agent" ||
      !item.id ||
      parsed.data.subagent_type !== role ||
      parsed.data.model !== alias ||
      !parsed.data.prompt.isWellFormed() ||
      textDigest(parsed.data.prompt) !== promptDigest
    )
      return this.refuse("agent", "unexpected-input");
    this.request = { id: item.id, input: parsed.data };
    this.phase = "requested";
  }

  beforeAgent(event: unknown): boolean {
    const parsed = before.safeParse(event);
    if (
      this.failed ||
      this.phase !== "requested" ||
      !this.request ||
      !parsed.success ||
      !this.sameContext(parsed.data) ||
      parsed.data.tool_use_id !== this.request.id ||
      !isDeepStrictEqual(parsed.data.tool_input, this.request.input)
    )
      return this.refuse("agent", "preflight-mismatch");
    this.phase = "admitted";
    this.diagnose?.("agent-checked");
    if (!this.current() || this.failed) return this.refuse("agent", "approval-changed");
    return true;
  }

  hook(event: unknown): void {
    const parsed = lifecycle.safeParse(event);
    if (
      !parsed.success ||
      !this.sameContext(parsed.data) ||
      parsed.data.agent_type !== this.grant.assignment.role ||
      !this.current()
    ) {
      this.refuse("child", "hook-identity");
      return;
    }
    const { hook_event_name, agent_id, last_assistant_message } = parsed.data;
    if (
      hook_event_name === "SubagentStop" &&
      this.phase === "stopped" &&
      !this.notification &&
      agent_id === this.childId &&
      last_assistant_message === this.provisional
    )
      return;
    if (
      hook_event_name === "SubagentStart" &&
      this.phase === "admitted" &&
      agent_id !== this.grant.session &&
      (!this.started || agent_id === this.started)
    ) {
      this.childId = agent_id;
      this.phase = "running";
    } else if (
      hook_event_name === "SubagentStop" &&
      this.phase === "running" &&
      agent_id === this.childId &&
      this.inferred &&
      (this.handback ? this.handback.returned : last_assistant_message?.trim())
    ) {
      this.provisional = last_assistant_message;
      this.answer = this.handback?.message ?? last_assistant_message;
      this.phase = "stopped";
    } else this.refuse("child", "hook-order-or-answer");
  }

  private readMessage(event: unknown, type: string) {
    const parsed = message.safeParse(event);
    if (!parsed.success) return this.refuse("stream", "invalid-message");
    const { parent_tool_use_id: parent, agent_id: agent, message: body } = parsed.data;
    if (type === "assistant" && body.model !== this.grant.assignment.model)
      return this.refuse(parent ? "child" : "parent", "model-mismatch");
    if (parent) {
      const continuing = this.phase === "stopped" && !this.notification;
      if (
        parent !== this.request?.id ||
        agent !== this.childId ||
        (this.phase !== "running" && !continuing) ||
        (type === "assistant" && parsed.data.subagent_type !== this.grant.assignment.role)
      )
        return this.refuse("child", "call-or-role-mismatch");
      if (type === "assistant") {
        if (!this.started || this.started !== this.childId || !this.current())
          return this.refuse("child", "start-or-ownership");
        const response = this.responses.observe(event);
        if (response === "conflict") return this.refuse("child", "conflicting-response");
        if (response === "duplicate") return;
      }
      // A stop hook may prompt more work. The same event cannot reopen a stopped child.
      if (continuing) {
        this.phase = "running";
        this.answer = undefined;
        this.provisional = undefined;
        this.handback = undefined;
        this.terminal = false;
        this.inferred = false;
      }
      if (type === "assistant") {
        if (!this.inferred) this.diagnose?.("child-verified");
        this.inferred = true;
      }
    } else if (agent) return this.refuse("stream", "missing-parent-link");
    for (const item of body.content) {
      if (item.is_error) return this.refuse("tool", "error-result");
      if (parent) {
        if (item.type === "tool_use" && item.name === "SubagentHandback") {
          const report = z.object({ message: z.string().min(1) }).safeParse(item.input);
          if (
            type !== "assistant" ||
            !item.id ||
            item.id === parent ||
            this.handback ||
            !report.success ||
            !report.data.message.trim()
          )
            return this.refuse("child", "invalid-handback");
          this.handback = { id: item.id, message: report.data.message, returned: false };
        }
        if (item.type === "tool_result" && this.handback && item.tool_use_id === this.handback.id) {
          if (type !== "user" || this.handback.returned)
            return this.refuse("child", "handback-result");
          this.handback.returned = true;
        }
        if (item.type === "tool_use" && (item.name === "Agent" || item.name === "Task"))
          return this.refuse("child", "nested-assignment");
      } else if (item.type === "tool_use") {
        if (type !== "assistant") return this.refuse("agent", "unexpected-sender");
        this.recordRequest(item);
      } else if (item.type === "tool_result") {
        if (
          type !== "user" ||
          this.acknowledgement ||
          !this.request ||
          item.tool_use_id !== this.request.id ||
          !["admitted", "running", "stopped"].includes(this.phase)
        )
          return this.refuse("agent", "acknowledgement");
        this.acknowledgement = true;
      }
    }
  }

  stream(event: unknown): void {
    const parsed = envelope.safeParse(event);
    if (
      this.failed ||
      !parsed.success ||
      parsed.data.session_id !== this.grant.session ||
      parsed.data.error
    ) {
      this.refuse("stream", "invalid-envelope");
      return;
    }
    const { type, subtype } = parsed.data;
    if (type === "system" && subtype === "init") this.begin(event);
    else if (type === "system" && (subtype === "task_started" || subtype === "task_notification"))
      this.taskEvent(event, subtype === "task_started");
    else if (type === "assistant" || type === "user") this.readMessage(event, type);
    else if (type === "result") {
      const result = terminal.safeParse(event);
      if (
        !this.acknowledgement ||
        !result.success ||
        !isDeepStrictEqual(Object.keys(result.data.modelUsage), [this.grant.assignment.model])
      )
        this.refuse("parent", "terminal-or-denial");
      else this.terminal = true;
    }
  }

  liveChild() {
    if (
      !this.failed &&
      this.phase === "running" &&
      this.inferred &&
      this.childId &&
      this.childId === this.started &&
      this.current()
    )
      return this.childId;
  }

  finish() {
    if (
      !this.failed &&
      this.terminal &&
      this.phase === "stopped" &&
      this.notification &&
      this.childId &&
      this.childId === this.started &&
      this.answer &&
      this.current()
    ) {
      if (this.report && !this.reported) {
        this.reported = true;
        for (const occurrence of this.responses.occurrences()) {
          if (!this.current() || this.failed) return;
          this.report({
            ...occurrence,
            attemptId: this.grant.attemptId,
            model: this.grant.assignment.model,
          });
        }
        if (!this.current() || this.failed) return;
      }
      return { childId: this.childId, answer: this.answer, answerDigest: textDigest(this.answer) };
    }
    return undefined;
  }
}
