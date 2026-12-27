# Interface-Agnostic Command Architecture

## Overview

Minsky implements an interface-agnostic command architecture that separates core domain logic from interface-specific concerns. This allows the same underlying functionality to be accessed through multiple interfaces (CLI, MCP, potentially REST APIs) without duplicating business logic.

## Key Components

### 1. Domain Layer

The domain layer contains the core business logic, independent of any interface concerns:

- **Location**: `packages/domain/src/`
- **Key Files**:
  - `tasks.ts`: Core task management functionality
  - `session.ts`: Session management logic
  - `git.ts`: Git operations logic
  - `init.ts`: Project initialization logic

Domain functions are pure TypeScript functions with proper type definitions and validation. They focus on the "what" rather than the "how" of each operation.

### 2. Interface Adapters

Adapters translate between the domain layer and specific interfaces:

- **CLI Adapters** (`src/adapters/cli/`): Convert command-line arguments to domain function calls
- **MCP Adapters** (`src/adapters/mcp/`): Map MCP tool invocations to domain function calls

Each adapter is responsible for:

- Parsing input specific to its interface
- Calling the appropriate domain functions
- Formatting output for the specific interface
- Handling interface-specific error handling

### 3. Parameter Validation

Shared validation schemas ensure consistent parameter handling across interfaces:

- **Zod Schemas**: Define validation rules for command parameters
- **Shared Types**: Common TypeScript types ensure consistency between interfaces
- **Error Handling**: Standardized error types for uniform error handling

### 4. Command Mapping

The CommandMapper class (`src/mcp/command-mapper.ts`) provides utilities for mapping Minsky CLI commands to MCP tools:

```typescript
addTaskCommand<T extends z.ZodTypeAny>(
  name: string,
  description: string,
  parameters: T,
  executeFunction: (args: z.infer<T>) => Promise<string | Record<string, unknown>>
): void
```

## Implementation Pattern

### Example: Task Listing

#### 1. Domain Function (Pure Logic)

```typescript
// packages/domain/src/tasks.ts
export async function listTasks(options?: {
  filter?: string;
  limit?: number;
  includeCompleted?: boolean;
}): Promise<Task[]> {
  // Implementation returns typed task objects
}
```

#### 2. CLI Adapter (Command-Line Interface)

```typescript
// src/adapters/cli/tasks.ts
import { listTasks } from "../../domain/tasks.js";

export function createTasksCommand() {
  return new Command("tasks")
    .command("list")
    .option("--filter <filter>")
    .option("--limit <limit>", "Limit results", parseFloat)
    .option("--all", "Include completed tasks")
    .action(async (options) => {
      const tasks = await listTasks({
        filter: options.filter,
        limit: options.limit,
        includeCompleted: options.all,
      });

      // CLI-specific formatting and output
      if (options.json) {
        console.log(JSON.stringify(tasks, null, 2));
      } else {
        // Format for human-readable output
        console.table(tasks);
      }
    });
}
```

#### 3. MCP Adapter (Model Context Protocol)

```typescript
// src/adapters/mcp/tasks.ts
import { listTasks } from "../../domain/tasks.js";
import { z } from "zod";

export function registerTaskTools(commandMapper: CommandMapper): void {
  commandMapper.addTaskCommand(
    "list",
    "List all tasks",
    z.object({
      filter: z.string().optional(),
      limit: z.number().optional(),
      all: z.boolean().optional(),
    }),
    async (args) => {
      const tasks = await listTasks({
        filter: args.filter,
        limit: args.limit,
        includeCompleted: args.all,
      });

      // MCP returns structured data directly
      return tasks;
    }
  );
}
```

## Benefits

1. **Reduced Duplication**: Core logic is implemented once and shared across interfaces
2. **Improved Maintainability**: Changes to business logic only need to be made in one place
3. **Consistency**: Same validation and behavior across all interfaces
4. **Extensibility**: New interfaces can be added without modifying core logic
5. **Testability**: Domain functions can be tested independently of interfaces

## Best Practices for Future Development

When adding new functionality to Minsky:

1. **Start with Domain Logic**: Implement core functionality in the domain layer first
2. **Define Clear Interfaces**: Create well-typed interfaces between domain and adapters
3. **Implement Adapters**: Create adapters for each supported interface (CLI, MCP, etc.)
4. **Add Validation**: Use Zod schemas for parameter validation
5. **Write Tests**: Test domain logic and adapters separately

## Error Handling

Standardized error handling ensures consistent user experience across interfaces:

1. **Domain Errors**: Core domain functions throw typed errors
2. **Adapter Handling**: Adapters catch and format errors appropriately for their interface
3. **User Feedback**: Clear error messages guide users to correct usage

## MCP Boundary: Undeclared Parameters Are Rejected

The MCP dispatch layer (`src/mcp/command-mapper.ts`) rejects tool calls carrying
parameter keys the tool does not declare. Without it, the per-tool Zod schemas feed
only the `tools/list` declaration and inbound `arguments` reach handlers
unvalidated — so a caller passing `taskId` to a command declaring `task` has the key
silently dropped, producing undefined-downstream behavior.
Per the MCP Tools spec (2025-06-18, Security Considerations), servers are responsible
for validating tool inputs.

