/**
 * WaitingQuestionNotice (mt#5808) — the question behind a run's "needs you" mark.
 *
 * The Agents list marks a row when an open ask's `parentSessionId` is that
 * row's workspace session id. This reads the same `["asks"]` query with the
 * same match. When a conversation shows its own Asks, only the remaining
 * workspace questions need links here.
 *
 * Renders nothing when there is nothing to show: no session, no matching ask,
 * still loading, or a fetch that never succeeded. A later refetch that fails
 * keeps the last good answer, exactly as the list keeps its mark.
 *
 * Link only: answering happens on the question's own page.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { fetchAsks, type AsksListResponse } from "../widgets/AskDetail";
import { entityToPath } from "../lib/entity-codec";

export function WaitingQuestionNotice({
  sessionId,
  shownInConversation = [],
}: {
  sessionId: string | null;
  shownInConversation?: readonly string[];
}) {
  const { data } = useQuery<AsksListResponse, Error>({
    queryKey: ["asks"],
    queryFn: fetchAsks,
    staleTime: 10_000,
    refetchInterval: 10_000,
    enabled: sessionId !== null,
  });

  const waiting = sessionId
    ? (data?.asks ?? []).filter(
        (a) => a.parentSessionId === sessionId && !shownInConversation.includes(a.id)
      )
    : [];
  if (waiting.length === 0) return null;

  return (
    // Capped and scrollable: this sits in the pinned chrome, so a long list of
    // questions must not cover the page it is pinned over.
    <section
      aria-label="Waiting questions"
      className="max-h-[35vh] overflow-y-auto rounded-md border border-warn-amber/60 bg-warn-amber/10 px-3 py-1.5"
    >
      <div className="flex items-baseline gap-2">
        <span className="font-mono text-eyebrow uppercase text-muted-foreground">Workspace</span>
        <p className="text-xs font-medium text-muted-foreground">
          {waiting.length === 1
            ? "A question is waiting on you"
            : `${waiting.length} questions are waiting on you`}
        </p>
      </div>
      <ul className="flex flex-col divide-y divide-border/60">
        {waiting.map((ask) => (
          <li key={ask.id}>
            <Link
              to={entityToPath("ask", ask.id)}
              className="flex min-h-11 items-center gap-3 rounded-sm py-1.5 text-sm text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{ask.title}</span>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                →
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
