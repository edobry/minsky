/**
 * Shared Command Registry
 *
 * Central registry for commands that can be exposed through multiple interfaces
 * (CLI, MCP, etc.). This provides a shared abstraction layer to reduce duplication
 * and ensure consistency.
 */

import { z } from "zod";
import { MinskyError } from "@minsky/domain/errors/index";
import type { ClientCapabilityRegistry } from "@minsky/domain/client-capabilities";
import {
  validateCommandDefinition,
  validateCommandRegistrationOptions,
} from "@minsky/domain/schemas/command-registry";

/** Brand symbol for validated command context (ADR-004 Phase 2) */
declare const ValidatedBrand: unique symbol;

/**
 * Branded type ensuring execute() only accepts context that passed validate().
 * Cannot be constructed directly — only returned by validate().
 */
export type ValidatedContext<C> = C & { readonly [ValidatedBrand]: true };

/**
 * Command category enum
 *
 * Used to organize commands into logical groups
 */
export enum CommandCategory {
  CORE = "CORE",
  GIT = "GIT",
  REPO = "REPO",
  TASKS = "TASKS",
  SESSION = "SESSION",
  PERSISTENCE = "PERSISTENCE",
  RULES = "RULES",
  INIT = "INIT",
  CONFIG = "CONFIG",
  DEBUG = "DEBUG",
  AI = "AI",
  TOOLS = "TOOLS",
  MCP = "MCP",
  KNOWLEDGE = "KNOWLEDGE",
  PROVENANCE = "PROVENANCE",
  AUTHORSHIP = "AUTHORSHIP",
  MEMORY = "MEMORY",
  COMPILE = "COMPILE",
  WORKSPACE = "WORKSPACE",
  TRANSCRIPTS = "TRANSCRIPTS",
  DETECTORS = "DETECTORS",
  OBSERVABILITY = "OBSERVABILITY",
  PRINCIPAL_CORPUS = "PRINCIPAL_CORPUS",
  FORGE = "FORGE",
  EVENTS = "EVENTS",
  REFS = "REFS",
  PRINCIPAL = "PRINCIPAL",
  SECURITY = "SECURITY",
  DEPLOYMENT = "DEPLOYMENT",
}

/** Public operation metadata only. Wire keys are the ones accepted by this server. */
export interface DiscoveredMethod {
  readonly id: string;
  readonly description: string;
  readonly keys: readonly string[];
}

/**
 * Command execution context
 */
export interface CommandExecutionContext {
  /** The interface that's invoking the command (cli, mcp, etc.) */
  interface?: string;
  /** Debug mode flag */
  debug?: boolean;
  /** Verbose mode flag */
  verbose?: boolean;
  /** Format mode (json, text, etc.) */
  format?: string;
  /** Workspace path for the current context */
  workspacePath?: string;
  /** DI container — provides access to services via typed dependency resolution. */
  container?: import("@minsky/domain/composition/types").AppContainerInterface;
  /**
   * mt#2677: reports a human-readable progress message for a long-running
   * command. Present only when the calling interface supports out-of-band
   * progress (currently: MCP, only when the client requested it via
   * `_meta.progressToken` — see `src/mcp/server.ts`'s `buildProgressReporter`).
   * Absent on the CLI interface and on MCP calls that didn't opt in. Commands
   * that poll (e.g. `session.pr.drive`, `session.pr.wait-for-review`) call
   * `context.onProgress?.("...")` once per poll interval so a legitimate
   * long-running wait produces transport activity instead of silence.
   */
  onProgress?: (message: string) => void;
  /**
   * mt#4451: capabilities of the connection that made THIS call, scoped to that
   * connection alone. Present only on the MCP interface (built per CallTool
   * request in `src/mcp/server.ts` from the `Server` handling the request);
   * absent on the CLI and in tests.
   *
   * Consumers MUST treat absence as "no elicitation" rather than falling back to
   * a process-wide view. Under ADR-038's shared daemon every conversation
   * registers into one process, so a fleet-wide answer would let one connected
   * client decide routing for asks filed by every other — the defect this field
   * exists to fix. `MCPConnectionTracker` still answers the fleet-wide question
   * under a name that says so.
   */
  callerCapabilities?: ClientCapabilityRegistry;
  /** Read this request's MCP catalog without exposing the server or its handlers. */
  getMcpCatalog?: () => readonly DiscoveredMethod[];
  /**
   * Fires when the caller gives up on this call (mt#3881). Present only on the MCP interface, where
   * the client can cancel a call while the command runs on. A command that
   * starts long work, like a push, stops it then; one that ignores this simply finishes.
   */
  callSignal?: AbortSignal;
}

