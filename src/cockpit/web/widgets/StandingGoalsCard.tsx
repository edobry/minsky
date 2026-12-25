/**
 * StandingGoalsCard — main goals that stand still, on the first page (mt#6195).
 *
 * One line per goal that needs the principal's eye: a goal whose chat was told and did not
 * react, a step that waits for an answer, a goal whose chat cannot be reached, a goal that
 * could not be read. Lines come and go with the hourly look
 * (`src/cockpit/standing-goals-sweeper.ts`); nothing here can be dismissed, a line leaves
 * when the goal moves.
 *
 * It never shows an empty list for a look that did not happen: "has not looked yet", "could
 * not look" and "nobody has looked since" are states of their own. Lines wrap instead of
 * truncating, so the card reads on a phone.
 */
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import type { LineKind, ListLine } from "@minsky/domain/watch/standing-goals-speak";
import { apiFetch } from "../lib/api-client";
import { entityToPath } from "../lib/entity-codec";

export interface StandingGoalsResponse {
  list: StandingGoalsList | null;
  now: number;
  staleAfterMs: number;
}

async function fetchStandingGoals(): Promise<StandingGoalsResponse> {
  const res = await apiFetch("/api/standing-goals");
  return res.json() as Promise<StandingGoalsResponse>;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

const AMBER = "bg-warn-amber/30 text-foreground";
const QUIET = "bg-muted text-muted-foreground";

/** The short word in front of a line. Amber asks for a look; grey waits for an answer. */
const KIND_LABEL: Record<LineKind, { label: string; style: string }> = {
  "stands-still": { label: "still", style: AMBER },
  "waits-for-answer": { label: "waits", style: QUIET },
  blocked: { label: "blocked", style: QUIET },
  "cannot-reach": { label: "no chat", style: AMBER },
  "chat-idle": { label: "idle", style: AMBER },
  "messages-off": { label: "not told", style: AMBER },
  "could-not-look": { label: "unread", style: AMBER },
};

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded bg-warn-amber/30 px-2.5 py-1.5 text-xs text-foreground" role="status">
      {children}
    </p>
  );
}

function GoalLine({ line }: { line: ListLine }) {
  const kind = KIND_LABEL[line.kind];
  return (
    <li
      className="rounded border border-border bg-card/50 px-2.5 py-2"
      data-testid={`standing-goal-${line.goalId}`}
    >
      <div className="flex items-start gap-2">
        <span
          className={`mt-0.5 flex-shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium ${kind.style}`}
        >
          {kind.label}
        </span>
        <div className="min-w-0 flex-1">
          <Link
            to={entityToPath("task", line.goalId)}
            className="block text-sm font-medium leading-snug text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="font-mono">{line.goalId}</span> {line.title}
          </Link>
          <p className="text-xs text-muted-foreground">{line.chat}</p>
          <p className="mt-1 text-xs text-foreground">{line.text}</p>
          {line.steps.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {line.steps.map((step) => (
                <li key={step.id} className="text-xs text-muted-foreground">
                  <Link
                    to={entityToPath("task", step.id)}
                    className="underline-offset-2 hover:text-foreground hover:underline"
                  >
                    <span className="font-mono">{step.id}</span> {step.title}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {line.askIds.length > 0 && (
            <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {line.askIds.map((id) => (
                <Link
                  key={id}
                  to={entityToPath("ask", id)}
                  className="font-mono text-primary underline-offset-2 hover:underline"
                >
                  {id} →
                </Link>
              ))}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}

export function StandingGoalsCard() {
  const query = useQuery<StandingGoalsResponse, Error>({
    // Deliberately not project-scoped: a main goal belongs to a chat, not to a project.
    queryKey: ["standing-goals"],
    queryFn: fetchStandingGoals,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  if (query.isError) {
    return (
      <p className="text-sm text-destructive">
        Failed to load the main goals: {query.error.message}
      </p>
    );
  }
  if (query.isLoading || !query.data) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  const { list, now, staleAfterMs } = query.data;
  if (list === null) {
    return (
      <Notice>
        Nobody has looked at the main goals yet. The first look runs when the Cockpit starts.
      </Notice>
    );
  }

  const stale = now - list.lookedAtMs > staleAfterMs;
  const looked = `looked ${clock(list.lookedAtMs)}`;
  const told =
    list.toldWaiting > 0
      ? ` · ${list.toldWaiting} told, waiting for ${list.toldWaiting === 1 ? "its chat" : "their chats"}`
      : "";

  return (
    <div className="space-y-1.5" data-testid="standing-goals">
      {stale && (
        <Notice>
          Last look at {clock(list.lookedAtMs)}. Nobody has looked since, so this may be out of
          date.
        </Notice>
      )}
      {list.messages !== "on" && (
        <Notice>
          {list.messages === "off"
            ? "Messages to chats are switched off. No chat is told that its goal stands still."
            : "The setting for messages could not be read. No chat is told until it can."}
        </Notice>
      )}

      {list.state === "could-not-look" ? (
        <Notice>Could not look at the main goals: {list.reason}</Notice>
      ) : list.lines.length === 0 ? (
        <div className="py-4 text-center">
          <p className="text-sm font-medium text-foreground">Nothing stands still</p>
          <p className="mt-0.5 font-warm-mono italic text-xs text-muted-foreground">
            {looked} · {list.goals} {list.goals === 1 ? "goal" : "goals"}
            {told}
          </p>
        </div>
      ) : (
        <>
          <ul className="space-y-1.5">
            {list.lines.map((line) => (
              <GoalLine key={`${line.goalId}:${line.kind}`} line={line} />
            ))}
          </ul>
          <p className="font-warm-mono italic text-xs text-muted-foreground">
            {looked} · {list.goals} {list.goals === 1 ? "goal" : "goals"}
            {told}
          </p>
        </>
      )}

      {list.notes.length > 0 && (
        <ul className="space-y-0.5" data-testid="standing-goals-notes">
          {list.notes.map((note) => (
            <li
              key={`${note.kind}:${note.atMs}:${note.text}`}
              className="text-xs text-muted-foreground"
            >
              {note.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
