import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { entityToPath } from "../lib/entity-codec";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, MessageCircleQuestion } from "lucide-react";
import type {
  ConversationWaitingAsk as WaitingAsk,
  ConversationWaitingAsks as WaitingResult,
} from "@minsky/domain/conversation-run-state/waiting-asks";
import { WaitingQuestionNotice } from "../components/WaitingQuestionNotice";
import {
  Sheet,
  SheetPortal,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetBody,
  SheetCloseButton,
} from "../components/ui/sheet";
import { AskResponse } from "../pages/AskPage";
import { cn } from "../lib/utils";

const subscribe = (notify: () => void) => onlineManager.subscribe(notify);
const connected = () => onlineManager.isOnline();
const focus = "rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const refreshMs = 10_000;

async function fetchWaiting(id: string, signal: AbortSignal): Promise<WaitingResult> {
  // Deliberately global with respect to the project selector. This reader is
  // pinned to one conversation. The server derives its project and provider
  // from that transcript and filters Asks by both, even on a direct link.
  const res = await fetch(`/api/conversation/${encodeURIComponent(id)}/waiting-asks`, { signal });
  if (!res.ok) throw new Error("Ask status unavailable");
  const data = (await res.json()) as WaitingResult;
  if (!Array.isArray(data.asks) || typeof data.incomplete !== "boolean") {
    throw new Error("Invalid waiting Ask response");
  }
  return data;
}

function responder(target: string | null): string {
  switch (target) {
    case "operator":
      return "You";
    case "policy":
      return "Policy";
    case "reviewer":
      return "Reviewer";
    case null:
    case "":
      return "Responder unknown";
    default:
      return target;
  }
}

