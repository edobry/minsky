import type { DiscoveredMethod } from "../adapters/shared/command-registry";
import type { ToolDefinition } from "./server";

/**
 * The host can narrow discovery to canonical operation IDs for this request.
 * A configured filter returns undefined for an absent or stale binding.
 */
export type DiscoveryScope = () => ReadonlySet<string> | undefined;

/** Project the same definition identities as tools/list, without resolving lazy handlers. */
export function discoveryCatalog(
  tools: ReadonlyMap<string, ToolDefinition>,
  scope?: DiscoveryScope
): readonly DiscoveredMethod[] {
  const allowed = scope?.();
  if (scope && !allowed) return [];

  const byDefinition = new Map<ToolDefinition, string[]>();
  for (const [key, tool] of tools) {
    if (allowed && !allowed.has(tool.name)) continue;
    const keys = byDefinition.get(tool);
    if (keys) keys.push(key);
    else byDefinition.set(tool, [key]);
  }

  return Array.from(byDefinition, ([tool, keys]) => ({
    id: tool.name,
    description: tool.description,
    keys,
  }));
}