/**
 * Represents a command parameter with type information and metadata
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface CommandParameterDefinition<T extends z.ZodType = z.ZodType<any>> {
  /** Parameter schema used for validation */
  schema: T;
  /** Human-readable description */
  description?: string;
  /** Human-readable description (alias for description) */
  help?: string;
  /** Human-readable description */
  spec?: string;
  /** Whether the parameter is required */
  required: boolean;
  /** Default value for the parameter */
  defaultValue?: z.infer<T>;
  /** Whether to hide the parameter in CLI interfaces */
  cliHidden?: boolean;
  /** Whether to hide the parameter in MCP interfaces */
  mcpHidden?: boolean;
}

/**
 * Type representing a map of parameter names to their definitions
 */
export type CommandParameterMap = Record<string, CommandParameterDefinition>;

/**
 * Represents a command execution handler function
 */

export type CommandExecutionHandler<
  T extends CommandParameterMap = Record<string, CommandParameterDefinition>,
  R = unknown,
> = (
  parameters: { [K in keyof T]: z.infer<T[K]["schema"]> },
  context: CommandExecutionContext
) => Promise<R>;

/**
 * Represents a command registration in the shared registry
 */

export interface CommandDefinition<
  T extends CommandParameterMap = Record<string, CommandParameterDefinition>,
  R = unknown,
  C = void,
> {
  /** Unique command identifier */
  id: string;
  /** Command category */
  category: CommandCategory;
  /** Human-readable name */
  name: string;
  /** Command description */
  description: string;
  /** Command parameters definition */
  parameters: T;
  /** Command execution handler */
  execute: (
    parameters: { [K in keyof T]: z.infer<T[K]["schema"]> },
    context: CommandExecutionContext,
    validated?: ValidatedContext<C>
  ) => Promise<R>;
  /**
   * Optional precondition validation. Runs before execute().
   * Must throw on failure (ValidationError). Must not perform mutations.
   * If defined, the framework guarantees it runs before execute().
   * May return a ValidatedContext that is threaded through to execute(),
   * or return void for simple guard-style validators.
   */
  validate?: (
    parameters: { [K in keyof T]: z.infer<T[K]["schema"]> },
    context: CommandExecutionContext
  ) => Promise<ValidatedContext<C> | void>;
  /**
   * Whether this command requires the project to be initialized before execution.
   * Defaults to true. Set to false for commands like `init`, `setup`, and `mcp.register`
   * that are responsible for initialization themselves.
   */
  requiresSetup?: boolean;
  /**
   * Whether this command performs external side effects that must not run
   * when the MCP server is stale (loaded commit !== workspace HEAD).
   * Examples: persistence_migrate, tasks_delete, session_delete, git_reset.
   * `checkDriftGate` lets work on a session and its pull request through all
   * the same (session_commit, session_update, session_pr_*; mt#5927).
   *
   * **This is a drift-gate allowlist, NOT a read/write classification (mt#3847).**
   * Its only consumer is `checkDriftGate` in `src/mcp/server.ts`, whose rule is
   * "refuse this call when the server build is stale." Two consequences a reader
   * has to know, because the type signature shows neither:
   *
   * - **Unset does NOT mean "reads".** 28 of 225 registered commands set this and
   *   none sets it `false`. `memory.create`, `tasks.create`, `tasks.status.set`
   *   and `session.write_file` all write and all leave it unset. A consumer
   *   reading absence as "read-only" gets a confident wrong answer for ~197
   *   commands — mt#3845 nearly shipped exactly that.
   * - **Do not backfill it to fix that.** Adding the flag to more commands widens
   *   what a stale server REFUSES, which is a change to a safety gate's blast
   *   radius. mt#3924 made that decision once, deliberately and on measured
   *   evidence: the set covers operations whose effect is irreversible, bulk, or
   *   schema-migrating — not everything that writes. `tasks.create` and
   *   `memory.create` are deliberately OUT: they are reversible single-record
   *   writes on the hottest agent path, and refusing them would buy little while
   *   making the gate worth working around. Extending the set is another such
   *   decision, not a consumer's convenience.
   *
   * For "does invoking this tool change state?", use `@minsky/shared/tool-effect`
   * — three-state, browser-reachable, and coverage-tested.
   */
  mutating?: boolean;

  /**
   * This command READS presence state, so invoking it must not WRITE presence
   * (mt#3889, generalized by mt#3903).
   *
   * Presence claims are touch-based: the MCP server upserts one for any call
   * carrying a `task`/`taskId` argument. That is correct for a tool that WORKS
   * on a task, and self-defeating for a tool that REPORTS on it — the probe
   * refreshes the `lastRefreshedAt` it is about to return, so a long-stale claim
   * reads back fresh and an agent checking whether anyone else holds a task sees
   * its own write.
   *
   * Declared HERE rather than in a server-side name list because the fact
   * belongs to the tool: a future presence-reading tool will be written by
   * someone who never opens `src/mcp/server.ts`, and under the old allowlist the
   * defect returned silently — no error, no failing test, just a probe that
   * quietly refreshes what it reports.
   *
   * NOT the inverse of {@link CommandDefinition.mutating}, and not a read/write
   * classification: it names one specific interaction with one specific
   * subsystem. Almost every command leaves it unset, including most reads.
   *
   * That disclaimer is load-bearing, not hedging — `tasks.claims.release`
   * (mt#4568) sets this flag and WRITES presence, because it MANAGES presence
   * itself and the ambient write would undo its work: `writeTaskClaim` runs
   * after the handler returns, so it would re-insert the row the release just
   * deleted and the call would report success having changed nothing. Read the
   * name as "this tool owns its own presence effects", not as "this tool reads".
   */
  readsPresence?: boolean;
}

