import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { fetchWidgetData, type WidgetData } from "../lib/widget-client";
import { cn } from "../lib/utils";
import { TypeBadge } from "../components/MemoryTypeBadge";
import type {
  MemoryRecord,
  MemorySearchIssue,
  MemorySearchResponse,
} from "@minsky/domain/memory/types";
import { WidgetShell, type WidgetVariant } from "../components/WidgetShell";
import { useEntityIndex } from "../lib/use-entity-index";
import { LinkifiedText } from "../components/LinkifiedText";
import { useProject } from "../lib/project-context";

export type { MemorySearchResult } from "@minsky/domain/memory/types";

export interface MemoriesSearchPayload extends MemorySearchResponse {
  query: string;
}

const issueText: Record<MemorySearchIssue, string> = {
  "source-not-found": "The source memory could not be found.",
  "source-unindexed":
    "Related memories are unavailable because this memory has no usable embedding.",
  "embedding-unavailable": "The embedding service is unavailable. Try again later.",
  "storage-unavailable": "The memory index could not be read. Try again later.",
  unsupported: "This storage provider does not support semantic search.",
  "candidate-limit": "Only part of the memory index was searched. Closer matches may be missing.",
  "index-gap": "Some memories have no usable embedding, so these results may be incomplete.",
  "eligibility-changed": "Memories changed during the search. Search again for current results.",
};

export function memorySearchNotice(
  response?: Partial<Pick<MemorySearchResponse, "issue" | "backend" | "degraded">> | null
): string | undefined {
  if (response?.issue) return issueText[response.issue];
  if (response?.degraded && response.backend === "none") return "Memory search is unavailable.";
  return undefined;
}

interface MemorySearchProps {
  onResultClick?: (record: MemoryRecord) => void;
  /** Render-context variant; defaults to the home-grid card frame. */
  variant?: WidgetVariant;
  /** Title from the registry; defaults to the widget's canonical title for back-compat. */
  title?: string;
}

// ---------------------------------------------------------------------------
// Chrome-agnostic body — no Card/CardHeader/CardTitle in any branch
// ---------------------------------------------------------------------------

interface MemorySearchBodyProps {
  onResultClick?: (record: MemoryRecord) => void;
  inputValue: string;
  debouncedQuery: string;
  handleInput: (e: React.ChangeEvent<HTMLInputElement>) => void;
  query: UseQueryResult<WidgetData, Error>;
}

