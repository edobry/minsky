/**
 * Shared Command Integration for MCP
 *
 * This module provides utilities for automatically registering shared commands
 * with the MCP command mapper, eliminating the need for manual command duplication.
 */

import type { CommandMapper } from "../../mcp/command-mapper";
import type { DiscoveryScope } from "../../mcp/discovery-catalog";
import {
  isPublicReviewCommand,
  publicReviewFailure,
  readPublicReviewInput,
} from "../../mcp/public-review-input";
import type { ToolProgressReporter } from "../../mcp/server";
import type { ClientCapabilityRegistry } from "@minsky/domain/client-capabilities";
import {
  sharedCommandRegistry,
  CommandCategory,
  pickAdapterBehaviorFlags,
  type CommandExecutionContext,
  type CommandParameterMap,
} from "../shared/command-registry";
import { log } from "@minsky/shared/logger";
import { redact } from "../../utils/redaction";
import { boundWireResult } from "./bound-wire-result";
import { z } from "zod";
import { guardProjectSetup } from "@minsky/domain/configuration/guard";
import { getErrorMessage } from "@minsky/domain/errors/index";
import { formatZodError } from "@minsky/domain/schemas/validation-utils";
import type { StrikeTracker } from "@minsky/domain/ask/strike-tracker";
import { normalizeErrorSignature } from "@minsky/domain/ask/strike-tracker";
import type { AskRepository } from "@minsky/domain/ask/repository";

/**
 * Build the safe-to-log form of a command execution context: strips the DI
 * container (holds the full container graph — expensive to serialize and
 * produces `[Circular]`-laden output) and redacts any remaining sensitive
 * keys via {@link redact}. Pure — asserted directly by return value
 * (mt#3629 / mt#3565 §Reframe), so the redaction CONTRACT no longer needs a
 * logger spy to verify.
 */
/** principal.compose lastMessages can hold unverified assistant prose — never log it verbatim (mt#7031). */
function parametersForExecutionLog(
  commandId: string,
  parameters: Record<string, unknown>
): Record<string, unknown> {
  if (commandId !== "principal.compose") return parameters;
  const lastMessages = parameters["lastMessages"];
  if (typeof lastMessages !== "string") return parameters;
  return {
    ...parameters,
    lastMessages: `[omitted ${lastMessages.length} chars]`,
  };
}

export function buildSafeDebugContext(context: CommandExecutionContext): Record<string, unknown> {
  // The capability registry holds the caller's server. Keep it and the catalog callback
  // on the live request only, outside the object passed to redaction and logging.
  const {
    container: _container,
    callerCapabilities: _callerCapabilities,
    getMcpCatalog: _catalog,
    ...safeCtx
  } = context;
  return redact(safeCtx) as Record<string, unknown>;
}

/**
 * Test whether a Zod schema accepts boolean values.
 *
 * Used to gate the MCP bridge's `params.json = true` override so it only
 * fires on commands whose `json` parameter is a formatting flag, not a
 * non-formatting parameter that happens to be named `json` (e.g., a JSON
 * payload string).
 *
 * safeParse is preferred over `instanceof z.ZodBoolean` because it:
 *   - Accepts wrapped schemas: `z.boolean().optional()`, `z.boolean().default(false)`, `z.preprocess(...)` wrapping a boolean.
 *   - Is immune to duplicate-zod-instance identity issues that can arise from monorepo / pnpm dedupe.
 */
function isBooleanCompatibleSchema(schema: z.ZodType): boolean {
  return schema.safeParse(true).success && schema.safeParse(false).success;
}

/**
 * Parameter names a command declares as `mcpHidden` (mt#4579).
 *
 * `mcpHidden` marks a parameter the SERVER injects and overwrites — today only
 * `callerActorId` (ADR-006 identity, mt#4408). Advertising such a parameter in
 * `tools/list` tells a caller it may pass a value that is in fact discarded.
 *
 * Read here because this is the last point that still holds the
 * `CommandParameterMap`: `convertParametersToZodSchema` below returns a
 * `z.ZodType`, and the flag does not survive that conversion.
 *
 * The keys are NOT removed from the schema — see `omitAdvertisedParams` in
 * `command-mapper.ts` for why removing them there would break the injection
 * this flag exists to conceal.
 */
export function collectMcpHiddenParamKeys(parameters: CommandParameterMap): string[] {
  if (!parameters) return [];
  return Object.entries(parameters)
    .filter(([, param]) => param?.mcpHidden === true)
    .map(([key]) => key);
}

/**
 * The texts of a command's parameters. Read here, like the hidden keys above,
 * because they do not survive the conversion to a Zod schema (mt#6191).
 */
export function collectParamDescriptions(parameters: CommandParameterMap): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parameters ?? {}).flatMap(([key, param]) =>
      param?.description ? [[key, param.description]] : []
    )
  );
}

/**
 * The shared commands whose parameter texts the claude.ai connector gets too
 * (mt#6191): the asks and the task edit, where a caller has to know what a field
 * means. The two `tasks.spec.*` edit tools set their texts with `.describe()`.
 */
