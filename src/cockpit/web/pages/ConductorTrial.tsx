import { memo, useId, useState } from "react";
import {
  MODEL_GROUPS,
  modelKey,
  TRIAL_MINUTES,
  previewAreas,
  trialFor,
  type AreaTrial,
  type TrialArea,
  type TrialBudget,
  type ModelGroup,
  type TrialResult,
  type WaitReason,
} from "@minsky/shared/area-priorities";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { NumberField } from "./ConductorBrief";

const policies = [
  ["rank", "Strict rank"],
  ["equal", "Equal time"],
  ["weighted", "Weighted time"],
] as const;
const reason: Record<WaitReason, string> = {
  paused: "Paused",
  empty: "No requests",
  hold: "Global hold",
  dependency: "Dependency",
  gap: "Start interval",
  short: "Five-hour limit",
  week: "Weekly limit",
  unknown: "Reading missing or stale",
  modelUnknown: "Model reading missing or stale",
  modelShort: "Model five-hour limit",
  modelWeek: "Model weekly limit",
  machine: "Machine limit",
  slots: "Slots occupied",
  start: "Eligible",
};

const muted = "text-xs leading-relaxed text-muted-foreground";
const disclosure = "cursor-pointer text-sm font-medium hover:text-primary";
const sample = trialFor([]);
const numberFields = [
  ["jobs", "requests", 0],
  ["minutes", "minutes per job", 1],
  ["readyAt", "ready after", 0],
  ["gap", "start gap", 0],
  ["running", "running time left", 0],
  ["recent", "past minutes", 0],
  ["weight", "weight", 1],
] as const;

function Amount({
  name,
  value,
  set,
  min = 0,
  limitToHour = false,
}: {
  name: string;
  value: number;
  set: (n: number) => void;
  min?: number;
  limitToHour?: boolean;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <span className="break-words">{name}</span>
      <NumberField
        id={id}
        value={value}
        min={min}
        max={limitToHour ? TRIAL_MINUTES : Number.MAX_SAFE_INTEGER}
        step={1}
        onCommit={set}
        className="h-9 w-full min-w-0 text-foreground"
      />
    </label>
  );
}

function Demand({ area, update }: { area: TrialArea; update: (next: TrialArea) => void }) {
  return (
    <fieldset className="min-w-0 border-t pb-3">
      <legend className="max-w-full break-words pr-3 font-mono text-sm">{area.key}</legend>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Select
          value={area.group}
          onValueChange={(value) => {
            const group = MODEL_GROUPS.find((key) => key === value);
            if (group) update({ ...area, group });
          }}
        >
          <SelectTrigger className="w-36" aria-label={`${area.key} model group`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODEL_GROUPS.map((key) => (
              <SelectItem key={key} value={key}>
                {key}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label className="min-w-0 text-xs">
          Pinned model
          <input
            type="text"
            aria-label={`${area.key} pinned model`}
            className="mt-1 block h-9 w-40 max-w-full rounded border bg-card px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
            placeholder="Any in group"
            value={area.model}
            onChange={(e) => update({ ...area, model: e.currentTarget.value })}
          />
        </label>
        <label className="inline-flex items-center gap-2 text-sm">
          <Checkbox
            checked={area.paused}
            onCheckedChange={(v) => update({ ...area, paused: v === true })}
          />
          Pause {area.key}
        </label>
      </div>
      <div className="mt-3 grid grid-cols-2 items-end gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {numberFields.map(([key, label, min]) => (
          <Amount
            key={key}
            name={`${area.key} ${label}`}
            value={area[key]}
            limitToHour={key === "jobs" || key === "readyAt"}
            min={min}
            set={(amount) => update({ ...area, [key]: amount })}
          />
        ))}
      </div>
    </fieldset>
  );
}

function nowLine(rows: TrialResult[]) {
  const next = rows.filter((r) => r.starts[0] === 0).map((r) => r.key);
  return next.length
    ? `${next.join(", ")} ${next.length > 1 ? "start" : "starts"} now`
    : "No immediate start";
}

function timing(row: TrialResult) {
  const first = row.starts[0];
  if (first === 0) return row.starts.length === 1 ? "1 start" : `${row.starts.length} starts`;
  const end = first === undefined ? "no start" : `first in ${first} min`;
  return `${reason[row.reason]} · ${end}`;
}