function MemorySearchBody({
  onResultClick,
  inputValue,
  debouncedQuery,
  handleInput,
  query,
}: MemorySearchBodyProps) {
  const entityIndex = useEntityIndex();
  const data = query.data;
  const payload = data?.state === "ok" ? (data.payload as MemoriesSearchPayload) : null;

  const notice =
    data?.state === "degraded" ? "Memory search is unavailable." : memorySearchNotice(payload);
  const backendLabel =
    payload?.backend === "embeddings"
      ? "Semantic"
      : payload?.backend === "lexical"
        ? "Lexical"
        : null;

  return (
    <div className="space-y-3">
      {/* Backend indicator — was in CardHeader alongside title */}
      {backendLabel && debouncedQuery && (
        <div className="flex items-center gap-2 justify-end -mt-1">
          <span className="text-xs text-muted-foreground">{backendLabel}</span>
        </div>
      )}

      {/* Search input */}
      <div className="relative">
        <input
          type="search"
          placeholder="Search memories…"
          value={inputValue}
          onChange={handleInput}
          className={cn(
            "w-full h-8 rounded border border-border bg-background px-3 text-sm",
            "placeholder:text-muted-foreground text-foreground",
            "focus:outline-none focus:ring-1 focus:ring-ring"
          )}
          aria-label="Search memories"
        />
      </div>

      {debouncedQuery && (notice || payload?.backend === "lexical") && (
        <div
          role="status"
          className="rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-500"
        >
          {notice ?? "Showing lexical search results. Semantic similarity unavailable."}
        </div>
      )}

      {/* Results */}
      {query.isLoading && debouncedQuery && (
        <p className="text-xs text-muted-foreground">Searching…</p>
      )}

      {!debouncedQuery && (
        <p className="text-xs text-muted-foreground">Type to search across all memory records.</p>
      )}

      {payload && debouncedQuery && !query.isLoading && (
        <>
          {payload.results.length === 0 ? (
            !notice && (
              <p className="text-xs text-muted-foreground text-center py-4">
                No memories match &ldquo;{debouncedQuery}&rdquo;.
              </p>
            )
          ) : (
            <ul className="space-y-1.5 max-h-80 overflow-y-auto">
              {payload.results.map(({ record, score }) => (
                <li
                  key={record.id}
                  onClick={() => onResultClick?.(record)}
                  className={cn(
                    "rounded border border-border/60 bg-card px-3 py-2",
                    onResultClick &&
                      "cursor-pointer hover:bg-muted/40 hover:border-border transition-colors"
                  )}
                  tabIndex={onResultClick ? 0 : undefined}
                  onKeyDown={(e) => {
                    if (onResultClick && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      onResultClick(record);
                    }
                  }}
                  role={onResultClick ? "button" : undefined}
                  aria-label={onResultClick ? `View ${record.name}` : undefined}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <TypeBadge
                        type={record.type}
                        className="inline-flex items-center px-1 text-[10px] flex-shrink-0"
                      />
                      <span className="text-xs font-medium truncate" title={record.name}>
                        {record.name}
                      </span>
                    </div>
                    {/* The service supplies cosine similarity clamped to [0,1]. */}
                    {payload.backend === "embeddings" && (
                      <span
                        className="text-[10px] text-muted-foreground tabular-nums flex-shrink-0"
                        title="Cosine similarity — higher is more similar"
                      >
                        {(score * 100).toFixed(0)}%
                      </span>
                    )}
                  </div>
                  {record.description && (
                    <p
                      className="text-[11px] text-muted-foreground mt-0.5 truncate"
                      title={record.description}
                    >
                      <LinkifiedText text={record.description} index={entityIndex} />
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {query.isError && (
        <p className="text-xs text-destructive">Search failed: {query.error.message}</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main widget export (mt#2373)
// ---------------------------------------------------------------------------

export function MemorySearch({
  onResultClick,
  variant = "card",
  title = "Search Memories",
}: MemorySearchProps) {
  const [inputValue, setInputValue] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [debounceTimer, setDebounceTimer] = useState<ReturnType<typeof setTimeout> | null>(null);

  function handleInput(e: React.ChangeEvent<HTMLInputElement>) {
    const val = e.target.value;
    setInputValue(val);
    if (debounceTimer) clearTimeout(debounceTimer);
    const id = setTimeout(() => setDebouncedQuery(val), 300);
    setDebounceTimer(id);
  }

  const { selectedSlug, queryParam } = useProject();

  const query = useQuery<WidgetData, Error>({
    // mt#4731: selectedSlug in the key so switching projects invalidates and
    // refetches.
    queryKey: ["widget", "memories-search", debouncedQuery, selectedSlug],
    // Params go through fetchWidgetData's params argument — embedding them in
    // the id segment misses the widget route and returns the SPA fallback (mt#2443).
    queryFn: () => {
      const params: Record<string, string> = {};
      if (debouncedQuery.trim()) params.q = debouncedQuery.trim();
      if (queryParam) params.project = queryParam.project;
      return fetchWidgetData("memories-search", params);
    },
    staleTime: 20_000,
    enabled: true, // always enabled so empty state renders
  });

  return (
    <WidgetShell variant={variant} title={title}>
      <MemorySearchBody
        onResultClick={onResultClick}
        inputValue={inputValue}
        debouncedQuery={debouncedQuery}
        handleInput={handleInput}
        query={query}
      />
    </WidgetShell>
  );
}