const CONNECTOR_TEXT_COMMANDS: ReadonlySet<string> = new Set([
  "asks.create",
  "asks.respond",
  "tasks.edit",
]);

/**
 * Convert shared command parameters to a Zod schema that MCP can use
 */
export function convertParametersToZodSchema(
  parameters: CommandParameterMap
): z.ZodObject<Record<string, z.ZodType>> {
  // If no parameters, return empty object schema
  if (!parameters || Object.keys(parameters).length === 0) {
    return z.strictObject({});
  }

  const shape: Record<string, z.ZodType> = {};

  for (const [key, param] of Object.entries(parameters)) {
    // Skip the json parameter in MCP context since MCP always returns JSON
    if (key === "json") {
      continue;
    }

    let schema = param.schema;

    // Make optional if not required.
    // Use z.optional(schema) (functional form) rather than schema.optional() so
    // this is immune to:
    //   (a) plain-object schemas that don't have the .optional() method, and
    //   (b) duplicate-zod-instance issues (monorepo / pnpm dedupe) where the
    //       schema's prototype chain doesn't match the local z.ZodType class.
    if (!param.required) {
      schema = z.optional(schema as z.ZodTypeAny);
    }

    // Add default value if present.
    // Guard with a typeof check for the same reasons as above.
    if (param.defaultValue !== undefined) {
      const schemaAny = schema as z.ZodTypeAny;
      if (typeof schemaAny.default === "function") {
        schema = schemaAny.default(param.defaultValue);
      }
    }

    shape[key] = schema;
  }

  // mt#2778: strictObject, not object — declaration hygiene matching the
  // runtime undeclared-key rejection in command-mapper.ts. Note the emitted
  // JSON Schema is unchanged (Zod 4 emits `additionalProperties: false` for
  // plain strip-mode objects too); the strict marker matters if anything ever
  // parses args with this schema directly.
  const zodSchema = z.strictObject(shape);

  log.debug("Converting parameters to Zod schema", {
    parameterCount: Object.keys(parameters).length,
    parameterKeys: Object.keys(parameters),
    shapeKeys: Object.keys(shape),
    zodSchemaType:
      "_zod" in zodSchema ? (zodSchema._zod as { def?: { type?: string } }).def?.type : undefined,
  });

  return zodSchema;
}

/**
 * Convert MCP args to the format expected by shared commands
 *
 * mt#2705: the omitted-value branch consults the parameter's Zod schema
 * FIRST via `schema.safeParse(undefined)`, so a schema-embedded
 * `.default(...)` is authoritative. Previously only the sibling
 * `defaultValue` field (below) was ever consulted here, silently leaving a
 * `.default(...)`-only parameter `undefined` at runtime — see
 * `normalizeCliParameters` in `parameter-mapper.ts` for the CLI-side mirror
 * of the same gap.
 *
 * This also closes the MCP-only "required is unenforced" gap (mt#3144):
 * `src/mcp/server.ts`'s CallTool handler passes `request.params.arguments` to
 * `tool.handler(...)` with no schema validation. `src/mcp/command-mapper.ts`
 * checks the parameter names (`enforceDeclaredParams`, mt#2778) and converts a
 * boolean sent as text (mt#6139); for shared commands it leaves every other
 * value check to this function. So a `required: true` parameter
 * previously reached `execute()` as `undefined` when omitted and crashed on
 * first dereference with an unhelpful raw error (the memory.create
 * incident: `content: z.string()`, `required: true`, no defensive guard,
 * threw `undefined is not an object (evaluating '$.trimStart')`). The
 * `paramDef.required` check below rejects it here instead, naming the field
 * — mirroring the CLI path's pre-existing, unchanged
 * `Required parameter '<name>' is missing` behavior
 * (`normalizeCliParameters`, parameter-mapper.ts:311).
 */
