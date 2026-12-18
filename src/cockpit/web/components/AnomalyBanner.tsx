import type { ReactNode } from "react";
import { cn } from "../lib/utils";

/** Inline anomaly banner used by the health widgets. */
export function AnomalyBanner({
  message,
  variant = "error",
}: {
  message: ReactNode;
  variant?: "error" | "warning";
}) {
  return (
    <div
      className={cn(
        "mb-2 rounded px-2 py-1 text-xs",
        variant === "error"
          ? "bg-destructive/10 text-destructive"
          : "bg-amber-500/10 text-amber-500"
      )}
    >
      {message}
    </div>
  );
}
