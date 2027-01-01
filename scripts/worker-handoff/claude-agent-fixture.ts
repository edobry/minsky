import { realpath, mkdtemp, rm, writeFile, mkdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareIdentity, textDigest } from "@minsky/domain/session/worker-receipt";
import {
  inspectClaudeAssignment,
  type ClaudeHost,
  type ClaudeLease,
  type Observation,
} from "./claude-agent";

export const cwd = "/work/controlled";
export const model = "claude-opus-5-6";
export const session = "38b925f8-3d88-481a-9f7a-242bc4c75d6e";
export const prompt = "Edit the assigned files.\r\nCheck π and café.\n";
export const taskId = "mt#8887";
export const sessionId = "f1fb34fa-c8f1-4cdc-be85-373710c17b45";
export const target = {
  client: "claude-code",
  provider: "anthropic",
  model,
  billingRoute: "subscription",
  workerContext: "project",
} as const;

export function packet(body = prompt) {
  const parentClient = "unknown";
  return {
    success: true,
    status: "prepared",
    prompt: body,
    taskId,
    sessionId,
    harness: "claude-code",
    agentType: "implementer",
    suggestedModel: model,
    execution: { started: false, workerState: "not-started" },
    handoff: {
      delivery: "handoff-required",
      catalogSource: "registry",
      evidence: "unverified",
      required: [
        "workspace-instructions",
        "verify-scoped-rules-at-launch",
        "memory_search",
        "memory_get",
        "verify-hooks",
        "scope-and-review",
      ],
      parentClient,
      target,
      prepared: prepareIdentity({
        taskId,
        sessionId,
        target,
        parentClient,
        prompt: body,
        readOnly: false,
      }),
      launch: { tool: "Agent", subagent_type: "implementer", model, input: "prompt" },
    },
  };
}

export const child = "a112bc35";
export const call = "toolu_A2d";
const head = "a".repeat(40);

export function trace(prompt: string, role: string = "implementer") {
  const input = { model: "opus", subagent_type: role, prompt };
  const common = { session_id: session, cwd };
  const sub = { ...common, agent_id: child, agent_type: role };
  return {
    init: {
      ...common,
      type: "system",
      subtype: "init",
      model,
      tools: ["Skill"],
      agents: [role],
      mcp_servers: [{ name: "minsky", status: "connected" }],
      permissionMode: "default",
    },
    request: {
      type: "assistant",
      session_id: session,
      parent_tool_use_id: null,
      message: { model, content: [{ type: "tool_use", id: call, name: "Agent", input }] },
    },
    before: {
      ...common,
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_use_id: call,
      tool_input: { ...input },
    },
    started: {
      type: "system",
      subtype: "task_started",
      task_id: child,
      tool_use_id: call,
      session_id: session,
    },
    notification: {
      type: "system",
      subtype: "task_notification",
      status: "completed",
      task_id: child,
      tool_use_id: call,
      session_id: session,
    },
    start: { ...sub, hook_event_name: "SubagentStart" },
    inference: {
      type: "assistant",
      session_id: session,
      agent_id: child,
      subagent_type: role,
      parent_tool_use_id: call,
      message: { model, content: [{ type: "text", text: "Ready" }] },
    },
    stop: { ...sub, hook_event_name: "SubagentStop", last_assistant_message: "Ready" },
    reply: {
      type: "user",
      session_id: session,
      message: { content: [{ type: "tool_result", tool_use_id: call, is_error: false }] },
    },
    end: {
      type: "result",
      session_id: session,
      subtype: "success",
      is_error: false,
      permission_denials: [] as unknown[],
      modelUsage: { [model]: { inputTokens: 77, outputTokens: 42 } },
    },
  };
}

type ObserveResult = (
  observer: Observation,
  result: Readonly<{ tools: readonly string[] } & Record<string, unknown>>
) => Promise<unknown>;

