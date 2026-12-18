import type { ReactNode } from "react";

/** Label/value row inside a widget's `<dl>`. Shared by the MCP server and reviewer bot widgets. */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-border last:border-0 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums text-right max-w-[60%]">{children}</dd>
    </div>
  );
}