function AskGroup({
  title,
  asks,
  choose,
}: {
  title: string;
  asks: WaitingAsk[];
  choose: (id: string) => void;
}) {
  if (!asks.length) return null;
  return (
    <section className="mb-5">
      <h3 className="font-mono text-eyebrow uppercase text-muted-foreground">{title}</h3>
      <ul className="divide-y divide-border">
        {asks.map((ask) => (
          <li key={ask.id}>
            <button
              type="button"
              className={cn(
                focus,
                "flex min-h-11 w-full items-center gap-2 py-3 text-left hover:bg-muted/30"
              )}
              onClick={() => choose(ask.id)}
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="block font-medium">{ask.title}</span>
                <span className="block text-xs text-muted-foreground">
                  {responder(ask.routingTarget)}
                  {ask.shortId && ` · ${ask.shortId}`}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Panel = { askId: string | null } | null;

/** The active conversation is the key. A workspace may have other outstanding questions. */
export function ConversationWaitingAsks({
  conversationId,
  workspaceId,
  conversationTab,
  task,
}: {
  conversationId: string;
  workspaceId: string | null;
  conversationTab: RefObject<HTMLButtonElement | null>;
  task?: { taskId: string | null; taskTitle: string | null };
}) {
  const online = useSyncExternalStore(subscribe, connected);
  const query = useQuery({
    queryKey: ["asks", "waiting", conversationId],
    queryFn: ({ signal }) => fetchWaiting(conversationId, signal),
    // Even a brief disconnect may have hidden a withdrawal or another answer.
    refetchOnReconnect: "always",
    refetchInterval: refreshMs,
    retry: false,
  });
  const [panel, setPanel] = useState<Panel>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const items = query.data?.asks ?? [];
  const selected = items.find((a) => a.id === panel?.askId);
  const first = items[0];
  const stale = !online || query.isError || query.isPaused;
  const status =
    stale && query.data
      ? online
        ? "Last known · refresh failed"
        : "Offline · last known"
      : stale || (query.data?.incomplete && !first)
        ? "Ask status unavailable"
        : query.data?.incomplete
          ? "Some Asks may be missing"
          : null;

  const withdrawn = panel !== null && (!first || (!!panel.askId && !selected));

  // Depend on navigation and withdrawal, not on the Ask objects: a refresh replaces those
  // objects, and refocusing the heading then would interrupt an answer in progress.
  useEffect(() => {
    if (!panel) return;
    if (withdrawn) setPanel(null);
    else heading.current?.focus({ preventScroll: true });
  }, [panel, withdrawn]);

  function open(button: HTMLButtonElement, askId: string | null) {
    trigger.current = button;
    setPanel({ askId });
  }

  return (
    <>
      {(first || status) && (
        <div
          data-inspecting-asks={panel ? "" : undefined}
          className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm"
        >
          {first && (
            <>
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={panel !== null}
                onClick={(e) => open(e.currentTarget, null)}
                className={cn(
                  focus,
                  "inline-flex min-h-9 shrink-0 items-center gap-1.5 font-medium text-warn-amber hover:underline sm:min-h-6"
                )}
              >
                <MessageCircleQuestion aria-hidden="true" className="size-4" />
                Waiting on {items.length}
              </button>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <button
                type="button"
                title={first.title}
                aria-expanded={panel?.askId === first.id}
                aria-haspopup="dialog"
                className={cn(
                  focus,
                  "min-h-9 min-w-0 flex-1 truncate text-left font-medium hover:underline sm:min-h-6"
                )}
                onClick={(e) => open(e.currentTarget, first.id)}
              >
                {first.title}
              </button>
            </>
          )}
          {status && (
            <span role="status" className="text-xs text-muted-foreground">
              {status}
            </span>
          )}
        </div>
      )}
      <Sheet
        open={panel !== null && !!first && (!panel.askId || !!selected)}
        onOpenChange={(open) => {
          if (!open) setPanel(null);
        }}
      >
        <SheetPortal>
          <SheetContent
            className={cn(
              "fixed inset-x-0 bottom-0 z-50 h-auto max-h-[85dvh] rounded-t-xl border-l-0 border-t pb-[env(safe-area-inset-bottom)]",
              "data-[state=open]:slide-in-from-right-0 data-[state=closed]:slide-out-to-right-0 data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom",
              "xl:inset-y-0 xl:left-auto xl:h-full xl:max-h-none xl:w-[28rem] xl:rounded-none xl:border-l xl:border-t-0",
              "xl:data-[state=open]:slide-in-from-bottom-0 xl:data-[state=closed]:slide-out-to-bottom-0 xl:data-[state=open]:slide-in-from-right xl:data-[state=closed]:slide-out-to-right"
            )}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              heading.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const target = trigger.current?.isConnected
                ? trigger.current
                : conversationTab.current;
              target?.focus({ preventScroll: true });
            }}
          >
            <SheetHeader>
              {selected && (
                <button
                  type="button"
                  aria-label="All waiting Asks"
                  className={cn(focus, "p-2 hover:bg-muted/30")}
                  onClick={() => setPanel({ askId: null })}
                >
                  <ArrowLeft aria-hidden="true" className="size-4" />
                </button>
              )}
              <SheetTitle ref={heading} tabIndex={-1} className="min-w-0 flex-1 outline-none">
                {selected?.shortId || (selected ? "Ask" : "Waiting Asks")}
              </SheetTitle>
              <SheetCloseButton className="size-9 grid place-items-center" />
            </SheetHeader>
            <SheetDescription className="sr-only">
              Decisions holding this conversation
            </SheetDescription>
            <SheetBody key={selected?.id ?? "list"} className="text-sm [overflow-wrap:anywhere]">
              {status && <p className="mb-3 text-muted-foreground">{status}</p>}
              {!selected ? (
                <>
                  <AskGroup
                    title="Needs you"
                    asks={items.filter((a) => a.routingTarget === "operator")}
                    choose={(askId) => setPanel({ askId })}
                  />
                  <AskGroup
                    title="Waiting on others"
                    asks={items.filter((a) => a.routingTarget !== "operator")}
                    choose={(askId) => setPanel({ askId })}
                  />
                  {task?.taskId && (
                    <section className="border-t border-border pt-4">
                      <h3 className="font-mono text-eyebrow uppercase text-muted-foreground">
                        Task
                      </h3>
                      <Link
                        className={cn(focus, "block py-2 hover:underline")}
                        to={entityToPath("task", task.taskId)}
                      >
                        <span className="font-mono text-xs text-muted-foreground">
                          {task.taskId}
                        </span>{" "}
                        {task.taskTitle}
                      </Link>
                    </section>
                  )}
                </>
              ) : selected.routingTarget === "operator" ? (
                <AskResponse
                  key={selected.id}
                  askId={selected.id}
                  embedded
                  lastKnown={stale ? selected : undefined}
                  onAnswered={() => {
                    // The panel may close before the list refresh removes the last button.
                    if (items.length === 1) trigger.current = null;
                    setPanel((current) => (current?.askId === selected.id ? null : current));
                  }}
                />
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Waiting on {responder(selected.routingTarget)}
                  </p>
                  <h3 className="font-medium">{selected.title}</h3>
                  <p className="whitespace-pre-wrap">{selected.question}</p>
                </div>
              )}
            </SheetBody>
          </SheetContent>
        </SheetPortal>
      </Sheet>
      <WaitingQuestionNotice sessionId={workspaceId} shownInConversation={items.map((a) => a.id)} />
    </>
  );
}
