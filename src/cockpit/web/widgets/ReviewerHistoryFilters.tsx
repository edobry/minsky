import { Button } from "../components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import {
  fields,
  normalizeFilters,
  outcomes,
  type HistoryData,
  type Filters,
  type RecordRow,
} from "./reviewer-history-query";

const muted = "text-xs text-subtle dark:text-muted-foreground";
const action = "h-8 px-3 text-xs";
interface SearchProps {
  enrichment: HistoryData["enrichment"];
  current: Filters;
  draft: Filters;
  setDraft: (filters: Filters) => void;
  apply: (filters: Filters) => void;
}

export function SearchForm({ current, draft, setDraft, apply, enrichment }: SearchProps) {
  const pending = normalizeFilters(draft);
  const hasPasses = enrichment?.passes === "available";
  const includeObserved =
    hasPasses || !!(current.lens || current.observedProvider || current.observedModel);
  const visible = fields.filter(({ name }) => {
    if (name === "branch") return enrichment || current.branch;
    if (name === "observedProvider" || name === "observedModel") return includeObserved;
    return true;
  });
  const edited = [...fields.map(({ name }) => name), "outcome" as const, "lens" as const].some(
    (key) => pending[key] !== current[key]
  );
  const applied = fields
    .filter(({ name }) => current[name])
    .map(({ name, label }) => `${label} ${current[name]}`);
  if (current.outcome) applied.push(`Outcome ${outcomes[current.outcome as RecordRow["outcome"]]}`);
  if (current.lens) applied.push(`Lens ${current.lens}`);
  return (
    <form
      aria-label="Search history"
      className="grid min-w-0 grid-cols-2 items-end gap-2 md:grid-cols-4 xl:grid-cols-6"
      onSubmit={(event) => {
        event.preventDefault();
        apply(current.postedFrom ? { ...pending, postedFrom: current.postedFrom } : pending);
      }}
    >
      {visible.map(({ name, label, placeholder, pattern }) => (
        <label key={name} className={muted}>
          {label}
          <input
            className="mt-1 h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-foreground placeholder:text-subtle dark:placeholder:text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            inputMode={name === "pr" ? "numeric" : "text"}
            value={draft[name] ?? ""}
            placeholder={placeholder}
            pattern={pattern}
            maxLength={256}
            onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
          />
        </label>
      ))}
      <div className={`col-span-full min-[375px]:col-span-1 ${muted}`}>
        Outcome
        <Select
          value={draft.outcome || "all"}
          onValueChange={(outcome) =>
            setDraft({ ...draft, outcome: outcome === "all" ? "" : outcome })
          }
        >
          <SelectTrigger className="mt-1 w-full text-foreground" aria-label="Outcome">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any outcome</SelectItem>
            {Object.entries(outcomes).map(([key, label]) => (
              <SelectItem key={key} value={key}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {includeObserved && (
        <div className={muted}>
          Lens
          <Select
            value={draft.lens || "all"}
            onValueChange={(lens) => setDraft({ ...draft, lens: lens === "all" ? "" : lens })}
          >
            <SelectTrigger className="mt-1 w-full text-foreground" aria-label="Lens">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any lens</SelectItem>
              <SelectItem value="initial">Initial</SelectItem>
              <SelectItem value="verification">Verification</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
      <div className="col-span-2 flex flex-wrap items-center gap-1">
        <Button className={action} type="submit">
          Search
        </Button>
        <Button
          className={action}
          type="button"
          variant="ghost"
          onClick={() => {
            setDraft({});
            apply({});
          }}
        >
          Clear filters
        </Button>
      </div>
      <p className={`col-span-full ${muted}`}>
        {!enrichment
          ? "History backend lacks interval, branch and observed pass filters."
          : hasPasses
            ? "Observed filters match a single recorded pass. Timing labels may reflect configuration."
            : "Pass evidence unavailable. Search by timing labels or recorded branch."}{" "}
        Historical titles are unavailable.
      </p>
      {(edited || applied.length > 0) && (
        <p role="status" className={`col-span-full [overflow-wrap:anywhere] ${muted}`}>
          {applied.length ? `Applied · ${applied.join(" · ")}` : "All records"}
          {edited && <span className="font-medium text-foreground"> · Search to apply edits</span>}
        </p>
      )}
    </form>
  );
}