function convertMcpArgsToParameters(
  args: Record<string, unknown>,
  parameterDefs: CommandParameterMap
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, paramDef] of Object.entries(parameterDefs)) {
    const value = args[key];

    if (value !== undefined) {
      // mt#3155: validate the PROVIDED value against its declared schema and
      // assign the PARSE OUTPUT, so Zod coercions/transforms apply — mirroring
      // `normalizeCliParameters` (parameter-mapper.ts), which has always done
      // this on the CLI side. Apart from boolean text (mt#6139), nothing
      // upstream checks a shared command's values: the CallTool handler is registered
      // via the low-level `setRequestHandler(CallToolRequestSchema, ...)`,
      // which checks only the JSON-RPC envelope, and the per-tool
      // `inputSchema` is merely ADVERTISED in `tools/list` — which harness
      // clients demonstrably do not enforce (mt#2737). So this is the single
      // point where a wrong-typed provided value of a shared command can be
      // rejected before `execute()` runs.
      const providedSchema = paramDef.schema as z.ZodTypeAny | undefined;

      // Plain-object (non-Zod) legacy schemas have no `.parse()` — pass them
      // through unvalidated, matching `convertParametersToZodSchema`'s
      // existing tolerance for commands registered with `{ type: "string" }`.
      if (typeof providedSchema?.parse !== "function") {
        result[key] = value;
        continue;
      }

      try {
        result[key] = providedSchema.parse(value);
      } catch (error) {
        // Same message shape as the CLI path so both boundaries report a
        // wrong-typed value identically, naming the offending parameter.
        const detail =
          error instanceof z.ZodError ? formatZodError(error, key) : getErrorMessage(error);

        // Emergency rollback, mirroring the sibling key-set gate's
        // MINSKY_MCP_ALLOW_UNKNOWN_PARAMS (mt#2778) at this same boundary.
        // This gate tightens EVERY MCP tool call at once, so a single
        // over-strict declared schema could break callers fleet-wide; the
        // hatch restores pre-mt#3155 passthrough without a revert + redeploy.
        // The offending VALUE is deliberately not logged — only the parameter
        // name and the Zod message, which describes types rather than content.
        if (process.env.MINSKY_MCP_ALLOW_INVALID_PARAM_VALUES === "1") {
          log.warn("mcp.invalid_param_value_allowed", {
            event: "mcp.invalid_param_value_allowed",
            parameter: key,
            detail,
          });
          result[key] = value;
          continue;
        }

        // Message matches the CLI path's exactly (`normalizeCliParameters`) so
        // both boundaries report a wrong-typed value identically. The
        // MINSKY_MCP_ALLOW_INVALID_PARAM_VALUES hatch is deliberately NOT named
        // here (PR #2261 R1): it is an OPERATOR action on the server process —
        // an MCP client cannot set a server env var, so telling callers how to
        // disable a validation gate is guidance they can neither act on nor
        // should follow. It is documented for operators in
        // `docs/architecture/interface-agnostic-commands.md` instead.
        throw new Error(`Invalid value for parameter '${key}': ${detail}`);
      }
      continue;
    }

    // Omitted value: try to materialize a Zod-level default first.
    const schema = paramDef.schema as z.ZodTypeAny | undefined;
    const parsed =
      typeof schema?.safeParse === "function" ? schema.safeParse(undefined) : undefined;

    if (parsed?.success && parsed.data !== undefined) {
      // Zod-level `.default(...)` materialized from `undefined`.
      result[key] = parsed.data;
      continue;
    }

    if (paramDef.defaultValue !== undefined) {
      // Sibling `defaultValue` field (legacy convention, or a schema with no
      // Zod-level default). Applied regardless of `required` to preserve
      // pre-mt#2705 behavior for that (unusual) combination.
      result[key] = paramDef.defaultValue;
      continue;
    }

    if (paramDef.required) {
      const issues =
        parsed && !parsed.success
          ? parsed.error.issues.map((i) => i.message).join("; ")
          : undefined;
      throw new Error(`Required parameter '${key}' is missing${issues ? `: ${issues}` : ""}`);
    }
    // Genuinely optional, no default of any kind — leave omitted so the
    // handler sees `undefined`, matching prior behavior.
  }

  return result;
}

/**
 * Configuration for MCP shared command registration
 */
