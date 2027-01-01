import type { QueryClient } from "@tanstack/react-query";

/** An answer affects the current project, the unscoped total and any open project list. */
export function refreshAskViews(client: QueryClient): void {
  void client.invalidateQueries({ queryKey: ["asks"] });
  void client.invalidateQueries({ queryKey: ["attention"] });
  void client.invalidateQueries({ queryKey: ["plant-board", "open-ask-count"] });
  void client.invalidateQueries({ queryKey: ["project-triage", "pending"] });
}
