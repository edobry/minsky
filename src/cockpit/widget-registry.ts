/**
 * Static widget registry (mt#1144)
 *
 * Maps widget IDs to their WidgetModule implementations.
 * Adding a new widget:
 *   1. Implement WidgetModule in src/cockpit/widgets/<name>.ts
 *   2. Import it here and add an entry to WIDGET_REGISTRY
 * No shell code changes are needed. A registered widget's data endpoint is
 * served automatically — there is no per-widget enable flag (mt#2294).
 */
import type { WidgetModule } from "./types";
import { agentsWidget } from "./widgets/agents";
import { attentionWidget } from "./widgets/attention";
import { basicHealthWidget } from "./widgets/basic-health";
import { contextInspectorWidget } from "./widgets/context-inspector";
import { cockpitDaemonStatusWidget } from "./widgets/cockpit-daemon-status";
import { opsDaemonStatusWidget } from "./widgets/ops-daemon-status";
import { credentialsWidget } from "./widgets/credentials";
import { drivenSessionCostWidget } from "./widgets/driven-session-cost";
import { embeddingsHealthWidget } from "./widgets/embeddings-health";
import { guardHealthWidget } from "./widgets/guard-health";
import { interceptorAggregatesWidget } from "./widgets/interceptor-aggregates";
import { interceptorsWidget } from "./widgets/interceptors";
import { mcpServerStatusWidget } from "./widgets/mcp-server-status";
import { messagesWidget } from "./widgets/messages";
import { reviewerBotStatusWidget } from "./widgets/reviewer-bot-status";
import { memoriesCurationWidget } from "./widgets/memories-curation";
import { memoriesDetailWidget } from "./widgets/memories-detail";
import { memoriesDuplicatesWidget } from "./widgets/memories-duplicates";
import { memoriesFacetsWidget } from "./widgets/memories-facets";
import { memoriesFamiliesWidget } from "./widgets/memories-families";
import { memoriesHealthWidget } from "./widgets/memories-health";
import { memoriesListWidget } from "./widgets/memories-list";
import { memoriesSearchWidget } from "./widgets/memories-search";
import { memoriesStatsWidget } from "./widgets/memories-stats";
import { s3GaugesWidget } from "./widgets/s3-gauges";
import { slowTopologyWidget } from "./widgets/slow-topology";
import { taskGraphWidget } from "./widgets/task-graph";
import { taskListWidget } from "./widgets/task-list";
import { workstreamsWidget } from "./widgets/workstreams";

export type WidgetRegistry = Record<string, WidgetModule>;

// The `attention-stub` widget was retired in mt#1147 once the real `attention`
// widget shipped. It is simply absent from the registry now; any reference to
// `attention-stub` resolves to a 404 (use `attention` instead).
export const WIDGET_REGISTRY: WidgetRegistry = {
  agents: agentsWidget,
  attention: attentionWidget,
  "basic-health": basicHealthWidget,
  "context-inspector": contextInspectorWidget,
  credentials: credentialsWidget,
  "driven-session-cost": drivenSessionCostWidget,
  "embeddings-health": embeddingsHealthWidget,
  "guard-health": guardHealthWidget,
  "interceptor-aggregates": interceptorAggregatesWidget,
  interceptors: interceptorsWidget,
  "mcp-server-status": mcpServerStatusWidget,
  "ops-daemon-status": opsDaemonStatusWidget,
  "cockpit-daemon-status": cockpitDaemonStatusWidget,
  messages: messagesWidget,
  "reviewer-bot-status": reviewerBotStatusWidget,
  "memories-curation": memoriesCurationWidget,
  "memories-detail": memoriesDetailWidget,
  "memories-duplicates": memoriesDuplicatesWidget,
  "memories-facets": memoriesFacetsWidget,
  "memories-families": memoriesFamiliesWidget,
  "memories-health": memoriesHealthWidget,
  "memories-list": memoriesListWidget,
  "memories-search": memoriesSearchWidget,
  "memories-stats": memoriesStatsWidget,
  "s3-gauges": s3GaugesWidget,
  "slow-topology": slowTopologyWidget,
  "task-graph": taskGraphWidget,
  "task-list": taskListWidget,
  workstreams: workstreamsWidget,
};
