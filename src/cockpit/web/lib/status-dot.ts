export type HealthStatus = "healthy" | "degraded" | "exhausted";

/** Background colour class for a health status dot. */
export function statusDotClass(status: HealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-500";
    case "degraded":
      return "bg-amber-500";
    case "exhausted":
      return "bg-destructive";
  }
}
