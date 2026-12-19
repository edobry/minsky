/**
 * ServicesPage — the status card of every Minsky service, healthy or not (mt#5482).
 *
 * The home page is anomaly-only (mt#2881): a healthy MCP server, reviewer, or
 * embeddings pipeline earns one calm line there, and its card renders only
 * when something is off. This page is the drill-down that line links to — the
 * same three cards, always rendered, so a healthy service's status is still
 * readable (reviewer provider, review/failure counts, latency, last error).
 *
 * The cards read the same `["widget", "<id>"]` query keys the home page's
 * health probe uses, so there is one cache across both surfaces.
 */
import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { InstanceScopeCue } from "../components/InstanceScopeCue";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EmbeddingsHealth } from "../widgets/EmbeddingsHealth";
import { McpServerStatus } from "../widgets/McpServerStatus";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";

/** Service cards in display order; `id` is the widget id and the anchor id. */
export const SERVICES: {
  id: string;
  label: string;
  Card: React.ComponentType<{ title?: string }>;
}[] = [
  { id: "mcp-server-status", label: "MCP", Card: McpServerStatus },
  { id: "reviewer-bot-status", label: "reviewer", Card: ReviewerBotStatus },
  { id: "embeddings-health", label: "embeddings", Card: EmbeddingsHealth },
];

export function ServicesPage() {
  const { hash } = useLocation();

  // Router navigation does not scroll to a fragment on its own; the calm
  // line on home links to `/services#<widget-id>`.
  useEffect(() => {
    if (!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "start" });
  }, [hash]);

  return (
    <div className="p-4 flex flex-col gap-4 max-w-5xl mx-auto w-full">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold">Services</h1>
        <p className="text-sm text-muted-foreground">
          Status of the MCP server, the reviewer, and the embeddings pipeline, whether or not
          anything is wrong.
        </p>
        {/* These services are single instances serving every project. */}
        <InstanceScopeCue className="mt-1" />
      </header>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {SERVICES.map(({ id, Card }) => (
          <section key={id} id={id} aria-label={id} className="scroll-mt-4">
            <ErrorBoundary id={id}>
              <Card />
            </ErrorBoundary>
          </section>
        ))}
      </div>
    </div>
  );
}