export interface McpSharedCommandConfig {
  /** Optional trusted request filter for discovery. It cannot grant access at invocation. */
  discoveryScope?: DiscoveryScope;
  /** Command execution diagnostics, including failures and notification results. */
  executionLog?: Pick<typeof log, "debug" | "error" | "warn">;
  /** Array of command categories to register */
  categories: CommandCategory[];
  /** Command-specific overrides */
  commandOverrides?: Record<
    string,
    {
      /** Override command description */
      description?: string;
      /** Optional MCP-only projection. Existing clients get the original result by default. */
      modelView?: {
        description: string;
        project: (result: unknown, params: Record<string, unknown>) => unknown;
      };
      /** Override command spec */
      spec?: string;
      /** Hide command from MCP */
      hidden?: boolean;
      /**
       * Per-argument defaults applied at the MCP layer only (mt#1786).
       *
       * Merged into the caller's args before parameter conversion: any key in
       * `argDefaults` whose value the caller did not provide is filled in from
       * here. Explicit caller values always win. This is how MCP-only defaults
       * are expressed without changing the underlying shared command's CLI
       * behavior (which doesn't read this field).
       *
       * Each entry may be either:
       *
       * - **A literal value** — applied unconditionally when the caller omits
       *   the key.
       * - **A function** `(args) => unknown | undefined` — invoked with the
       *   caller's args. Returning a value applies it as the default; returning
       *   `undefined` skips the default entirely. This lets a default react to
       *   OTHER caller args (PR R2): e.g., `tasks.list` skips the `limit: 50`
       *   default when the caller passes `all: true`, so the full-history view
       *   is not capped.
       *
       * **Registration-time validation (PR R1):**
       * - Unknown parameter keys throw with a list of known keys.
       * - **Literal values** are `safeParse`-validated against the parameter's
       *   Zod schema at registration. A misconfigured override (e.g.,
       *   `{ limit: "50" }` where the schema requires `z.number()`) throws at
       *   startup, before any tool call runs.
       * - **Function values** are validated probe-style: the function is
       *   invoked with `{}` and (when applicable) `{ all: true }` so the
       *   common branches return values that match the schema. A function that
       *   returns the wrong type on the empty-args branch will fail at
       *   registration. Functions whose behavior depends on yet-unmodeled args
       *   may return unvalidated values at runtime — document the conditional
       *   in the override and add tests at the override's call site.
       * - Plain-object (non-Zod) schemas fall through unchecked, matching
       *   `convertParametersToZodSchema`'s tolerance for legacy definitions.
       *
       * Used by `tasks.list` to default `limit: 50` so a default MCP call
       * returns a digestible result instead of the full active-task list.
       */
      argDefaults?: Record<
        string,
        unknown | ((args: Record<string, unknown>) => unknown | undefined)
      >;
    }
  >;
  /** Whether to enable debug logging */
  debug?: boolean;
  /** DI container — passed from MCP startup, avoids getAppContainer() Service Locator */
  container?: import("@minsky/domain/composition/types").AppContainerInterface;
  /**
   * Optional 2-strikes tracker (mt#1464).
   * When provided, every MCP tool error increments the counter; a 2nd identical
   * error on the same (taskId, toolName) pair fires a `stuck.unblock` Ask.
   */
  strikeTracker?: StrikeTracker;
  /**
   * Return a tracker isolated to the current trusted caller, if one is bound.
   * Public review packets have no task or workspace identity. Never send their
   * successes or failures to the shared tracker, even under an "unknown" key.
   */
  publicReviewStrikes?: () => StrikeTracker | undefined;
  /**
   * Optional Ask repository for emitting `stuck.unblock` Asks on strike-2.
   * Failures are best-effort — they never block the command error path.
   */
  askRepository?: AskRepository;
  /**
   * Injectable sink for the sanitized-execution-context debug lines,
   * defaulting to the shared logger (mt#3629). Tests inject a collector
   * here instead of spying on `log.debug` to verify the wiring: that the
   * bridge actually forwards {@link buildSafeDebugContext}'s output.
   */
  debugContextLog?: (message: string, meta: { context: Record<string, unknown> }) => void;
  /**
   * Sink for the record that a boolean sent as text was converted, defaulting
   * to the shared logger (mt#5783). Carries the parameter name, never the value.
   */
  booleanTextLog?: (message: string, meta: { event: string; parameter: string }) => void;
  /**
   * Registry to read commands from, defaulting to the process-wide
   * `sharedCommandRegistry` (mt#3993). Production never passes this; it exists
   * so a test can exercise the full registration chain against an ISOLATED
   * registry instead of clearing and restoring the singleton, which is
   * cross-file interference dressed up as setup. Mirrors the `targetRegistry`
   * seam `provenance.ts` and `unasked-direction.ts` already use on the write
   * side.
   */
  registry?: Pick<typeof sharedCommandRegistry, "getCommandsByCategory">;
}

/** Classifier version tag for 2-strikes `stuck.unblock` Asks (mt#1464). */
const STRIKES_CLASSIFIER_VERSION = "v1.0.0";

/**
 * Serialize one attempt payload into a JSON-safe object.
 *
 * Error instances serialize to `{}` by default because their properties
 * are non-enumerable. This helper extracts `name`, `code`, and `message`
 * explicitly so the Ask metadata round-trips cleanly via
 * JSON.parse(JSON.stringify(...)) and does not leak raw Error objects.
 *
 * `stack` is intentionally omitted: stack traces can expose file paths,
 * internal hostnames, env details, and (in some Error subclasses) wrapped
 * tokens — a security risk for Ask metadata that may be persisted or
 * transmitted externally.
 */
function serializeAttempt(payload: unknown): unknown {
  if (payload instanceof Error) {
    const err = payload as Error & { code?: unknown };
    return {
      name: err.name,
      code: err.code !== undefined ? err.code : undefined,
      message: err.message,
      // stack omitted: security — can leak file paths, hostnames, and tokens
    };
  }
  // Primitives: coerce to string so metadata is JSON-safe.
  if (payload === null || typeof payload !== "object") {
    return String(payload);
  }
  // Plain objects (non-Error throws): whitelist only `{name, code, message}`.
  // Other fields may carry stack frames, request/response bodies, headers,
  // tokens, file paths, or env details — we drop everything outside the
  // whitelist to prevent leakage when metadata is persisted or routed externally.
  const obj = payload as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof obj.name === "string") safe.name = obj.name;
  if (obj.code !== undefined && (typeof obj.code === "string" || typeof obj.code === "number")) {
    safe.code = obj.code;
  }
  if (typeof obj.message === "string") safe.message = obj.message;
  return safe;
}

/**
 * Best-effort emission of a `stuck.unblock` Ask on the 2nd identical MCP error.
 *
 * Called from the MCP command error path when `count === 2`. Failures are
 * caught by the caller — this function must never throw.
 */
