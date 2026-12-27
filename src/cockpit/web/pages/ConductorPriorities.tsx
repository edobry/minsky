import { ArrowDown, ArrowUp, Pencil, Plus, Undo2, X } from "lucide-react";
import { memo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AreaPriorities, AreaOrder } from "@minsky/domain/capacity/area-priorities";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import {
  projectPriorities,
  PriorityRequestError,
  type PriorityClient,
} from "../lib/conductor-priorities";
import type { useProject } from "../lib/project-context";
import { ConductorTrial } from "./ConductorTrial";

const caption = "text-xs leading-relaxed text-muted-foreground";
const summary = "cursor-pointer text-sm font-medium hover:text-primary";
const editTools = "flex flex-wrap items-center gap-2";
const priorityPath = (order: readonly string[]) => order.join(" → ") || "No areas ranked";

export type PriorityProject = Pick<
  ReturnType<typeof useProject>,
  "projects" | "selectedSlug" | "isLoading"
>;
interface Note {
  name: string;
  priority?: readonly string[];
}
interface Draft {
  base: AreaOrder;
  order: string[];
  history: string[][];
  reviewing: boolean;
}

function Rows({
  data,
  order,
  change,
}: {
  data: AreaPriorities;
  order: string[];
  change?: (next: string[]) => void;
}) {
  const move = (index: number, by: number) => {
    const key = order[index];
    if (key === undefined || index + by < 0 || index + by >= order.length) return;
    const next = order.slice();
    next.splice(index, 1);
    next.splice(index + by, 0, key);
    change?.(next);
  };
  if (!order.length) return <p className="py-2 text-sm">No areas ranked</p>;
  return (
    <ol aria-label="Ranked areas" className="divide-y border-y">
      {order.map((key, i) => {
        const source = data.areas?.find((a) => a.key === key);
        const count = data.coverage?.byArea.find((c) => c.key === key);
        return (
          <li key={key} className="flex items-center gap-2 py-2 sm:gap-4">
            <span className="w-5 shrink-0 text-center font-mono text-sm tabular-nums text-muted-foreground">
              {i + 1}
            </span>
            <div className="min-w-0 flex-1 sm:flex sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
              <code className="break-all text-sm font-medium">{key}</code>
              {data.areas && !source && <span className={caption}>Outside register</span>}
              {source && source.phase !== "active" && (
                <span className={caption}>Handover · {source.phase}</span>
              )}
              {count && (
                <span className={`block tabular-nums ${caption}`}>
                  {count.ready} ready · {count.inProgress} in progress · {count.blocked} blocked
                </span>
              )}
            </div>
            {change && (
              <div className="flex shrink-0">
                <Button
                  aria-label={`Move ${key} up`}
                  variant="ghost"
                  size="icon"
                  disabled={!i}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp aria-hidden size={16} />
                </Button>
                <Button
                  aria-label={`Move ${key} down`}
                  variant="ghost"
                  size="icon"
                  disabled={i === order.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown aria-hidden size={16} />
                </Button>
                <Button
                  aria-label={`Remove ${key}`}
                  variant="ghost"
                  size="icon"
                  onClick={() => change(order.filter((name) => name !== key))}
                >
                  <X aria-hidden size={16} />
                </Button>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Coverage({ data }: { data: AreaPriorities }) {
  const counts = data.coverage;
  return (
    <div className={caption}>
      {!data.areas && <p>Ownership register unavailable. Saved keys are preserved.</p>}
      {counts ? (
        <p>
          Across this project · {counts.missing} missing an area · {counts.unknown} unknown ·{" "}
          {counts.conflicting} conflicting
        </p>
      ) : (
        <p>Task counts unavailable.</p>
      )}
      <p>
        Counts cover ready, in-progress and blocked tasks. Use one <code>area:&lt;key&gt;</code>{" "}
        tag. Tags describe work and grant no access.
      </p>
    </div>
  );
}

function PrioritiesForProject({
  slug,
  client,
  draft,
  setDraft,
}: {
  slug: string;
  client: PriorityClient;
  draft?: Draft;
  setDraft: (draft?: Draft) => void;
}) {
  const cache = useQueryClient();
  const queryKey = ["area-priorities", slug];
  const read = useQuery({
    queryKey,
    queryFn: ({ signal }) => client({ action: "read", project: slug }, signal),
    retry: false,
    gcTime: 0,
    networkMode: "always",
  });
  const save = useMutation({
    mutationFn: (edit: Draft) =>
      client({
        action: "save",
        project: slug,
        expected: edit.base.token,
        order: edit.order,
      }),
    retry: false,
    networkMode: "always",
    onSuccess: async (result) => {
      await cache.cancelQueries({ queryKey });
      cache.setQueryData(queryKey, result);
      setDraft();
    },
    onError: async (error) => {
      if (error instanceof PriorityRequestError && error.status === 409) await read.refetch();
    },
  });
  const data = read.data;
  if (!data && read.isPending) return <p className={caption}>Reading priorities…</p>;
  if (!data || (read.isError && !draft))
    return (
      <div className={editTools}>
        <p role="alert" className="text-sm">
          Couldn’t read this project’s priorities.
        </p>
        <Button variant="outline" size="sm" onClick={() => void read.refetch()}>
          Retry
        </Button>
      </div>
    );

  const order = draft?.order ?? data.order;
  const available = data.areas?.filter((area) => !order.includes(area.key)) ?? [];
  const conflict =
    draft &&
    (draft.base.token !== data.token ||
      (save.error instanceof PriorityRequestError && save.error.status === 409));
  const review = draft?.reviewing && !conflict;
  const change = (next: string[]) => {
    if (draft)
      setDraft({ ...draft, history: [...draft.history, order], order: next, reviewing: false });
  };
  const different =
    order.length !== data.order.length || order.some((key, i) => key !== data.order[i]);
  return (
    <>
      <div className={`my-3 justify-between ${editTools}`}>
        <p className="text-sm font-medium" aria-live="polite">
          {draft ? (review ? "Review order" : "Draft order") : "Saved order"}
          <span className="ml-2 text-xs font-normal text-muted-foreground">Highest first</span>
        </p>
        {!draft ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              save.reset();
              setDraft({ base: data, history: [], order, reviewing: false });
            }}
          >
            <Pencil size={14} aria-hidden className="mr-2" />
            {order.length ? "Edit order" : "Set order"}
          </Button>
        ) : (
          !review && (
            <div className={editTools}>
              <Button
                variant="ghost"
                size="sm"
                disabled={!draft.history.length}
                onClick={() =>
                  setDraft({
                    ...draft,
                    order: draft.history.at(-1) ?? order,
                    history: draft.history.slice(0, -1),
                  })
                }
              >
                <Undo2 aria-hidden size={14} className="mr-1" />
                Undo
              </Button>
              <Button variant="ghost" size="sm" disabled={!order.length} onClick={() => change([])}>
                Clear
              </Button>
            </div>
          )
        )}
      </div>
      <Rows order={order} data={data} change={draft && !review ? change : undefined} />
      {available.length > 0 && !review && (
        <details className="my-3" key={draft ? "editing" : "saved"} open={Boolean(draft)}>
          <summary className={summary}>{available.length} unranked</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {available.map(({ key }) =>
              draft ? (
                <Button
                  key={key}
                  variant="outline"
                  size="sm"
                  aria-label={`Add ${key}`}
                  className="max-w-full"
                  onClick={() => change([...order, key])}
                >
                  <Plus aria-hidden size={14} className="mr-1 shrink-0" />
                  <code className="truncate text-xs">{key}</code>
                </Button>
              ) : (
                <code key={key} className="break-all rounded bg-muted px-2 py-1 text-xs">
                  {key}
                </code>
              )
            )}
          </div>
        </details>
      )}
      <div className="mt-3">
        <Coverage data={data} />
      </div>
      {draft && (
        <>
          <div className="mt-4 rounded-md bg-muted/60 p-3 text-sm">
            {conflict && (
              <p role="alert">Another tab changed the order. Your draft is still here.</p>
            )}
            {read.isError ? (
              <Button variant="outline" size="sm" onClick={() => void read.refetch()}>
                Reload saved order
              </Button>
            ) : (
              <p className="break-words">Currently saved · {priorityPath(data.order)}</p>
            )}
            {review && (
              <p className="mt-2 break-words">
                {order.length
                  ? `${order[0]} gets the first opening under strict rank if eligible.`
                  : "Clearing leaves no area preferred."}{" "}
                Saving changes the order only. It never starts or interrupts work.
              </p>
            )}
            {save.isError && !conflict && (
              <div className={editTools}>
                <p role="alert">
                  {save.error instanceof PriorityRequestError && save.error.status === 400
                    ? "The project or an area could not be confirmed. Check the current register."
                    : "Save unconfirmed. Your draft is still here."}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={read.isFetching}
                  onClick={() => void read.refetch()}
                >
                  Check saved order
                </Button>
              </div>
            )}
          </div>
        </>
      )}

      {order.length > 0 && <ConductorTrial order={order} />}
      {draft && (
        <div className={`mt-3 ${editTools}`}>
          {review ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={save.isPending}
                onClick={() => {
                  save.reset();
                  setDraft({ ...draft, reviewing: false });
                }}
              >
                Back to edit
              </Button>
              <Button
                size="sm"
                disabled={save.isPending || read.isError || !different}
                onClick={() => save.mutate(draft)}
              >
                {save.isPending ? "Saving…" : "Save order"}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  save.reset();
                  setDraft();
                }}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={!different || read.isError || save.isPending}
                onClick={() => {
                  save.reset();
                  setDraft({ ...draft, base: data, reviewing: true });
                }}
              >
                {conflict ? "Review my draft" : "Review changes"}
              </Button>
            </>
          )}
        </div>
      )}
    </>
  );
}

export const ConductorPriorities = memo(function ConductorPriorities({
  project,
  notes,
  client = projectPriorities,
}: {
  project: PriorityProject;
  notes: readonly Note[];
  client?: PriorityClient;
}) {
  const [choice, setChoice] = useState("");
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const slug = project.selectedSlug ?? project.projects.find((p) => p.slug === choice)?.slug;
  const prior = notes.filter((plan) => plan.priority?.length);
  return (
    <section aria-label="Area priorities" className="border-b py-5">
      <div className={`justify-between ${editTools}`}>
        <h2 className="text-base font-semibold">Area priorities</h2>
        {project.selectedSlug ? (
          <code className="break-all text-xs text-muted-foreground">{slug}</code>
        ) : (
          <Select value={slug ?? ""} onValueChange={setChoice} disabled={!project.projects.length}>
            <SelectTrigger className="w-full max-w-60" aria-label="Priority project">
              <SelectValue
                placeholder={project.isLoading ? "Loading projects…" : "Choose a project"}
              />
            </SelectTrigger>
            <SelectContent>
              {project.projects.map((p) => (
                <SelectItem key={p.id} value={p.slug}>
                  {p.slug}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      {slug && (
        <PrioritiesForProject
          key={slug}
          slug={slug}
          client={client}
          draft={drafts.get(slug)}
          setDraft={(draft) =>
            setDrafts((current) => {
              const next = new Map(current);
              if (draft) next.set(slug, draft);
              else next.delete(slug);
              return next;
            })
          }
        />
      )}
      {prior.length > 0 && (
        <details className="mt-3">
          <summary className={summary}>Provider plan notes</summary>
          <p className={caption}>These notes have no effect on area priorities.</p>
          {prior.map((plan, index) => (
            <div key={index} className="mt-2 break-words text-sm">
              <p className={caption}>{plan.name}</p>
              <p>{plan.priority?.join(" → ")}</p>
            </div>
          ))}
        </details>
      )}
    </section>
  );
});
