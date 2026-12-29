/**
 * DI Container Types
 *
 * Defines the service map (AppServices) and factory types for the typed
 * DI container. All imports are type-only — this module has zero runtime cost.
 *
 * Design decision: AppServices uses an interface with keyof for compile-time
 * type safety on container.get()/register(). Domain code never sees this
 * interface — it only sees the individual service interfaces via typed deps.
 *
 * @see mt#761 spec, "Container design" section
 */

import type { BasePersistenceProvider } from "../persistence/types";
import type { SessionProviderInterface } from "../session/types";
import type { SessionDeps } from "../session/session-service";
import type { GitServiceInterface } from "../git/types";
import type { TaskServiceInterface } from "../tasks/taskService";
import type { WorkspaceUtilsInterface } from "../workspace";
import type { TaskGraphService } from "../tasks/task-graph-service";
import type { TaskRoutingService } from "../tasks/task-routing-service";
import type { ClientCapabilityRegistry } from "../client-capabilities";

/**
 * The complete set of services managed by the DI container.
 *
 * Each key maps to a typed service interface. Composition roots register
 * factories for these services; domain code receives them via typed deps
 * interfaces (SessionDeps, StartSessionDependencies, etc.) — never via
 * the container directly.
 */
export interface AppServices {
  /** Persistence provider — async init (DB connection). Resolved first. */
  persistence: BasePersistenceProvider;

  /** Session provider — depends on persistence. */
  sessionProvider: SessionProviderInterface;

  /** Pre-wired session deps bundle — depends on sessionProvider + other services. */
  sessionDeps: SessionDeps;

  /** Git operations service. */
  gitService: GitServiceInterface;

  /** Task CRUD and query service. */
  taskService: TaskServiceInterface;

  /** Workspace detection and path utilities. */
  workspaceUtils: WorkspaceUtilsInterface;

  /** Task dependency graph operations (SQL-backed). */
  taskGraphService: TaskGraphService;

  /** Task routing and availability scoring. */
  taskRoutingService: TaskRoutingService;

  /**
   * Caller-agnostic fallback for client capabilities. In practice this stays at
   * the no-op default: real host capabilities reach the Ask router per REQUEST,
   * as `CommandExecutionContext.callerCapabilities`, not through this key.
   *
   * mt#4451: this doc previously called the MCP composition root's override
   * "per-connection-aware", and the MCP root did replace this key with it. It
   * was not per-connection — it answered for every registered connection at
   * once, which under ADR-038's shared daemon meant one client's capabilities
   * decided routing for asks filed by all the others. That override is gone;
   * anything reading this key now gets a caller-agnostic answer, which is the
   * safe one for a caller whose connection cannot be resolved.
   */
  clientCapabilityRegistry: ClientCapabilityRegistry;
}

/** A service key — one of the keys of AppServices. */
export type ServiceKey = keyof AppServices;

/**
 * Factory function that creates a service instance.
 * May be sync or async — the container handles both uniformly via Promise.resolve().
 * The factory receives the container so it can resolve dependencies.
 */
export type ServiceFactory<T> = (container: AppContainerInterface) => T | Promise<T>;

/**
 * Options for service registration.
 */
export interface RegisterOptions<T> {
  /** Called during container.close() to clean up resources (e.g., close DB connections). */
  dispose?: (instance: T) => Promise<void>;
}

/**
 * The public container interface.
 * Used in composition roots — domain code never sees this.
 */
export interface AppContainerInterface {
  /** Register a factory for a service key. Returns `this` for chaining. */
  register<K extends ServiceKey>(
    key: K,
    factory: ServiceFactory<AppServices[K]>,
    options?: RegisterOptions<AppServices[K]>
  ): this;

  /** Directly set a service instance (for tests or pre-resolved values). Returns `this` for chaining. */
  set<K extends ServiceKey>(key: K, instance: AppServices[K]): this;

  /** Get a resolved service instance. Throws if not available. */
  get<K extends ServiceKey>(key: K): AppServices[K];

  /** Inspect a ready service without retrying a failed factory. Absent or deferred keys yield undefined. */
  getResolved?<K extends ServiceKey>(key: K): AppServices[K] | undefined;

  /** Check if a service has been resolved (set or initialized). */
  has<K extends ServiceKey>(key: K): boolean;

  /**
   * Initialize all registered factories in registration order.
   * Each factory may call container.get() to access previously resolved services.
   * Skips services already set via set().
   * Async factories are awaited.
   */
  initialize(): Promise<void>;

  /**
   * Dispose all services with registered disposers, then clear all instances.
   * Called during application shutdown (e.g., CLI exit, MCP server stop).
   */
  close(): Promise<void>;

  /**
   * Run `listener` each time `key` recovers from a degraded boot: a background
   * retry replaced its substitute with a real instance and the keys registered
   * after it were rebuilt. For code outside the container that captured the
   * degraded value once. Returns an unsubscribe function. Optional: a test
   * double without it simply never reports recovery.
   */
  onRecovered?(key: ServiceKey, listener: () => void | Promise<void>): () => void;
  /** True while `key` is live but its dependents are still being rebuilt (mt#5325). */
  isRecovering?(key: ServiceKey): boolean;
}