Semantics:

- **Key-set check only.** Value/type/required/default enforcement is a separate
  concern — this check never alters values.
- **Error names the fix.** `Unknown parameter "bogus" for "tasks.children". Known
parameters: taskId, ...` — self-healing for agent callers.
- **Cross-cutting allowlist `{debug, json}`** — keys the framework itself reads or
  injects even when a command does not declare them.
- **Skip paths (fail-open):** plain-object legacy schemas and Zod schemas
  with no derivable object shape (a registration-time
  `mcp.param_enforcement_disabled` warning makes the skip visible). Wrapped object
  schemas (`.optional()`, `.default()`, `z.preprocess`, `.transform`) are unwrapped
  and enforced.
- **Escape hatch:** `MINSKY_MCP_ALLOW_UNKNOWN_PARAMS=1` downgrades rejection to a
  structured `mcp.unknown_param_dropped` warn log (emergency rollback without a
  redeploy).
- **CLI is unaffected** — commander already rejects unknown flags by default.

## MCP Boundary: Provided Values Are Validated Against the Declared Schema

The sibling of the key-set check above, on the value axis. `convertMcpArgsToParameters`
(`src/adapters/mcp/shared-command-integration.ts`) runs `paramDef.schema.parse(value)` on
every PROVIDED value before `execute()` runs. Copying the value in as-is would assume it is already validated by MCP, and nothing upstream
makes that true: `src/mcp/server.ts` registers CallTool via the low-level
`setRequestHandler(CallToolRequestSchema, ...)`, which checks only the JSON-RPC envelope,
and the per-tool `inputSchema` is merely ADVERTISED in `tools/list` — which harness clients
demonstrably do not enforce. So without the parse, a wrong-typed value reaches the handler and fails
wherever it is first consumed.

Semantics:

- **Parse output is assigned, not just checked.** `result[key] = schema.parse(value)`, so Zod
  coercions/transforms apply — mirroring `normalizeCliParameters`. Check-only validation
  would leave MCP returning the raw value while CLI returns the coerced one.
- **Error matches the CLI verbatim.** `Invalid value for parameter 'limit': ...` via the same
  `formatZodError`. The error deliberately does NOT name the escape hatch below: that is an
  operator action on the server process, not something an MCP caller can perform.
- **A boolean sent as text is converted first.** A client can hold a tool definition that
  predates a parameter; it does not know the type and sends a boolean as a string.
  `CommandMapper.addCommand` does this for every tool, before the handler runs: a value that is
  exactly `"true"` or `"false"` is replaced by the boolean when the parameter is declared as a
  plain boolean (also optional, nullable or defaulted), its schema rejects the string and accepts
  the boolean. So `argDefaults` functions and the parse above both see a boolean, and a schema
  that accepts strings, or a union with one, keeps the string. Each conversion is recorded as an
  `mcp.boolean_text_converted` info log carrying the parameter name, never the value. Numbers
  sent as text are not converted: no failure of that kind has been reproduced. Any other string
  (`"yes"`, `"1"`, `""`, `"True"`) for such a parameter is refused: a shared command rejects it
  with the usual error above, and a tool registered directly (for example `tasks.spec.patch` or
  the session file tools) rejects it with an error naming the tool and the parameter. Those
  tools have no other value check.
- **Omitted values are untouched.** The `.default()` / `required` branch runs only
  when the value is absent; provided-value validation never fires for it.
- **Skip path (fail-open):** plain-object legacy schemas have no `.parse()` and are
  passed through unvalidated, matching `convertParametersToZodSchema`'s existing tolerance.
- **Escape hatch:** `MINSKY_MCP_ALLOW_INVALID_PARAM_VALUES=1` downgrades rejection to a
  structured `mcp.invalid_param_value_allowed` warn log and passes the raw value through
  (emergency rollback without a redeploy). This gate tightens every MCP tool call at once, so
  a single over-strict declared schema could break callers fleet-wide; the hatch restores
  the unvalidated pass-through in-band. The one exception is `"true"` / `"false"` for a boolean
  parameter, which are converted before the hatch is consulted. The offending VALUE is never
  logged — only the parameter name and the Zod message, which describes types rather than content.
  The hatch covers shared-registry commands only. The refusal of other text for a boolean of a
  directly registered tool has no hatch: passed through, `"yes"` would count as true.
- **CLI is unaffected** — `normalizeCliParameters` has always validated provided values.

## Testing Strategy

Testing the interface-agnostic architecture involves:

1. **Unit Tests**: Test domain functions in isolation
2. **Integration Tests**: Test adapters with their respective interfaces
3. **End-to-End Tests**: Test complete flows across different interfaces

## Future Enhancements

1. **Additional Interfaces**: Support for REST API, GraphQL, or other interfaces
2. **Expanded Schema Coverage**: More comprehensive validation schemas
3. **Enhanced Error Types**: More specific error categories for better handling
4. **Streaming Support**: For long-running operations or large data sets
