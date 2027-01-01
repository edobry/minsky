import { ASK_HOME_RESOLUTION_PATH_KEY } from "@minsky/shared/ask-home-resolution";

/** Read-only invented responses for verify-home-overview. Nothing here relies on a running daemon. */
export const now = Date.parse("2026-09-10T12:00:00Z");
export const cases = [
  "busy",
  "stale",
  "quiet",
  "grouped",
  "project",
  "missing",
  "empty",
  "no-history",
  "long",
] as const;
export type Scenario = (typeof cases)[number];
const primary = { id: "greenhouse", slug: "greenhouse", displayName: "Greenhouse" };
const other = { id: "orchard", slug: "orchard", displayName: "Orchard" };
export const project = primary.slug;
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const id = (kind: number, index: number) =>
  `${kind}0000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
export const staleId = id(3, 0);
export const askId = id(1, 0);
export const reviewTitle = "Check missing seed labels?";
export const staleTitle = "Prepare labels";
const action = [
  [reviewTitle, "stuck.unblock"],
  ["Send the sample run?", "authorization.approve"],
  ["Sort by season or size?", "direction.decide"],
] as const;

function homeResolutionFor(i: number, scene: Scenario): "inline" | "workspace" | undefined {
  if (i === 0) return scene === "long" ? "workspace" : "inline";
  if (i % 2 === 1) return "workspace";
  return "inline";
}

function sampleAsk(i: number, scene: Scenario) {
  const [title, kind] = action[i % action.length] ?? action[0];
  const long =
    "Compare the extra-long list of greenhouse abbreviations with the winter inventory before replacing labels?";
  const homeResolutionPath = homeResolutionFor(i, scene);
  return {
    id: id(1, i),
    title: scene === "long" && i === 1 ? long : title,
    kind,
    state: "suspended",
    createdAt: ago(55 - i),
    deadline: ago(i % 3 ? -36 : 3),
    parentTaskId: `mt#${910001 + i}`,
    parentSessionId: i === 0 ? staleId : scene === "long" && i === 1 ? id(3, 1) : undefined,
    contextRefs:
      i === 0 ? [{ kind: "session", ref: staleId, description: "Check the missing labels" }] : [],
    projectId: scene === "project" ? other.id : primary.id,
    requestor: "sample",
    question:
      i !== 0
        ? i % 2 === 1
          ? scene === "long" && i === 1
            ? "Check all rows against the latest packing list. If the labels use older names, use the matching greenhouse abbreviations in the inventory. Compare the quantities in the parent workspace before replying."
            : "Check the packing list in the workspace before approving."
          : "Choose the order for the next batch here."
        : scene === "long"
          ? "Compare the labels in this workspace before replying."
          : "Reply here with your choice. No workspace visit is needed.",
    metadata:
      homeResolutionPath === undefined
        ? {}
        : { [ASK_HOME_RESOLUTION_PATH_KEY]: homeResolutionPath },
    windowMissedCount: 0,
    options:
      i === 2
        ? [
            { label: "Season", value: "season" },
            { label: "Size", value: "size" },
          ]
        : undefined,
  };
}

function workspace(i: number, scene: Scenario) {
  const working = i === 1 || scene === "quiet";
  const long =
    "Check the international inventory for transposed registration numbers after the spring warehouse count";
  return {
    kind: "dispatched-agent",
    sessionId: id(3, i),
    shortId: `ws#${910011 + i}`,
    taskId: `mt#${910001 + i}`,
    title: `example-work-${i}`,
    taskTitle:
      scene === "long" && i === 1
        ? long
        : [staleTitle, "Index bulbs", "Sort packages", "Old stock"][i],
    projectId: primary.id,
    subagents: [],
    agentId: null,
    conversationId: null,
    prNumber: null,
    prStatus: null,
    liveness: working ? "healthy" : i === 2 ? "idle" : "stale",
    lastActivityAt:
      scene === "no-history" && i === 1
        ? null
        : ago(working ? 1 : i === 2 ? 16 : i === 0 ? 47 : 1500),
  };
}

