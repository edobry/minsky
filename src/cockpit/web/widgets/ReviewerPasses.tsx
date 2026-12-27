import type { Pass } from "../../reviewer-queue/activity";

const muted = "text-xs text-muted-foreground";

function delivery(pass: Pass) {
  const { scope, supplied, total, unit, truncated, coverage } = pass;
  const label =
    scope === "incremental" ? "Incremental diff" : scope === "full" ? "Full diff" : "Scope unknown";
  const omitted = total !== null && total > supplied ? ` · ${total - supplied} omitted` : "";
  const partial = truncated || (total !== null && total > supplied);
  const actual = partial && (coverage === "complete" || supplied > 0) ? "partial" : coverage;
  const size = `${supplied} of ${total ?? "unknown"} ${unit}`;
  return `${label} · ${size}${omitted} · ${actual} delivery${truncated ? " · truncated" : ""}`;
}

export function ReviewerPasses({ passes }: { passes?: Pass[] | null }) {
  return (
    <section className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
      <h4 className="font-medium">Observed passes</h4>
      {!passes?.length ? (
        <p className={muted}>Provider, model, lens and coverage unknown for this review.</p>
      ) : (
        <>
          <ol className="divide-y border-y">
            {passes.map((pass) => (
              <li className="grid gap-1 py-2 text-xs sm:grid-cols-[1fr_2fr]" key={pass.index}>
                <div>
                  <p className="font-medium">
                    {pass.role} · {pass.mode ?? "unknown lens"} ·{" "}
                    {pass.calls > 0 && pass.outcome !== "skipped"
                      ? `${pass.provider ?? "Unknown provider"} / ${pass.model ?? "unknown model"}`
                      : "No model call recorded"}
                  </p>
                  <p className={muted}>
                    {pass.outcome} · {pass.calls} {pass.calls === 1 ? "call" : "calls"} ·{" "}
                    {pass.retries ?? "unknown"} {pass.retries === 1 ? "retry" : "retries"}
                  </p>
                </div>
                <p className="tabular-nums">{delivery(pass)}</p>
              </li>
            ))}
          </ol>
          <p className={muted}>
            Coverage measures what was supplied. It cannot show what the model inspected.
          </p>
        </>
      )}
    </section>
  );
}