/**
 * Infers the params object type from a CommandParameterMap.
 *
 * Given a parameter map like `{ taskId: { schema: z.string(), ... }, force: { schema: z.boolean(), ... } }`,
 * this produces the type `{ taskId: string; force: boolean }`.
 */
export type InferParams<T extends CommandParameterMap> = {
  [K in keyof T]: z.infer<T[K]["schema"]>;
};

/**
 * Widest command-definition type, for heterogeneous registration collections
 * (mt#2779): factories return map-tied `CommandDefinition<typeof theirMap>`,
 * and strictFunctionTypes variance rejects mixing those under the default
 * generic — `any` is the deliberate variance sink here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCommandDefinition = CommandDefinition<any, any, any>;

/**
 * The behavior flags an adapter must carry from a `CommandDefinition` onto the
 * artifact it registers (an MCP tool, a CLI command).
 *
 * Every one of these is read by the adapter layer off the REGISTERED ARTIFACT,
 * never off the definition — so an adapter that builds its registration
 * argument field-by-field silently drops any flag it forgets. Nothing fails:
 * the tool registers, the call succeeds, and the behavior the flag asked for
 * simply never happens. `readsPresence` was dropped exactly that way for the
 * whole of its life (mt#3989), so mt#3889's presence-read exemption never took
 * effect in production and the collision probe kept refreshing the claims it
 * reported.
 *
 * Adapters spread {@link pickAdapterBehaviorFlags} rather than copying fields
 * by hand, and {@link AdapterBehaviorFlagKey} is asserted below to be exactly
 * the set of `CommandDefinition` fields that are neither identity nor
 * execution — so a NEW flag added to `CommandDefinition` without being
 * classified fails to compile here, instead of going missing at runtime.
 */
export const ADAPTER_BEHAVIOR_FLAG_KEYS = ["mutating", "readsPresence"] as const;

export type AdapterBehaviorFlagKey = (typeof ADAPTER_BEHAVIOR_FLAG_KEYS)[number];

export type AdapterBehaviorFlags = Pick<AnyCommandDefinition, AdapterBehaviorFlagKey>;

