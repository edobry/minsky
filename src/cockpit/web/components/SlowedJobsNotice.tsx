/**
 * SlowedJobsNotice (mt#5968): says on every page that macOS slows down a Minsky launch job.
 *
 * In December 2026 that made commits take minutes for a day, and everyone blamed the busy Mac.
 * Renders nothing when no job is slowed down, and nothing when that is not known: the health
 * output says "not-checked" for that, and a warning would claim more than anybody knows.
 *
 * The advice says "loaded again" because launchd holds the definition it was given by
 * `launchctl bootstrap`, and `launchctl kickstart` runs that one (`man launchctl`). A changed
 * file is read at the next bootstrap, after a bootout.
 */
import { useQuery } from "@tanstack/react-query";

interface LaunchJobs {
  state: string;
  slowed: string[];
}

async function fetchSlowedJobs(): Promise<string[]> {
  const res = await fetch("/api/health");
  if (!res.ok) throw new Error(`api/health: ${res.status}`);
  const { launchJobs } = (await res.json()) as { launchJobs?: LaunchJobs };
  return launchJobs?.state === "slowed" ? launchJobs.slowed : [];
}

export function SlowedJobsNotice() {
  const { data: slowed = [] } = useQuery({
    queryKey: ["slowed-launch-jobs"],
    queryFn: fetchSlowedJobs,
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
  if (slowed.length === 0) return null;

  return (
    <section
      aria-label="Slowed down by macOS"
      className="max-h-[35vh] shrink-0 overflow-y-auto border-b border-warn-amber/60 bg-warn-amber/10 px-3 py-1.5 text-sm [overflow-wrap:anywhere]"
    >
      <p className="font-medium text-foreground">macOS is slowing down {slowed.join(", ")}</p>
      <p className="text-xs text-muted-foreground">
        On a busy Mac, everything started there takes many times longer. An agent can fix it: the
        launch entry needs ProcessType Interactive, then it has to be loaded again (launchctl
        bootout, then bootstrap). Restarting the job keeps the old setting.
      </p>
    </section>
  );
}