async function emitStuckUnblockAsk(params: {
  askRepository: AskRepository;
  taskId: string | undefined;
  sessionId: string | undefined;
  toolName: string;
  attempts: unknown[];
}): Promise<void> {
  const { askRepository, taskId, sessionId, toolName, attempts } = params;
  // Build a valid AgentId per ADR-006: {kind}:{scope}:{id}
  const requestor = sessionId
    ? `minsky.mcp:session:${sessionId}`
    : taskId
      ? `minsky.mcp:task:${taskId}`
      : "minsky.mcp:unknown:unknown";
  // Serialize attempts before storing: Error instances serialize to {} by
  // default (non-enumerable properties). serializeAttempt extracts only
  // {name, code, message} so metadata round-trips via JSON; stack is
  // intentionally omitted for security (file paths, env, wrapped tokens),
  // and non-Error payloads are whitelisted to the same fields.
  const serializedAttempts = attempts.map(serializeAttempt);
  await askRepository.create({
    kind: "stuck.unblock",
    classifierVersion: STRIKES_CLASSIFIER_VERSION,
    requestor,
    parentTaskId: taskId,
    parentSessionId: sessionId,
    title: `MCP tool ${toolName} failed twice with same error`,
    question: `The MCP tool "${toolName}" has produced the same error signature twice in a row. Prior attempts are in metadata.`,
    metadata: { priorAttempts: serializedAttempts },
  });
}

/**
 * Register shared commands with MCP using the bridge
 */