/**
 * Project a command down to the behavior flags an adapter must carry through.
 * Derived from {@link ADAPTER_BEHAVIOR_FLAG_KEYS} rather than written out, so
 * the key list is the single place a flag is named.
 *
 * The parameter is constrained to a command-SHAPED object rather than to
 * `Partial<AdapterBehaviorFlags>` (mt#3993). The latter is all-optional, so
 * TypeScript's weak-type check REJECTS any command that currently declares no
 * flag — which is most of them, including the class-based `tools.*` and
 * `principal-corpus.*` commands. That rejection lands exactly where the spread
 * is being adopted defensively, and the cheapest way out of it is to go back to
 * naming fields by hand: the defect this helper exists to prevent. Requiring
 * `id` + `name` keeps a real guarantee — a params bag, an options object or a
 * result payload is still rejected at compile time — without the weak-type
 * check firing, since the constraint has required members. The return type
 * stays exact.
 */
export function pickAdapterBehaviorFlags<T extends { id: string; name: string }>(
  command: T
): AdapterBehaviorFlags {
  const source = command as Partial<AdapterBehaviorFlags>;
  const flags: AdapterBehaviorFlags = {};
  for (const key of ADAPTER_BEHAVIOR_FLAG_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      flags[key] = value;
    }
  }
  return flags;
}

/** Fields that name the command rather than describing how it behaves. */
type CommandIdentityKey = "id" | "category" | "name" | "description" | "parameters";

/** Fields the registry's own execution path consumes, which adapters never carry. */
type CommandExecutionKey = "execute" | "validate" | "requiresSetup";

/**
 * Compile-time completeness check. Adding a field to `CommandDefinition`
 * without listing it as identity, execution, or an adapter behavior flag makes
 * this alias fail to compile — which is the point: the alternative is the
 * field being dropped by every adapter with no error anywhere.
 */
type AssertNever<T extends never> = T;

type _EveryCommandDefinitionFieldIsClassified = AssertNever<
  Exclude<
    keyof AnyCommandDefinition,
    CommandIdentityKey | CommandExecutionKey | AdapterBehaviorFlagKey
  >
>;

/**
 * Helper to define a command with full type inference on parameters.
 *
 * This eliminates the need for `as any` casts on command registration objects
 * by inferring the parameter map type from the literal and threading it through
 * to the execute handler's `params` argument.
 *
 * @example
 * ```ts
 * const myCommand = defineCommand({
 *   id: "tasks.list",
 *   category: CommandCategory.TASKS,
 *   name: "list",
 *   description: "List tasks",
 *   parameters: {
 *     status: { schema: z.string(), description: "Filter by status", required: false },
 *     limit: { schema: z.number(), description: "Max results", required: false },
 *   },
 *   // params is inferred as { status: string; limit: number }
 *   execute: async (params, ctx) => {
 *     const { status, limit } = params;
 *     // ...
 *   },
 * });
 * ```
 */
export function defineCommand<T extends CommandParameterMap, R = unknown, C = void>(
  def: CommandDefinition<T, R, C>
): CommandDefinition<T, R, C> {
  return def;
}

/**
 * Shared command interface that preserves type information
 */
export interface SharedCommand<
  T extends CommandParameterMap = CommandParameterMap,
  R = unknown,
  C = void,
> {
  id: string;
  category: CommandCategory;
  name: string;
  description: string;
  parameters: T;
  execute: (
    parameters: { [K in keyof T]: z.infer<T[K]["schema"]> },
    context: CommandExecutionContext,
    validated?: ValidatedContext<C>
  ) => Promise<R>;
  validate?: (
    parameters: { [K in keyof T]: z.infer<T[K]["schema"]> },
    context: CommandExecutionContext
  ) => Promise<ValidatedContext<C> | void>;
  requiresSetup?: boolean;
  /**
   * Carried through from `CommandDefinition.mutating` — read its docblock above
   * before consuming this. It is a drift-gate allowlist, not a read/write
   * classification, and unset does not mean "reads" (mt#3847). For tool effect,
   * use `@minsky/shared/tool-effect`.
   */
  mutating?: boolean;
  /** Carried through from `CommandDefinition.readsPresence` — see its docblock. */
  readsPresence?: boolean;
}

