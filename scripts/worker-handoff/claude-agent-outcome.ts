import { z } from "zod";
import { TestFirst, type ReproductionPlan } from "./claude-agent-reproduction";
import { readyPublication, submission } from "./claude-agent-review";
import type { Diagnostic } from "./claude-agent-evidence";

const outcome = z.object({
  session_id: z.string(),
  cwd: z.string(),
  agent_id: z.string().min(1),
  agent_type: z.string(),
  hook_event_name: z.literal("PostToolUse"),
  tool_use_id: z.string().min(1),
  tool_name: z.string().min(1),
  tool_response: z.unknown(),
  tool_input: z.unknown().optional(),
});

// A normal update pushes by default. Only explicit preview or no-push inputs
// let an implementer integrate the branch before the test-first pair.
function localUpdate(row: { tool_name: string; tool_input?: unknown }) {
  if (row.tool_name !== "mcp__minsky__session_update") return false;
  const flags = z
    .object({ dryRun: z.boolean().optional(), noPush: z.boolean().optional() })
    .safeParse(row.tool_input);
  return flags.success && (flags.data.dryRun === true || flags.data.noPush === true);
}

function failed(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(failed);
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  if (
    data.isError === true ||
    data.is_error === true ||
    data.success === false ||
    data.timedOut === true ||
    data.denied === true ||
    data.error ||
    ("exitCode" in data && data.exitCode !== 0) ||
    ["error", "failed", "denied", "timeout"].includes(String(data.status).toLowerCase())
  )
    return true;
  if (data.type === "text" && typeof data.text === "string") {
    let decoded: unknown;
    try {
      decoded = JSON.parse(data.text);
    } catch {
      // intentional-swallow: a plain text response has no inner structured status.
      return false;
    }
    return failed(decoded);
  }
  return ["content", "result", "structuredContent"].some((key) => failed(data[key]));
}

/** Keep only linked tool names. A negative observation remains decisive across later successes. */
export class ChildWork {
  private invalid = false;
  private readonly testFirst?: TestFirst;
  private readonly calls = new Map<string, { child: string; tool: string }>();

  constructor(
    private readonly session: string,
    private readonly cwd: string,
    private readonly role: string,
    private readonly diagnose?: Diagnostic,
    plan?: ReproductionPlan
  ) {
    if (plan) this.testFirst = new TestFirst(plan, cwd);
  }

  reproductionProof() {
    return this.invalid ? undefined : this.testFirst?.proof();
  }

  private veto(reason: string) {
    this.invalid = true;
    this.diagnose?.("tool", reason);
    return false;
  }

  beforePublication(event: unknown, current = true) {
    if (this.invalid) return false;
    if (!current) return this.veto("owner-or-evidence-changed");
    const call = outcome
      .omit({ tool_response: true })
      .extend({ hook_event_name: z.literal("PreToolUse") })
      .safeParse(event);
    if (!call.success) return this.veto("missing-child-fields");
    const row = call.data;
    if (!readyPublication(row.tool_name)) return this.veto("publication-duty-mismatch");
    if (
      row.session_id !== this.session ||
      row.cwd !== this.cwd ||
      row.agent_type !== this.role ||
      !this.sameChild(row.agent_id)
    )
      return this.veto("wrong-role-or-context");
    if (this.testFirst && !localUpdate(row) && !this.reproductionProof())
      return this.veto("unconfirmed-reproduction");
    return true;
  }

  record(event: unknown) {
    if (this.invalid) return;
    this.invalid = true;
    const parsed = outcome.safeParse(event);
    if (!parsed.success) {
      const hook = z.object({ hook_event_name: z.string() }).safeParse(event);
      const name = hook.data?.hook_event_name;
      this.diagnose?.(
        "tool",
        name === "PermissionDenied"
          ? "denied"
          : name === "PostToolUseFailure"
            ? "failed"
            : "missing-child-fields"
      );
      return;
    }
    const row = parsed.data;
    if (row.session_id !== this.session || row.cwd !== this.cwd || row.agent_type !== this.role) {
      this.diagnose?.("tool", "wrong-role-or-context");
      return;
    }
    if (submission.test(row.tool_name) && !readyPublication(row.tool_name)) {
      this.diagnose?.("tool", "publication-duty-mismatch");
      return;
    }
    const exercise =
      row.tool_name === "mcp__minsky__session_exec"
        ? this.testFirst?.observe(row.agent_id, row.tool_input, row.tool_response)
        : undefined;
    if (
      exercise === "invalid" ||
      (this.testFirst &&
        submission.test(row.tool_name) &&
        !localUpdate(row) &&
        !this.testFirst.proof())
    ) {
      this.diagnose?.("tool", "unconfirmed-reproduction");
      return;
    }
    if (
      row.tool_response == null ||
      this.calls.has(row.tool_use_id) ||
      (exercise !== "reproduced" && failed(row.tool_response))
    ) {
      const reason =
        row.tool_response == null
          ? "missing-response"
          : this.calls.has(row.tool_use_id)
            ? "duplicate-call"
            : "failed-response";
      this.diagnose?.("tool", reason);
      return;
    }
    this.calls.set(row.tool_use_id, {
      child: row.agent_id,
      tool: row.tool_name.replace(/^mcp__minsky__/, ""),
    });
    this.invalid = false;
  }

  private sameChild(child: string) {
    return [...this.calls.values()].every((entry) => entry.child === child);
  }

  check(child: string) {
    if (this.invalid || !this.sameChild(child) || (this.testFirst && !this.testFirst.proof()))
      return;
    return [...this.calls.values()].map((entry) => entry.tool);
  }
}
