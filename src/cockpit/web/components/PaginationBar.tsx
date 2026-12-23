/**
 * PaginationBar — the prev / page / next row shared by the paged list widgets
 * (Workstreams, Agents, TaskList, MemoriesList).
 *
 * The widgets differ only in the left-hand label, the wrapper spacing, the text
 * size class, and whether the bar / its buttons are shown at all; those are props.
 */
import type { ReactNode } from "react";
import { Button } from "./ui/button";

export interface PaginationBarProps {
  page: number;
  pageCount: number;
  onPage: (p: number) => void;
  /** Left-hand label (item counts or a range). */
  label: ReactNode;
  /** Vertical spacing on the outer row, e.g. `"pt-2 mt-1"`. */
  spacingClassName: string;
  /** Text-size class for the label and the `page / pageCount` readout, e.g. `"text-xs"`. */
  textClassName: string;
  /** Extra classes on the label span, e.g. `"tabular-nums"`. */
  labelClassName?: string;
  /** Render nothing at all. */
  hidden?: boolean;
  /** Keep the label but suppress the prev/next controls. */
  controlsHidden?: boolean;
}

/** Left-hand label for a list: "12 tasks" when unfiltered, "3 of 12 shown" when filtered. */
export function formatCountLabel(noun: string, filteredCount: number, totalCount: number): string {
  return filteredCount === totalCount
    ? `${totalCount} ${noun}${totalCount === 1 ? "" : "s"}`
    : `${filteredCount} of ${totalCount} shown`;
}

export function PaginationBar({
  page,
  pageCount,
  onPage,
  label,
  spacingClassName,
  textClassName,
  labelClassName,
  hidden = false,
  controlsHidden = false,
}: PaginationBarProps) {
  if (hidden) return null;
  const labelClasses = `${textClassName} text-muted-foreground${
    labelClassName ? ` ${labelClassName}` : ""
  }`;
  return (
    <div className={`flex items-center justify-between ${spacingClassName} border-t border-border`}>
      <span className={labelClasses}>{label}</span>
      {!controlsHidden && pageCount > 1 && (
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onPage(page - 1)}
            disabled={page <= 1}
            className="h-6 px-2 text-xs"
            aria-label="Previous page"
          >
            ←
          </Button>
          <span className={`${textClassName} text-muted-foreground px-1 tabular-nums`}>
            {page} / {pageCount}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onPage(page + 1)}
            disabled={page >= pageCount}
            className="h-6 px-2 text-xs"
            aria-label="Next page"
          >
            →
          </Button>
        </div>
      )}
    </div>
  );
}