/**
 * Registry for maintaining all available commands
 */
export interface CommandRegistry {
  /**
   * Register a new command in the registry
   *
   * @param commandDef Command definition to register
   */
  registerCommand<
    T extends CommandParameterMap = Record<string, CommandParameterDefinition>,
    R = unknown,
  >(
    commandDef: CommandDefinition<T, R>
  ): void;

  /**
   * Get a command by its identifier
   *
   * @param id Command identifier
   * @returns Command definition or undefined if not found
   */
  getCommand(id: string): SharedCommand | undefined;

  /**
   * Get all commands in a specific category
   *
   * @param category Command category
   * @returns Array of command definitions
   */
  getCommandsByCategory(category: CommandCategory): SharedCommand[];

  /**
   * List all registered commands
   *
   * @returns All registered command definitions
   */
  getAllCommands(): SharedCommand[];
}

/**
 * Implementation of the command registry
 */
export class SharedCommandRegistry implements CommandRegistry {
  private commands: Map<string, SharedCommand> = new Map();

  /**
   * Register a command in the registry
   *
   * @param commandDef Command definition
   * @param options Registration options
   * @throws {MinskyError} If command with same ID is already registered and allowOverwrite is false
   */
  registerCommand<
    T extends CommandParameterMap = Record<string, CommandParameterDefinition>,
    R = unknown,
  >(commandDef: CommandDefinition<T, R>, options: { allowOverwrite?: boolean } = {}): void {
    // Validate the command definition using schema validation
    const validatedDef = validateCommandDefinition(commandDef);
    const validatedOptions = validateCommandRegistrationOptions(options);

    if (this.commands.has(validatedDef.id) && !validatedOptions.allowOverwrite) {
      throw new MinskyError(`Command with ID '${validatedDef.id}' is already registered`);
    }

    // Store with preserved type information (no casting required)
    this.commands.set(validatedDef.id, commandDef as SharedCommand);
  }

  /**
   * Get a command by its identifier
   *
   * @param id Command identifier
   * @returns Command definition or undefined if not found
   */
  getCommand(id: string): SharedCommand | undefined {
    return this.commands.get(id);
  }

  /**
   * Get all commands in a specific category
   *
   * @param category Command category
   * @returns Array of command definitions
   */
  getCommandsByCategory(category: CommandCategory): SharedCommand[] {
    return Array.from(this.commands.values()).filter((cmd) => cmd.category === category);
  }

  /**
   * List all registered commands
   *
   * @returns All registered command definitions
   */
  getAllCommands(): SharedCommand[] {
    return Array.from(this.commands.values());
  }

  /**
   * Check if a command is registered
   *
   * @param id Command identifier
   * @returns True if command exists
   */
  hasCommand(id: string): boolean {
    return this.commands.has(id);
  }

  /**
   * Get the number of registered commands
   *
   * @returns Command count
   */
  getCommandCount(): number {
    return this.commands.size;
  }

  /**
   * Clear all registered commands
   *
   * @deprecated Use a fresh registry instance instead of clearing state
   */
  clear(): void {
    this.commands.clear();
  }

  /**
   * Remove a single command from the registry.
   *
   * Intended primarily for test teardown so test-only commands do not
   * persist in the global registry across tests. Returns true if a command
   * was removed; false if the id was not registered.
   *
   * @internal Test-only; deliberately omitted from the CommandRegistry
   * interface so it does not form part of the supported public API.
   */
  unregisterCommand(id: string): boolean {
    return this.commands.delete(id);
  }
}

/**
 * Factory function to create a new command registry
 *
 * @returns New command registry instance
 */
export function createSharedCommandRegistry(): SharedCommandRegistry {
  return new SharedCommandRegistry();
}

/**
 * Default command registry instance
 *
 * @deprecated Use createSharedCommandRegistry() and dependency injection instead
 */
export const _sharedCommandRegistry = createSharedCommandRegistry();

/**
 * Default command registry instance (non-underscore version).
 * The underscore-prefixed _sharedCommandRegistry is the internal instance;
 * this export provides the public name for callers.
 */
export const sharedCommandRegistry = _sharedCommandRegistry;
