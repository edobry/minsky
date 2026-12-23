import { statusStyle } from "../lib/status-colors";
import { cn } from "../lib/utils";

/**
 * Task-status pill. Colors come from `statusStyle()` (../lib/status-colors);
 * callers supply their own text size and layout classes (for example
 * `text-xs whitespace-nowrap` or `text-xs flex-shrink-0`) via `className`.
 */
export function TaskStatusBadge({ status, className }: { status: string; className?: string }) {
  const s = statusStyle(status);
  return (
    <span
      className={cn("px-1.5 py-0.5 rounded-full font-medium", className)}
      style={{ background: s.background, color: s.color, border: `1px solid ${s.border}` }}
    >
      {status}
    </span>
  );
}