const ok = (payload: unknown) => ({ state: "ok", payload, updatedAt: ago(0) });
function service(path: string) {
  const health = { ok: true };
  if (path === "/api/widget/embeddings-health/data")
    return ok({
      provider: "example",
      status: "healthy",
      coverage: { tasks: { indexed: 3, total: 3 }, memories: { indexed: 1, total: 1 } },
      lastErrorAt: null,
    });
  if (path === "/api/widget/mcp-server-status/data")
    return ok({
      health,
      anomalies: {
        m1HealthFailing: false,
        m2DeployFailed: false,
        m3RestartLoop: false,
        m5RestartOverdue: false,
        m6SchemaNotCurrent: false,
        m7PublicUnreachable: false,
      },
    });
  if (path === "/api/widget/reviewer-bot-status/data")
    return ok({
      health,
      db: { queryFailureCount: 0, queryTotalCount: 6 },
      anomalies: {
        a1ServiceUnreachable: false,
        a2StaleInflight: false,
        a3FailureRateSpike: false,
        a4LatencyRegression: false,
        a5CostTrend: false,
        a6VerdictDrift: false,
        a7RestartOverdue: false,
        a8SchemaNotCurrent: false,
        a9WebhooksNotArriving: false,
        a10RestartLoop: false,
      },
    });
  if (
    path === "/api/widget/ops-daemon-status/data" ||
    path === "/api/widget/cockpit-daemon-status/data"
  )
    return ok({
      health,
      loops: [],
      anomalies: {
        daemonDown: false,
        restartLoop: false,
        restartOverdue: false,
        schemaNotCurrent: false,
        publicUnreachable: false,
        ...(path.includes("ops-daemon") ? { loopErroring: false, loopOverdue: false } : {}),
      },
    });
  return null;
}

export function fixture(scene: Scenario, url: URL): Response | null {
  const path = url.pathname;
  const send = (value: unknown) => Response.json(value);
  const missing = () => Response.json({ error: "Unavailable" }, { status: 503 });
  if (path === "/api/events") return new Response(null, { status: 204 });
  if (path === "/api/auth/status")
    return send({ gated: false, authenticated: true, enrollmentOpen: false });
  if (path === "/api/projects") return send({ projects: [primary, other] });
  if (path === "/api/health")
    return send({ ok: true, launchJobs: { state: "normal", slowed: [] } });
  if (path === "/api/widgets") return send([]);
  if (path === "/api/standing-goals")
    return send({
      now,
      staleAfterMs: 1200000,
      list: {
        lookedAtMs: ago(2),
        state: "ok",
        goals: 3,
        messages: "on",
        toldWaiting: 0,
        lines: [],
        notes: [],
      },
    });
  const scoped = url.searchParams.get("project") === project;
  const count =
    scene === "grouped"
      ? 12
      : scene === "project"
        ? scoped
          ? 0
          : 1
        : ["busy", "long", "no-history"].includes(scene)
          ? 3
          : 0;
  if (path === "/api/asks")
    return scene === "missing"
      ? missing()
      : send({ asks: Array.from({ length: count }, (_, i) => sampleAsk(i, scene)), total: count });
  if (path === "/api/widget/attention/data") return send(ok({ totalPending: count }));
  if (path === "/api/widget/agents/data") {
    const agents =
      scene === "empty"
        ? []
        : (scene === "quiet" ? [0, 1] : [0, 1, 2, 3]).map((i) => workspace(i, scene));
    return scene === "missing"
      ? missing()
      : send(ok({ agents, totalCount: agents.length, hiddenInactiveCount: 0 }));
  }
  if (path === "/api/activity") {
    if (scene === "no-history") return missing();
    // Mirror the task join: these observations have a workspace but no project task.
    const events = scoped
      ? []
      : [4, 45, 86].map((age, i) => ({
          id: `mark-${i}`,
          category: "informational",
          eventType: "session.started",
          relatedSessionId: id(3, i === 2 ? 0 : 1),
          createdAt: ago(age),
          payload: {},
        }));
    return send({ events, total: events.length, limit: 100 });
  }
  if (path === "/api/asks/ids" || path === "/api/tasks/ids") return send({ ids: [] });
  if (path === "/api/tasks/meta") return send({ tasks: {}, metadata: {} });
  if (path === "/api/changesets") return send({ changesets: [], total: 0 });
  if (path === "/api/widget/memories-list/data") return send(ok({ memories: [], total: 0 }));
  if (path === "/api/widget/context-inspector/data")
    return send({ state: "empty", payload: null, updatedAt: ago(0) });
  if (path === `/api/asks/${askId}`) return send({ ask: sampleAsk(0, scene) });
  if (path === `/api/entity-thread/ask/${askId}`)
    return send({
      entityType: "ask",
      entityId: askId,
      localId: "sample-thread",
      blocks: [],
      live: false,
    });
  if (path === `/api/agents/${staleId}`)
    return send({
      session: {
        ...workspace(0, scene),
        status: "IN-PROGRESS",
        branch: "task/mt-910001",
        repoName: null,
        repoUrl: null,
        createdAt: ago(92),
        lastCommitHash: null,
        lastCommitMessage: null,
        commitCount: 0,
      },
      commits: [],
      pr: null,
      conversation: null,
      conversations: [],
    });
  if (scene === "missing" && path === "/api/widget/mcp-server-status/data") return missing();
  const result = service(path);
  return result === null ? null : send(result);
}
