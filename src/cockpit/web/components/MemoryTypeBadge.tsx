import type { ReactNode } from "react";
import type { MemoryType } from "@minsky/domain/memory/types";
import { cn } from "../lib/utils";

/** Colour classes for each memory type, shared by every memory widget. */
export const MEMORY_TYPE_BADGE: Record<MemoryType, string> = {
  user: "bg-primary/20 text-primary",
  feedback: "bg-amber-500/20 text-amber-500",
  project: "bg-emerald-500/20 text-emerald-500",
  reference: "bg-muted text-muted-foreground",
};

/**
 * Memory-type badge. Renders the type name by default; pass `children` to
 * replace the label (e.g. a label plus a count). `className` is merged last
 * (tailwind-merge), so a site can add layout classes or override padding and
 * text size without redefining the colours.
 */
export function TypeBadge({
  type,
  className,
  children,
}: {
  type: MemoryType;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span
      className={cn("px-1.5 py-0.5 rounded text-xs capitalize", MEMORY_TYPE_BADGE[type], className)}
    >
      {children ?? type}
    </span>
  );
}