export function registerSharedCommandsWithMcp(
  commandMapper: CommandMapper,
  config: McpSharedCommandConfig
): void {
  log.debug("Registering shared commands with MCP", {
    categories: config.categories,
    overrides: config.commandOverrides ? Object.keys(config.commandOverrides) : [],
  });

  // Register commands for each category
  const registry = config.registry ?? sharedCommandRegistry;
  const executionLog = config.executionLog ?? log;
  config.categories.forEach((category) => {
    const commands = registry.getCommandsByCategory(category);

    commands.forEach((command) => {
      const overrides = config.commandOverrides?.[command.id];
      const review = isPublicReviewCommand(command.id);

      // Skip hidden commands
      if (overrides?.hidden) {
        return;
      }

      const description = overrides?.description || command.description;

      // Registration-time validation of argDefaults (mt#1786 PR R1 + R2).
      // argDefaults are merged into caller args AFTER the MCP framework's
      // Zod-validation step on inbound args, which means a misconfigured
      // override (e.g., a string where the schema requires a number) would
      // otherwise reach command.execute() unvalidated. Since argDefaults are
      // statically declared at startup, validating each value against its
      // parameter's schema here makes the misconfiguration a fail-fast
      // registration error rather than a runtime hazard.
      //
      // For function-form defaults (PR R2): we probe-call the function with
      // both `{}` and `{ all: true }` (the most common conditional pivot)
      // and validate any non-undefined return value. This catches the common
      // misconfiguration where the function returns a wrong-type value on
      // its empty-args branch.
      if (overrides?.argDefaults) {
        const probeInputs: Record<string, unknown>[] = [{}, { all: true }];
        for (const [key, valueOrFn] of Object.entries(overrides.argDefaults)) {
          const paramDef = command.parameters?.[key];
          if (!paramDef) {
            const known = Object.keys(command.parameters ?? {}).join(", ") || "(none)";
            throw new Error(
              `[MCP] argDefaults misconfigured for "${command.id}": ` +
                `unknown parameter "${key}". Known parameters: ${known}.`
            );
          }
          const schema = paramDef.schema as z.ZodTypeAny;
          if (typeof schema?.safeParse !== "function") {
            // Non-Zod (plain-object) schemas fall through unchecked; this
            // mirrors convertParametersToZodSchema's tolerance for legacy
            // command definitions and is intentional (no schema to validate
            // against). The plain-object schema regression guard test
            // covers this code path.
            continue;
          }

          const validateValue = (value: unknown, label: string): void => {
            const result = schema.safeParse(value);
            if (!result.success) {
              const issues = result.error.issues
                .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
                .join("; ");
              throw new Error(
                `[MCP] argDefaults misconfigured for "${command.id}.${key}"${label}: ` +
                  `value ${JSON.stringify(value)} does not satisfy parameter schema. ` +
                  `Issues: ${issues}`
              );
            }
          };

          if (typeof valueOrFn === "function") {
            // Function-form default — probe-call with common inputs.
            const fn = valueOrFn as (args: Record<string, unknown>) => unknown | undefined;
            for (const probe of probeInputs) {
              let probed: unknown;
              try {
                probed = fn(probe);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new Error(
                  `[MCP] argDefaults function for "${command.id}.${key}" threw when probed with ${JSON.stringify(probe)}: ${msg}`
                );
              }
              // undefined means "no default for this branch" — skip validation.
              if (probed !== undefined) {
                validateValue(probed, ` (probe input ${JSON.stringify(probe)})`);
              }
            }
          } else {
            validateValue(valueOrFn, "");
          }
        }
      }

      log.debug(`Registering command ${command.id} with MCP`, {
        category,
        description,
      });

      // Register command with MCP using the command mapper
      // Convert shared command parameters to MCP-compatible format
      const modelView = overrides?.modelView;
      if (modelView && command.parameters?.modelView) {
        throw new Error(`MCP modelView would shadow a parameter of ${command.id}`);
      }
      const mcpParameters = modelView
        ? {
            ...command.parameters,
            modelView: { schema: z.boolean(), description: modelView.description, required: false },
          }
        : command.parameters;
      const mcpSchema = convertParametersToZodSchema(mcpParameters);
      commandMapper.addCommand({
        name: command.id,
        description,
        parameters: mcpSchema,
        // Whatever the MCP schema leaves out is still read by the handler, so
        // the mapper needs it to convert boolean text (mt#6139).
        unadvertisedParamSchemas: Object.fromEntries(
          Object.entries(command.parameters ?? {})
            .filter(([key]) => !(key in mcpSchema.shape))
            .map(([key, param]) => [key, param.schema])
        ),
        // Advertising-only omission (mt#4579). The schema above stays FULL so
        // `declaredParamKeys` keeps accepting the server's injected value.
        mcpHiddenParamKeys: collectMcpHiddenParamKeys(command.parameters),
        paramDescriptions: collectParamDescriptions(mcpParameters),
        connectorGetsParamTexts: CONNECTOR_TEXT_COMMANDS.has(command.id),
        // This handler refuses a wrong value itself, with the CLI's message.
        validatesParamValues: true,
        booleanTextLog: config.booleanTextLog,
        // Behavior flags travel as a set, never field-by-field (mt#3989).
        // This literal used to name `mutating` alone, so `readsPresence` —
        // declared at the tool and consumed by the server — never arrived, and
        // the presence-read exemption it exists to trigger was inert on every
        // shared command. See `pickAdapterBehaviorFlags`.
        ...pickAdapterBehaviorFlags(command),
        handler: async (
          args: Record<string, unknown>,
          _projectContext,
          progress?: ToolProgressReporter,
          callerCapabilities?: ClientCapabilityRegistry,
          callSignal?: AbortSignal
        ) => {
          const startTime = Date.now();
          // Never use a rejected extra selector as a task or workspace identity.
          const attribution = review ? undefined : args;
          let strikeTracker: StrikeTracker | undefined;
          let validating = true;
          try {
            // Capture once before the first await so a later call cannot redirect accounting.
            strikeTracker = review ? config.publicReviewStrikes?.() : config.strikeTracker;
            if (review) callSignal?.throwIfAborted();
            // The shared handler can also be called without CommandMapper. Enforce
            // the original packet here before redaction, defaults or coercion.
            const packet = review
              ? readPublicReviewInput(
                  args,
                  (key, value) => command.parameters[key]?.schema.parse(value) === value
                )
              : undefined;
            executionLog.debug(
              `[MCP] Starting command execution: ${command.id}`,
              review ? {} : { args: redact(args) }
            );
            // Create execution context for shared command.
            // MCP is a structured-data interface — always use JSON format so
            // commands' formatResult() returns structured data, not human-
            // readable text that discards the underlying payload.
            const context: CommandExecutionContext = {
              interface: "mcp",
              debug: !review && (args?.debug === true || args?.debug === "true"),
              format: "json",
              container: config.container,
              // mt#2677: threaded only when the calling client requested
              // progress notifications for this request (see
              // src/mcp/server.ts's buildProgressReporter — undefined
              // otherwise, so poll loops' `context.onProgress?.(...)` calls
              // are unconditionally safe no-ops when absent).
              onProgress: progress,
              // mt#4451: capabilities of the connection that made THIS call.
              // Undefined on every non-MCP interface, and consumers treat
              // undefined as "no elicitation" rather than reaching for a
              // process-wide view — see the field's docblock on
              // CommandExecutionContext.
              callerCapabilities,
              callSignal,
              getMcpCatalog: () => commandMapper.getDiscoveryCatalog(config.discoveryScope),
            };
            // Omit `container` from debug logs: it holds the full DI container,
            // which is expensive to walk and produces huge [Circular]-laden output.
            // buildSafeDebugContext is the pure core (mt#3629); this shell only
            // forwards its output to the injectable sink below.
            const safeDebugContext = review
              ? { interface: context.interface, format: context.format }
              : buildSafeDebugContext(context);
            const debugContextLog =
              config.debugContextLog ??
              ((message: string, meta: { context: Record<string, unknown> }) =>
                executionLog.debug(message, meta));
            debugContextLog(`[MCP] Created execution context: ${command.id}`, {
              context: safeDebugContext,
            });

            // Convert MCP args to expected parameter format.
            //
            // Apply MCP-only argDefaults (mt#1786 PR R1 + R2) BEFORE conversion:
            // each key from the override's argDefaults is filled in only when
            // the caller omitted it. Explicit caller values always win. This
            // lets the MCP adapter shape default behavior (e.g., default
            // `tasks.list` to `limit: 50`) without affecting CLI defaults
            // defined on the underlying shared command.
            //
            // Function-form defaults (PR R2): when the entry is a function,
            // call it with the caller's args. Returning `undefined` skips the
            // default for that branch — used by `tasks.list` to skip the
            // `limit: 50` default when `all: true` is set so the full-history
            // view is uncapped.
            // A copy, because defaults are filled in below. The mapper has
            // already converted boolean text (mt#6139).
            const filteredArgs: Record<string, unknown> = { ...(packet ?? args ?? {}) };
            const argDefaults = review ? undefined : overrides?.argDefaults;
            if (argDefaults) {
              for (const [key, valueOrFn] of Object.entries(argDefaults)) {
                if (filteredArgs[key] !== undefined) continue;
                const resolved =
                  typeof valueOrFn === "function"
                    ? (valueOrFn as (a: Record<string, unknown>) => unknown | undefined)(
                        filteredArgs
                      )
                    : valueOrFn;
                if (resolved !== undefined) {
                  filteredArgs[key] = resolved;
                }
              }
            }
            if (!review) {
              executionLog.debug(`[MCP] Processing args: ${command.id}`, {
                filteredArgs: redact(filteredArgs),
              });
            }

            const parameters: Record<string, unknown> = packet ?? {
              ...convertMcpArgsToParameters(filteredArgs, mcpParameters),
            };
            // A view changes the response alone. Keep it out of validation and execution
            // of the shared command, including the set of parameters it observes.
            const project =
              modelView && parameters.modelView === true ? modelView.project : undefined;
            if (modelView) delete parameters.modelView;
            // Force json=true so commands that gate on params.json (rather
            // than ctx.format) return structured data to MCP callers. The
            // `json` parameter is stripped from the MCP-facing schema, so
            // clients never set it — we set it here for the bridge.
            //
            // Only override when the parameter's schema accepts boolean values,
            // so a command that happens to name a non-formatting parameter
            // `json` (e.g., a JSON payload string) is not silently mutated.
            // Probe with safeParse(true) && safeParse(false) rather than
            // `instanceof z.ZodBoolean` so wrapped schemas like
            // `z.boolean().optional()` or `z.boolean().default(false)` are
            // also matched, and the check is immune to duplicate-zod-instance
            // identity issues (monorepo/pnpm dedupe).
            const jsonParamDef = command.parameters?.json;
            if (!review && jsonParamDef && isBooleanCompatibleSchema(jsonParamDef.schema)) {
              parameters.json = true;
            }
            if (!review) {
              executionLog.debug(`[MCP] Converted parameters: ${command.id}`, {
                parameters: redact(parametersForExecutionLog(command.id, parameters)),
              });
            }

            // Guard: verify the project is initialized before executing non-exempt commands
            if (command.requiresSetup !== false) {
              guardProjectSetup(command.id);
            }

            // ADR-004: validate→execute pipeline
            let validatedCtx: unknown;
            if (command.validate) {
              validatedCtx = await command.validate(parameters, context);
            }

            // Execute the shared command (no timeout - debug actual hang)
            executionLog.debug(`[MCP] About to execute command: ${command.id}`);
            if (!review)
              executionLog.debug(
                `[MCP] Parameters being passed:`,
                redact(parametersForExecutionLog(command.id, parameters))
              );
            // Re-use safeDebugContext (container already stripped, already
            // redacted) for the second log site.
            debugContextLog(`[MCP] Context being passed:`, { context: safeDebugContext });

            if (review) callSignal?.throwIfAborted();
            validating = false;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const result = await command.execute(parameters, context, validatedCtx as any);
            if (review) callSignal?.throwIfAborted();

            const duration = Date.now() - startTime;
            executionLog.debug(`[MCP] Command completed: ${command.id}`, { duration });

            // 2-strikes success path: clear strikes for this (taskId, toolName) pair.
            // MCP commands signal errors exclusively by throwing — there is no { ok: false }
            // non-throw contract here, so a non-throwing return always means success.
            if (strikeTracker) {
              // When args.task is absent, key by sessionId so unrelated sessions
              // hitting the same tool don't share a strike counter. Falling back
              // to "_global" would collapse all task-less commands into one bucket,
              // causing false 2-strikes across sessions. (mt#1464 R2 fix)
              const sessionId =
                typeof attribution?.session === "string" ? attribution.session : undefined;
              const taskId =
                typeof attribution?.task === "string" ? attribution.task : (sessionId ?? "unknown");
              strikeTracker.recordSuccess(taskId, command.id);
            }

            // mt#4418: the ONE place every MCP result passes through, which is
            // why the bound lives here rather than in each command. Drops
            // strings the caller itself just sent (free — it has them) and, only
            // when the payload is genuinely large, caps arrays with mt#2817's
            // loud `{returned, total, truncated}` triple. A small result is
            // returned by the same reference, untouched.
            const wireResult = boundWireResult(result, parameters, command.id);
            return (project ? project(wireResult, parameters) : wireResult) as
              | string
              | Record<string, unknown>;
          } catch (caught) {
            const error = review ? publicReviewFailure(caught, callSignal, validating) : caught;
            const duration = Date.now() - startTime;

            // CRITICAL: Check for undefined reference errors that could indicate missing imports
            const errorMessage = error instanceof Error ? error.message : String(error);
            const isUndefinedReference =
              errorMessage.includes("is not defined") ||
              errorMessage.includes("undefined") ||
              errorMessage.includes("ReferenceError");

            if (isUndefinedReference) {
              executionLog.error(`🚨 CRITICAL: Possible missing import detected in ${command.id}`, {
                error: errorMessage,
                duration,
                suggestion: "Check for missing imports in the command implementation",
              });
            }

            executionLog.error(`[MCP] Command failed: ${command.id}`, {
              error: errorMessage,
              duration,
              isUndefinedReference,
            });

            // 2-strikes error path (mt#1464): record the strike.
            // On strike-2, emit a stuck.unblock Ask — best-effort, never blocks the throw.
            if (strikeTracker) {
              // When args.task is absent, key by sessionId so unrelated sessions
              // hitting the same tool don't share a strike counter. Falling back
              // to "_global" would collapse all task-less commands into one bucket,
              // causing false 2-strikes across sessions. (mt#1464 R2 fix)
              const sessionId =
                typeof attribution?.session === "string" ? attribution.session : undefined;
              const taskId =
                typeof attribution?.task === "string" ? attribution.task : (sessionId ?? "unknown");
              const errorSig = normalizeErrorSignature(error);
              const strikeResult = strikeTracker.recordError(
                { taskId, toolName: command.id, errorSignature: errorSig },
                error
              );

              if (strikeResult.count === 2 && config.askRepository) {
                emitStuckUnblockAsk({
                  askRepository: config.askRepository,
                  taskId: typeof attribution?.task === "string" ? attribution.task : undefined,
                  sessionId,
                  toolName: command.id,
                  attempts: strikeResult.attempts,
                }).catch((emitErr) => {
                  executionLog.warn(
                    review
                      ? "[2-strikes] Public review notification failed"
                      : `[2-strikes] Failed to emit stuck.unblock Ask: ${emitErr}`
                  );
                });
              }
            }

            throw error;
          }
        },
      });
    });
  });
}

