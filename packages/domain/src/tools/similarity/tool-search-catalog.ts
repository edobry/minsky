import type {
  CommandRegistry,
  DiscoveredMethod,
  SharedCommand,
} from "../../../../../src/adapters/shared/command-registry";
import { CommandCategory } from "../../../../../src/adapters/shared/command-registry";

export type SearchTool = Pick<SharedCommand, "id" | "name" | "description" | "category"> &
  Partial<Pick<SharedCommand, "parameters">>;

const categories = new Set<string>(Object.values(CommandCategory));

function isCategory(value: string): value is CommandCategory {
  return categories.has(value);
}

function validKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && !/\s/.test(key);
}

export function matchesSharedDefinition(
  method: Pick<SearchTool, "id" | "description">,
  shared?: SharedCommand
): shared is SharedCommand {
  return shared?.id === method.id && shared.description === method.description;
}

function describe(method: DiscoveredMethod, shared?: SharedCommand): SearchTool {
  // Names and categories are not implied by the ID (for example, asks.list is TOOLS).
  // Only reuse these public labels for an exact match to the registered definition.
  if (matchesSharedDefinition(method, shared)) {
    return {
      id: method.id,
      name: shared.name,
      description: method.description,
      category: shared.category,
    };
  }
  const separator = method.id.indexOf(".");
  const group = method.id.slice(0, separator).toUpperCase();
  return {
    id: method.id,
    name: method.id.slice(separator + 1),
    description: method.description,
    category: separator > 0 && isCategory(group) ? group : CommandCategory.MCP,
  };
}

/** Request-local metadata. Resolve only keys accepted by this server. */
export class ToolSearchCatalog {
  private readonly byKey = new Map<string, SearchTool | undefined>();
  private readonly byId = new Map<string, SearchTool>();

  constructor(
    methods: readonly DiscoveredMethod[],
    registry?: Pick<CommandRegistry, "getCommand">
  ) {
    for (const method of methods) {
      if (
        !method ||
        !validKey(method.id) ||
        typeof method.description !== "string" ||
        !Array.isArray(method.keys) ||
        !method.keys.includes(method.id)
      )
        continue;
      const row = describe(method, registry?.getCommand(method.id));
      for (const key of new Set(method.keys)) {
        if (!validKey(key)) continue;
        this.byKey.set(key, this.byKey.has(key) ? undefined : row);
      }
      this.byId.set(row.id, row);
    }
    for (const [id, row] of this.byId) {
      if (this.byKey.get(id) !== row) this.byId.delete(id);
    }
  }

  resolve(key: string): SearchTool | undefined {
    const row = this.byKey.get(key);
    return row && this.byId.get(row.id) === row ? row : undefined;
  }

  candidates(exclude?: string, category?: string): SearchTool[] {
    return Array.from(this.byId.values())
      .filter((row) => row.id !== exclude && (!category || row.category === category))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
}