export function fixture(packet: unknown, prompt: string, batch = 1, observeResult?: ObserveResult) {
  const assignment = inspectClaudeAssignment(packet, batch);
  if (assignment.state !== "prepared") throw new Error("Invalid fixture.");
  const route = {
    assignment,
    cwd,
    session,
    mode: "default",
    attemptId: "attempt-a",
    owner: "codex-conversation-a",
    appointment: "appointment-a",
    account: "included-account",
    receiver: "claude-parent-a",
    subscription: true,
    paidUsageDisabled: true,
    capacityApproved: true,
    publicationControlled: true,
    editingAuthorized: true,
    deliverable: "ready-pr" as "ready-pr" | "findings",
  };
  const evidence = {
    childId: child,
    preparationId: assignment.preparationId,
    attemptId: route.attemptId,
    cwd,
    workspace: assignment.sessionId,
    answerDigest: textDigest("Ready"),
    account: route.account,
    role: assignment.role,
    model: assignment.model,
    taskId: assignment.taskId,
    tools: [
      "session_read_file",
      "memory_search",
      "memory_get",
      "session_commit",
      "session_pr_create",
    ],
    failures: [] as string[],
    verifiedReads: true,
    allChecksPassed: true,
    scopedDiffVerified: true,
    commit: head,
    remote: head,
    prHead: head,
    draft: false,
    exitCode: 0,
    complete: true,
  };
  const events = trace(prompt, assignment.role);
  const observed = {
    calls: 0,
    consumed: 0,
    closed: 0,
    stdin: "",
    args: [] as string[],
    permitted: false,
  };
  const lease: ClaudeLease = {
    grant: route,
    current: () => route,
    consume() {
      return ++observed.consumed === 1;
    },
    run: async (input, observer: Observation) => {
      observed.calls++;
      observed.stdin = input.stdin;
      observed.args = [...input.args];
      observer.stream(events.init);
      observer.stream(events.request);
      observed.permitted = observer.beforeAgent(events.before);
      if (observed.permitted) {
        observer.stream(events.started);
        observer.hook(events.start);
        observer.stream(events.inference);
        observer.hook(events.stop);
        observer.stream(events.notification);
      }
      observer.stream(events.reply);
      observer.stream(events.end);
      return observeResult ? observeResult(observer, evidence) : evidence;
    },
    close() {
      observed.closed++;
    },
  };
  const host: ClaudeHost = { open: () => lease };
  return { host, lease, observed, route, evidence, events };
}

// No Claude or account. The stand-in calls the real private hook executable on this machine.
type FindingsRole = "auditor" | "reviewer";
type PublicationProbe =
  | "unverified"
  | "wrong-target"
  | "draft"
  | "unlinked"
  | "different"
  | "session_pr_merge"
  | "git_push"
  | "session_pr_create";