/**
 * Register task commands with MCP
 */
export function registerTaskCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.TASKS],
    ...config,
  });
}

/**
 * Register git commands with MCP
 */
export function registerGitCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.GIT],
    ...config,
  });
}

/**
 * Register repo exploration commands with MCP
 */
export function registerRepoCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.REPO],
    ...config,
  });
}

/**
 * Register session commands with MCP
 */
export function registerSessionCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.SESSION],
    ...config,
  });
}

/**
 * Register rules commands with MCP
 */
export function registerRulesCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.RULES],
    ...config,
  });
}

/**
 * Register config commands with MCP
 */
export function registerConfigCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.CONFIG],
    ...config,
  });
}

/**
 * Register init commands with MCP
 */
export function registerInitCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.INIT],
    ...config,
  });
}

/**
 * Register debug commands with MCP
 */
export function registerDebugCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.DEBUG],
    ...config,
  });
}

/**
 * Register tools commands with MCP (includes validate.lint, validate.typecheck, and other TOOLS-category commands)
 */
export function registerToolsCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.TOOLS],
    ...config,
  });
}

/**
 * Register persistence commands with MCP
 */
export function registerPersistenceCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.PERSISTENCE],
    ...config,
  });
}

/**
 * Register repository-scoped changeset commands with MCP (backend-agnostic
 * `changeset.*` family: list/get/info/search).
 */
