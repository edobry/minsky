/**
 * StandingGoalsCard — main goals that stand still, on the first page (mt#6195).
 *
 * One line per goal that needs the principal's eye: a goal whose chat was told and did not
 * react, a step that waits for an answer, a goal whose chat cannot be reached, a goal that
 * could not be read. The server checks questions on each read. The rest comes from the
 * hourly look in `src/cockpit/standing-goals-sweeper.ts`.
 *
 * It never shows an empty list for a look that did not happen: "has not looked yet", "could
 * not look" and "nobody has looked since" are states of their own. Lines wrap instead of
 * truncating, so the card reads on a phone.
 */
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import type { LineKind, ListLine } from "@minsky/domain/watch/standing-goals-speak";
import { InstanceScopeCue } from "../components/InstanceScopeCue";
import { apiFetch } from "../lib/api-client";
import { entityToPath } from "../lib/entity-codec";

export interface StandingGoalsResponse {
  list: StandingGoalsList | null;
  now: number;
  staleAfterMs: number;
}

async function fetchStandingGoals(): Promise<StandingGoalsResponse> {
  const res = await apiFetch("/api/standing-goals", undefined, { global: true });
  return res.json() as Promise<StandingGoalsResponse>;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

const AMBER = "bg-warn-amber/30 text-foreground";
const QUIET = "bg-muted text-muted-foreground";

/** Amber asks for a look; grey waits for an answer. */
const KIND_LABEL: Record<LineKind, { label: string; style: string }> = {
  "stands-still": { label: "still", style: AMBER },
  "waits-for-answer": { label: "waits", style: QUIET },
  blocked: { label: "blocked", style: QUIET },
  "cannot-reach": { label: "cannot reach", style: AMBER },
  "chat-idle": { label: "idle", style: AMBER },
  "messages-off": { label: "not told", style: AMBER },
  "could-not-look": { label: "unread", style: AMBER },
};

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="rounded bg-warn-amber/30 px-2.5 py-1.5 text-xs text-foreground break-words"
      role="status"
    >
      {children}
    </p>
  );
}

const GOAL_LINK =
  "min-h-11 md:min-h-7 items-center rounded-sm underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function GoalLine({ line }: { line: ListLine }) {
  const kind = KIND_LABEL[line.kind];
  return (
    <li
      className="rounded border border-border bg-card/50 px-3 py-2 break-words"
      data-testid={`standing-goal-${line.goalId}`}
    >
      <Link
        to={entityToPath("task", line.goalId)}
        className={`flex w-fit max-w-full ${GOAL_LINK} text-sm font-medium leading-snug text-foreground`}
      >
        <span className="min-w-0">
          <span className="font-mono">{line.goalId}</span> {line.title}
        </span>
      </Link>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className={`rounded-full px-1.5 py-0.5 font-medium ${kind.style}`}>{kind.label}</span>
        <span className="min-w-0 text-muted-foreground">{line.chat}</span>
      </div>
      <p className="mt-1 text-xs text-foreground">{line.text}</p>
      {line.steps.length > 0 && (
        <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
          {line.steps.map((step) => (
            <li key={step.id}>
              <Link
                to={entityToPath("task", step.id)}
                className={`flex w-fit max-w-full ${GOAL_LINK} hover:text-foreground`}
              >
                <span className="min-w-0">
                  <span className="font-mono">{step.id}</span> {step.title}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {line.askIds.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-2 text-xs">
          {line.askIds.map((id) => (
            <Link
              key={id}
              to={entityToPath("ask", id)}
              className={`flex min-w-11 ${GOAL_LINK} font-mono text-primary`}
            >
              {id} →
            </Link>
          ))}
        </div>
      )}
    </li>
  );
}

function StandingGoalsContent() {
  const query = useQuery<StandingGoalsResponse, Error>({
    // The hourly assessment and current questions both cover the whole instance.
    queryKey: ["standing-goals"],
    queryFn: fetchStandingGoals,
    // An answer may have landed on the detail page or another device since the last visit.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });

  if (query.isError) {
    return (
      <p className="text-sm text-destructive break-words">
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
              className="text-xs text-muted-foreground break-words"
            >
              {note.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function StandingGoalsCard() {
  return (
    <div className="space-y-2">
      <InstanceScopeCue className="break-words" />
      <StandingGoalsContent />
    </div>
  );
}