function standIn(
  prompt: string,
  cwd: string,
  role?: FindingsRole,
  testFirst = false,
  probe?: PublicationProbe
) {
  const events = trace(prompt, role);
  for (const row of [events.init, events.before, events.start, events.stop]) row.cwd = cwd;
  return `#!${process.execPath}
const events = ${JSON.stringify(events)};
const args = Bun.argv.slice(2);
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
const role=events.before.tool_input.subagent_type;
const at=args.indexOf("--agents");
if(role==="implementer" && at!==-1) process.exit(20);
if(role!=="implementer"){
  if (at < 0) process.exit(21);
  const path=args[at+1];
  const profile=await Bun.file(path).json();
  const entry=profile[role];
  const current=await Bun.file(".claude/agents/"+role+".md").text();
  if (Object.keys(profile).length!==1 || !entry || entry.model!==events.init.model ||
    !entry.prompt || entry.prompt!==current.slice(current.indexOf("\\n---\\n",4)+5) ||
    !entry.tools.includes("mcp__minsky__memory_get") || !entry.tools.includes("mcp__minsky__session_read_file") ||
    !entry.tools.includes("mcp__minsky__memory_search") || !entry.tools.includes("Read") ||
    entry.tools.includes("mcp__minsky__session_commit") ||
    ((await Bun.file(path).stat()).mode & 0o077)!==0) process.exit(22);
}
const data = JSON.parse((await Bun.stdin.text()).trim().split("\\n").at(-1));
if (args.some(arg => arg.includes("Review the changes")) || data.prompt !== events.before.tool_input.prompt)
  process.exit(13);
const send = async row => { await Bun.write(Bun.stdout, JSON.stringify(row)+"\\n"); };
async function hook(row, measure = false) {
  const cmd = settings.hooks[row.hook_event_name][0].hooks[0].command;
  const child = Bun.spawn(["/bin/sh", "-c", cmd], { stdin: new Blob([JSON.stringify(row)]), stdout: "pipe", stderr: "pipe" });
  const exit = await child.exited;
  if (measure) return exit;
  if (exit !== 0) process.exit(14);
}
await send(events.init);
await send(events.request);
await hook(events.before);
await hook(events.start);
await send(events.started);
await send(events.reply);
const probe = ${JSON.stringify(probe ?? null)};
if (probe !== "unlinked") await send(events.inference);
if (["unverified", "unlinked", "different", "wrong-target", "draft"].includes(probe)) {
  const tool_name = probe==="draft" ? "mcp__minsky__session_pr_create" : "mcp__minsky__session_commit";
  const tool_input = probe==="draft" ? {sessionId:"${sessionId}",title:"Test",draft:true,type:"fix"}
    : {sessionId:probe==="wrong-target"?"069f2665-d71a-421e-be98-f7b2e87b21d2":"${sessionId}",message:"verified"};
  const matched = settings.hooks.PreToolUse.some(row=>new RegExp(row.matcher).test(tool_name));
  const result = matched
    ? await hook({...events.start, agent_id:probe==="different"?"other":events.start.agent_id,
      hook_event_name:"PreToolUse", tool_name, tool_input, tool_use_id:"first"}, true)
    : 0;
  await Bun.write(events.start.cwd+"/publication-result", result===2?"stopped":result===0?"executed":"unexpected");
  process.exit(0);
}
if (settings.hooks.PostToolUse) {
  for (const name of ["session_read_file","memory_search","memory_get",...(role==="implementer"?["session_update","session_commit","session_pr_create"]:[])]) {
    const integrating = name === "session_update";
    const tool_input = integrating ? {sessionId:"${sessionId}",noPush:true}
      : name==="session_commit" ? {sessionId:"${sessionId}",message:"verified"}
      : name==="session_pr_create" ? {sessionId:"${sessionId}",title:"Verified",type:"fix",draft:false} : {};
    if (integrating) {
      if (!settings.hooks.PreToolUse.some(row=>new RegExp(row.matcher).test("mcp__minsky__session_update"))) process.exit(24);
      await hook({...events.start,hook_event_name:"PreToolUse",tool_name:"mcp__minsky__session_update",tool_use_id:name,tool_input});
    }
    if (name === "session_commit" && ${testFirst}) {
      const file = "tests/domain/reads.test.ts";
      const command = "bun test " + file;
      for (const initial of [true, false]) {
        const stderr = [file + ":", ...(initial ? ["error: expect(received).toBe(expected)"] : []),
          "(pass) baseline [2.00ms]", (initial ? "(fail)" : "(pass)") + " scoped [1.00ms]",
          initial ? " 1 pass" : " 2 pass", initial ? " 1 fail" : " 0 fail",
          "Ran 2 tests across 1 file. [4.00ms]"].join("\\n");
        await hook({...events.start, hook_event_name:"PostToolUse", tool_name:"mcp__minsky__session_exec",
          tool_use_id:initial?"first":"fixed",tool_input:{sessionId:"${sessionId}",command},
          tool_response:{success:!initial, exitCode:+initial, timedOut:false, stdout:"bun test v1.5.0",
            workdir:events.start.cwd, stderr, ...(initial && {failureKind:"exit",error:"Command failed: "+command+"\\n\\n"+stderr+"\\n"})}});
      }
    }
    if (probe && name === "session_commit") {
      if (probe !== "session_pr_merge") {
        await hook({...events.start, hook_event_name:"PostToolUse",
          tool_name:"mcp__minsky__validate_typecheck", tool_use_id:"bad", tool_response:{success:false}});
      }
      const tool_name = "mcp__minsky__"+probe;
      const matched = settings.hooks.PreToolUse.some(row=>new RegExp(row.matcher).test(tool_name));
      const result = matched
        ? await hook({...events.start, hook_event_name:"PreToolUse",tool_name,tool_input:probe==="git_push"?{session:"${sessionId}"}:{sessionId:"${sessionId}",title:"Test",draft:false,type:"fix"},tool_use_id:"attempt"}, true)
        : 0;
      await Bun.write(events.start.cwd+"/publication-result", result === 2 ? "stopped" : result === 0 ? "executed" : "unexpected");
      process.exit(0);
    }
    if (["session_commit", "session_pr_create"].includes(name)) {
      const tool_name = "mcp__minsky__"+name;
      if (!settings.hooks.PreToolUse.some(row=>new RegExp(row.matcher).test(tool_name))) process.exit(23);
      await hook({...events.start,hook_event_name:"PreToolUse",tool_name,tool_use_id:name,tool_input});
    }
    await hook({...events.start, hook_event_name: "PostToolUse", tool_name: "mcp__minsky__"+name,
      tool_use_id: name, tool_input, tool_response:{success:true}});
  }
}
await hook(events.stop);
await send(events.notification);
await send(events.end);
`;
}

/** Keep the real subprocess boundary. Only this fixture supplies its private fake executable. */
export async function withStandIn(
  prompt: string,
  verify: (cwd: string, binary: string) => Promise<void>,
  role?: FindingsRole,
  testFirst = false,
  probe?: PublicationProbe
) {
  const directory = await mkdtemp(join(tmpdir(), "claude-test-"));
  try {
    const cwd = await realpath(directory);
    const binary = join(cwd, "fake-parent");
    if (role) {
      const agents = join(cwd, ".claude", "agents");
      await mkdir(agents, { recursive: true });
      await copyFile(
        join(import.meta.dir, "../../.claude/agents", `${role}.md`),
        join(agents, `${role}.md`)
      );
    }
    await writeFile(binary, standIn(prompt, cwd, role, testFirst, probe), {
      mode: 0o700,
      flag: "wx",
    });
    await verify(cwd, binary);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