export function registerChangesetCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.REPO],
    ...config,
  });
}

/**
 * Register MCP management commands with MCP (e.g., mcp.register)
 */
export function registerMcpCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.MCP],
    ...config,
  });
}

/**
 * Register memory commands with MCP
 */
export function registerMemoryCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.MEMORY],
    ...config,
  });
}

/**
 * Register detector commands with MCP (attention-allocation noticer family —
 * `unasked-direction.*` per mt#1543 / Surface 4, `epic-decomposition.audit`
 * per mt#1710 / Shape C, and future System 3* detector surfaces).
 *
 * Follows the MEMORY single-path model — invoked once via the per-category
 * adapter `registerDetectorsTools` in `start-command.ts`; intentionally NOT
 * listed in `registerAllMainCommandsWithMcp`'s category set, pending the
 * mt#1521 source-of-truth resolution.
 */
export function registerDetectorsCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.DETECTORS],
    ...config,
  });
}

/**
 * Register principal-corpus commands with MCP (mt#1930 — `principal_corpus.*`).
 *
 * Follows the MEMORY single-path model — invoked once via the per-category
 * adapter `registerPrincipalCorpusTools` in `start-command.ts`.
 */
export function registerPrincipalCorpusCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.PRINCIPAL_CORPUS],
    ...config,
  });
}

/**
 * Register forge commands with MCP (forge-agnostic CI / check-runs /
 * branch-protection / labels — mt#1957). Follows the per-category function
 * pattern used by every other category bridged through the shared registry.
 *
 * Historical note: `registerAllMainCommandsWithMcp` was deleted in mt#2010 —
 * it had zero production callers (the production path was per-category
 * adapters in `start-command.ts`), and the silent-overwrite hazard it
 * documented (dual registration via Map semantics) is now structurally
 * impossible because `start-command.ts`'s discovery loop bridges each
 * `CommandCategory` exactly once. See ADR-011.
 */
export function registerForgeCommandsWithMcp(
  commandMapper: CommandMapper,
  config: Omit<McpSharedCommandConfig, "categories"> = {}
): void {
  registerSharedCommandsWithMcp(commandMapper, {
    categories: [CommandCategory.FORGE],
    ...config,
  });
}