function splitMinutes(r: TrialResult) {
  return `${r.runningMinutes} min already running · ${r.workerMinutes - r.runningMinutes} min from new starts`;
}

function Results({ title, rows }: { title: string; rows: TrialResult[] }) {
  const total = rows.reduce((sum, r) => sum + r.workerMinutes, 0);
  return (
    <section aria-label={title} className="min-w-0 border-t pt-3">
      <h4 className="text-sm font-semibold">{title}</h4>
      <p className="mt-1 break-words text-sm text-primary">{nowLine(rows)}</p>
      <ul className="mt-2 space-y-3">
        {rows.map((r) => (
          <li key={r.key} className="text-xs">
            <div className="flex flex-wrap justify-between gap-1 tabular-nums">
              <code className="break-all">
                {r.key}
                {r.model && ` · ${r.model}`}
              </code>
              <span>
                {r.workerMinutes} min · {r.eligibleWait} wait
              </span>
            </div>
            <div className="my-1 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
              <div
                className="h-full bg-primary"
                style={{ width: `${total ? (100 * r.workerMinutes) / total : 0}%` }}
              />
            </div>
            <span className={muted}>{timing(r)}</span>
            {r.runningMinutes > 0 && <p className={muted}>{splitMinutes(r)}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function compare(trial: AreaTrial) {
  return policies.map(([id, title]) => ({ title, ...previewAreas(trial, id) }));
}

function groupLabel(area: TrialArea) {
  return area.model.trim() ? `${area.group} / ${area.model.trim()}` : area.group;
}

function limitLine(label: string, budget: TrialBudget | null | undefined) {
  return budget
    ? `${label} · five-hour ${budget.short}, weekly ${budget.week}`
    : `${label} · reading unavailable`;
}

function brief(trial: AreaTrial, results: ReturnType<typeof compare>, pins: Map<string, string>) {
  return [
    "Illustration only · next 60 minutes · no permission to start",
    `Slots ${trial.slots}, machine limit ${trial.machine}, hold ${trial.hold} min. Budgets in new starts, no refills.`,
    ...MODEL_GROUPS.map((group) => limitLine(group, trial.pools[group])),
    ...Array.from(pins, ([id, label]) => limitLine(label, trial.models.get(id))),
    ...trial.areas.map(
      (a, i) =>
        `${i + 1}. ${a.key} · ${groupLabel(a)} · ${a.paused ? "paused" : "open"} · ${a.jobs} × ${a.minutes} min · ready +${a.readyAt}, gap ${a.gap}, running ${a.running}, past ${a.recent}, weight ${a.weight}`
    ),
    ...results.flatMap(({ title, rows }) => [
      title,
      ...rows.map(
        (r) =>
          `${r.key} · ${reason[r.reason]} · start minutes ${r.starts.join(", ") || "none"} · ${r.workerMinutes} worker-min · ${splitMinutes(r)} · ${r.eligibleWait} eligible wait`
      ),
    ]),
    "Check live holds, provider limits and machine capacity before each start. No rerouting.",
  ].join("\n");
}

export const ConductorTrial = memo(function ConductorTrial({
  order,
}: {
  order: readonly string[];
}) {
  const [custom, setCustom] = useState(new Map<string, TrialArea>());
  const [limits, setLimits] = useState(sample);
  const [stale, setStale] = useState<string[]>([]);
  const areas = trialFor(order).areas.map((a) => custom.get(a.key) ?? a);
  const pins = new Map<string, string>();
  for (const area of areas) {
    if (area.model.trim()) pins.set(modelKey(area.group, area.model), groupLabel(area));
  }
  const trial: AreaTrial = { ...limits, areas, pools: { ...limits.pools }, models: new Map() };
  for (const id of pins.keys()) {
    trial.models.set(id, stale.includes(id) ? null : (limits.models.get(id) ?? null));
  }
  for (const group of MODEL_GROUPS) if (stale.includes(group)) trial.pools[group] = null;
  const results = compare(trial);
  function budgetFields(id: string, label: string, group?: ModelGroup) {
    const pool = group ? limits.pools[group] : limits.models.get(id);
    const missing = !pool || stale.includes(id);
    function change(value: TrialBudget) {
      setLimits(
        group
          ? { ...limits, pools: { ...limits.pools, [group]: value } }
          : { ...limits, models: new Map(limits.models).set(id, value) }
      );
    }
    return (
      <fieldset key={id} className="min-w-0 border-t pt-2">
        <legend className="max-w-full break-all pr-2 text-xs font-semibold">{label}</legend>
        <label className="mb-2 flex items-center gap-2 break-words text-xs">
          <Checkbox
            checked={missing}
            onCheckedChange={(v) => {
              if (!v && !pool) change({ short: 0, week: 0 });
              setStale(v ? [...stale, id] : stale.filter((g) => g !== id));
            }}
          />
          <span className="min-w-0 break-all">{label} reading missing or stale</span>
        </label>
        {pool && !missing && (
          <div className="grid grid-cols-2 gap-2">
            <Amount
              name={`${label} five-hour`}
              value={pool.short}
              set={(short) => change({ ...pool, short })}
            />
            <Amount
              name={`${label} weekly`}
              value={pool.week}
              set={(week) => change({ ...pool, week })}
            />
          </div>
        )}
      </fieldset>
    );
  }
  return (
    <details className="mt-4">
      <summary className={disclosure}>Compare schedules</summary>
      <p className="mt-3 text-sm">
        One simulated hour for the ranked areas. Only supervisors start work. Live worker counts and
        usage by area are unknown.
      </p>
      <div className="my-3 grid max-w-md grid-cols-3 items-end gap-3">
        <Amount
          name="Worker slots"
          value={limits.slots}
          set={(slots) => setLimits({ ...limits, slots })}
        />
        <Amount
          name="Machine limit"
          value={limits.machine}
          set={(machine) => setLimits({ ...limits, machine })}
        />
        <Amount
          name="Hold (min)"
          value={limits.hold}
          limitToHour
          set={(hold) => setLimits({ ...limits, hold })}
        />
      </div>
      <details>
        <summary className={disclosure}>Edit assumptions</summary>
        <p className={`my-3 ${muted}`}>
          Try up to 60 requests per area. Use minutes for durations. Ready after delays work for a
          dependency. Start gap spaces new starts. Running time left keeps one worker busy, even
          during a hold. Past minutes count toward fair shares. A weight of 2 targets twice the
          worker time of 1. An optional model name pins that area’s requests to the model in the
          selected group.
        </p>
        {areas.map((a) => (
          <Demand
            key={a.key}
            area={a}
            update={(next) => setCustom(new Map(custom).set(a.key, next))}
          />
        ))}
        <h4 className="text-sm font-medium">Additional starts by model group</h4>
        <p className={muted}>
          Enter how many new starts each window could cover after existing commitments. Both limits
          must allow the start. Assume no refills or model changes during this hour. A pinned model
          also needs its own limits below. Clear “reading missing or stale” to enter them. Areas
          using the same name in one group share those limits.
        </p>
        <div className="my-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">
          {MODEL_GROUPS.map((group) => budgetFields(group, group, group))}
          {Array.from(pins, ([id, label]) => budgetFields(id, label))}
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setCustom(new Map());
            setStale([]);
            setLimits(sample);
          }}
        >
          Reset assumptions
        </Button>
      </details>
      <p className={`my-3 ${muted}`}>
        Rank gives every opening to the first eligible area. Equal and weighted time favor the least
        served area after counting reservations and dividing by its weight where applicable. Rank
        breaks ties. Borrowers finish before a returning area can take a slot.
      </p>
      <div className="grid gap-5 md:grid-cols-3">
        {results.map(({ title, rows }) => (
          <Results key={title} title={title} rows={rows} />
        ))}
      </div>
      <p className={`mt-3 ${muted}`}>
        Bars show each area’s share of worker-minutes. Wait adds the minutes each eligible request
        spent waiting for a slot. Holds, dependencies and exhausted windows don’t count as waiting.
      </p>
      <details className="mt-3">
        <summary className={disclosure}>Supervisor brief</summary>
        <p className={`my-2 ${muted}`}>
          Copy these assumptions and results into the supervisor chat. Only the ranking is saved.
          Manual starts, other chats and background workers are outside this preview.
        </p>
        <textarea
          readOnly
          aria-label="Copy supervisor brief"
          className="w-full rounded border bg-muted p-3 font-mono text-xs"
          rows={8}
          onFocus={(e) => e.currentTarget.select()}
          value={brief(trial, results, pins)}
        />
      </details>
    </details>
  );
});
