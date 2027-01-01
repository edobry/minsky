import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Server, isInitializeRequest, ProtocolError } from "@modelcontextprotocol/server";
import { clientCancelSignal } from "./call-signal";
import { CLOSED_DURING_CALL_MESSAGE, OpenCalls } from "./open-calls";
import type { ServerNotification } from "@modelcontextprotocol/server";
import { log } from "@minsky/shared/logger";
import { createProjectContextFromCwd, type ProjectContext } from "../types/project";
import {
  getErrorMessage,
  getErrorMessageWithCause,
  getLoggableErrorSummary,
} from "@minsky/domain/errors/index";
import type { StalenessDetector } from "./staleness-detector";
import { watchHead, type CompileOnHeadMove } from "./compile-on-head-move";
import { callLimitMs, trackCall } from "./call-limits";
import { ClaimWrites } from "./claim-writes";
import type { RunningCall } from "./restart-wait";
// mt#4938 PR #3615 R2 (CI): a VALUE import here (`createProdStateTouchRefresherForProvider`)
// made this a static edge, so loading `server.ts` — deliberately kept SDK-light for cold-start
// (see the dynamic `await import("../../mcp/server")` in `start-command.ts` and its own
// comment on why) — pulled in this module's own import of `../cockpit/sweepers.ts` (~2900
// lines, many unrelated sweep implementations) eagerly, before `server.start()`. That shifted
// boot timing enough to break `tests/mcp/logger-broken-pipe-exit.test.ts`'s EPIPE-on-closed-
// stdout assertion (CI: `build` and `test-forced-tz`, ~45.6s, `exited` false) — the extra
// synchronous parse/eval work in the child process changed whether the guard's stdout write
// race still landed inside the test's bound. `getProdStateTouchRefresher()` below now loads
// this module the same way `start-command.ts` already does: a dynamic `import()`, kept off
// the static graph. Only the TYPE is imported here (erased at build time, no runtime edge).
import type { ProdStateTouchRefresher } from "./prod-state-boot-refresh";
import { createDiagnosticCapture, type DiagnosticCapture } from "./diagnostic-capture";
import { toClaudeDesktopName, shouldEmitDesktopAliases } from "./tool-name";
import type { Request, Response } from "express";
import { randomUUID } from "crypto";
import { hostname } from "os";
import {
  isConversationGrain,
  resolveAgentIdWithLayer,
  type IdentityFallbackEvent,
} from "@minsky/domain/agent-identity/resolve";
import type { ParsedAgentId } from "@minsky/domain/agent-identity/format";
import { buildDeclaredIdentityKeys } from "@minsky/domain/agent-identity/declared";
import { identityFallbackLogDetail, type IdentityFallbackLogDetail } from "./identity-fallback-log";
import { reportCodexCall, type CodexCallObserver } from "./codex-call-diagnostic";
import {
  injectCaller,
  listedSchema,
  SCOPED_RULE_TOOL_NAMES,
  type ConnectorListing,
  ASK_TOOLS_NEEDING_CALLER,
} from "./connector-caller";
import { layer1ConnectionKeyFor } from "./layer1-connection-key";

/**
 * How many distinct Layer 1 agentIds the identity-fallback reporter remembers
 * before resetting (mt#3986, PR #2877 R1).
 *
 * Sized against the observed fleet rather than a round number: mt#3811 measured
 * this daemon at 1–10 concurrent clients, and each client PROCESS contributes
 * one id, so 256 is roughly an order of magnitude above any observed
 * simultaneous population while staying trivially small in memory.
 */
const IDENTITY_FALLBACK_REPORT_CAP = 256;
import { resolvePresenceConversationId } from "./presence-conversation";
import type { RequestExtras } from "@minsky/domain/agent-identity/layer2";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { MCPConnectionTracker } from "./client-capabilities";
import { SingleConnectionCapabilityRegistry } from "./client-capabilities";
import type { ClientCapabilityRegistry } from "@minsky/domain/client-capabilities";
import type { MemoryServiceSurface } from "@minsky/domain/memory/memory-service";
import { emitBraintrustEvent } from "@minsky/domain/observability/braintrust";
import { ServerRestart } from "@minsky/domain/utils/server-restart";
import { enrichToolResponse } from "./middleware/memory-enrichment";
import { boundToolResponseText, type ResponseSizeGuardDeps } from "./response-size-guard";
import {
  enrichWakeResponse,
  type SessionResolver as WakeSessionResolver,
  type WakeServiceSurface,
} from "./middleware/wake-enrichment";
import { DisconnectTracker, STDIO_SESSION_KEY } from "./disconnect-tracker";
import { writeDaemonState } from "./daemon-state";
import { ActivityLedger } from "./event-loop-stalls";
import type { InFlightToolCall } from "./memory-capture";
import { formatAdmissionRefusal, type AdmissionGate } from "./daemon/memory-admission";
import type { InitController } from "./init-retry";
import { processMcpTransports } from "./transport-locality";
import {
  type PresenceClaimRepository,
  normalizeTaskSubjectId,
} from "@minsky/domain/presence/index";
import {
  TaskCreationLedger,
  createdTaskIdOf,
  decideTaskClaim,
  isPreviewCall,
  isTaskCreateTool,
} from "./presence-claim-policy";

/**
 * Transport type for MCP server
 */
export type MCPTransportType = "stdio" | "http";

/**
 * Everyday work on a session and its pull request, which a stale server still accepts (mt#5927).
 * Refusing it was cheap while a stale server lived for seconds. It now lives until its running
 * calls are done, and refusing commits for that long would stop everyone who is working.
 */
const SESSION_WORK = /^session\.(commit|update|pr\.)/;

/**
 * HTTP transport configuration
 */
export interface MCPHttpTransportConfig {
  /** Port to listen on @default 3000 */
  port?: number;
  /** Host to bind to @default localhost */
  host?: string;
  /** HTTP endpoint path @default /mcp */
  endpoint?: string;
}

/**
 * Configuration options for the Minsky MCP server
 */
export interface MinskyMCPServerOptions {
  /** Optional structured sink in place of the debug log. Never receives actor credentials. */
  onCodexCallDiagnostic?: CodexCallObserver;

  /**
   * The name of the server
   * @default "Minsky MCP Server"
   */
  name?: string;

  /**
   * The version of the server
   * @default "1.0.0"
   */
  version?: string;

  /**
   * Project context containing repository information
   * Used for operations that require repository context
   * @default Context created from process.cwd()
   */
  projectContext?: ProjectContext;

  /**
   * Transport type to use
   * @default "stdio"
   */
  transportType?: MCPTransportType;

  /**
   * Where the stdio transport writes, from `reserveStdoutForProtocol`.
   * @default process.stdout
   */
  protocolOutput?: Writable;

  /**
   * HTTP transport configuration (required if transportType is "http")
   */
  httpConfig?: MCPHttpTransportConfig;

  /**
   * DI container for accessing services (e.g., sessionProvider for agentId writes).
   * Provided by the MCP start command after tool registration.
   */
  container?: AppContainerInterface;

  /**
   * A protocol-native `_meta` key to consult for conversation identity, after
   * `io.minsky/agent_id` and W3C `baggage` (mt#3986).
   *
   * Configured rather than hardcoded because no such key exists yet: the MCP
   * 2026-07-28 revision reserves the `io.modelcontextprotocol/` prefix but
   * defines no conversation identifier under it. Only a key under a
   * reserved MCP prefix is accepted; anything else is ignored.
   */
  protocolConversationIdKey?: string;

  /**
   * MCP client capability registry (mt#1457). When provided, each `Server`
   * instance created by `createConfiguredServer` is registered so the Ask
   * router can detect elicitation-capable connections. HTTP-mode session
   * cleanup paths unregister servers as connections close. Stdio mode
   * registers once for the process lifetime.
   *
   * When undefined (the typical bare-CLI / test path), capability tracking
   * is disabled — the no-op registry in CLI composition suffices for those
   * code paths.
   */
  connectionTracker?: MCPConnectionTracker;

  /**
   * Optional static memory bundle to include in the SDK Server's `instructions`
   * field at construction time. Composed by the MCP start command from the
   * memory store BEFORE this constructor runs (so the bundle is present at
   * every `initialize` handshake without any post-construction mutation).
   *
   * @see mt#1625 — server-side memory injection via MCP `instructions`
   */
  instructions?: string;

  /**
   * Ends the process once an out-of-date server has finished its open requests.
   * Tests pass their own through `createTestServer`: the default would end the
   * whole test run (mt#5856).
   * @default process.exit
   */
  exit?: (code: number) => void;
}

// Tool definitions for MCP server
/**
 * mt#1751: Tools that demonstrably don't touch DI services — these skip the
 * `initPromise` await in the CallTool handler. Currently covers the three
 * debug commands routed through the shared-command bridge (which doesn't
 * thread the `requiresInit` field). Add to this set, or set
 * `requiresInit: false` on the ToolDefinition directly, when you've verified
 * a tool's handler does not call `container.get(...)` or otherwise depend on
 * a resolved DI service.
 *
 * Tool names are matched against `request.params.name` exactly. The
 * shared-command bridge registers debug tools with **dotted** IDs (e.g.,
 * `debug.listMethods` — see `src/adapters/shared/commands/debug.ts`), and
 * `CommandMapper.normalizeMethodName` (`src/mcp/command-mapper.ts:42`)
 * preserves dots, so the protocol-level tool name keeps the dot. We list
 * the dotted form below. (PR #1063 R3 BLOCKING: prior version used
 * underscore names — `debug_echo` — and the allowlist never matched.)
 */
/**
 * mt#3121: the canonical (dotted) protocol name of the dispatch-recover tool.
 * The request handler injects the resolved caller agentId into ONLY this tool's
 * args, matched exactly against the RESOLVED `tool.name` (mt#4827) — the name this
 * tool was REGISTERED under, which for a registry-sourced tool is this dotted
 * constant. So its contested-check can exclude the caller's own task-grain claims.
 */
const DISPATCH_RECOVER_TOOL_NAME = "tasks.dispatch-recover";

/**
 * The tool whose calibration claim keys on caller identity (mt#4408).
 *
 * Separate constant from {@link DISPATCH_RECOVER_TOOL_NAME} because the two
 * tools want the same injection for unrelated reasons — one excludes the
 * caller's own presence claims, the other takes a claim AS the caller.
 */
const CALIBRATION_REVIEW_TOOL_NAME = "observability.calibration-review";

/**
 * The tool whose ROW records caller identity for later delivery (mt#4476).
 *
 * A third reason, distinct from the two above: the other members read the caller's
 * identity to decide something DURING the call, while this one persists it so an
 * answer can be routed back to that conversation later. `Ask.filedByAgentId` is the
 * only addressing key an ordinary ask has — a main-workspace conversation has no
 * workspace session — and it has to be server-stamped rather than caller-supplied,
 * because the adjacent caller-supplied field (`requestor`) demonstrates what happens
 * otherwise: its docblock promises an AgentId and a live sample held `"claude-opus-5"`.
 *
 * `asks.respond` needs it so an agent's answer is stored under the agent's id and
 * never as the operator's (mt#2898); the other two check who owns a blocking wait.
 */
const ASKS_CREATE_TOOL_NAME = "asks.create";

/**
 * `tasks.claims.release` scopes its delete to the CALLER's own presence claim,
 * so without the injection below it resolves no identity over MCP and releases
 * nothing — while working correctly over the CLI, whose process does carry the
 * harness env vars. That asymmetry is the mt#4408 R4 shape (mem#1184): a
 * mechanism verified on one invocation path is not verified. mt#4568.
 */
const CLAIMS_RELEASE_TOOL_NAME = "tasks.claims.release";

/**
 * Work-package claim/release (ADR-046, mt#2911). Same delivery need as
 * `tasks.claims.release`: the recorded claimant/releaser identity must come
 * from the resolved MCP caller, because the long-lived server process carries
 * no harness env vars for `resolveCallerActorId` to fall back to.
 */
const WORK_PACKAGE_CLAIM_TOOL_NAME = "tasks.claim";
const WORK_PACKAGE_RELEASE_TOOL_NAME = "tasks.release";
/**
 * Succession (mt#5133) records the caller as `by_conversation` on the
 * `succession` transfer and on the release that follows it — the successor
 * linkage a handoff exists to leave behind, deliverable only this way.
 */
const WORK_PACKAGE_SUCCEED_TOOL_NAME = "tasks.package.succeed";

/**
 * `tasks.create` records the caller as `by_conversation` on a work-package's
 * opening transfer entry (ADR-046) — succession provenance, which only the
 * resolved MCP identity can supply on this path. Ignored for every other kind.
 *
 * `tasks.get` and `tasks.spec.get` stand beside it since mt#6168: they show a task's
 * direction lines once per conversation, and the caller's id names the conversation.
 * One list and not three constants, because this file is at its length limit.
 */
const TASK_TOOLS_NEEDING_CALLER = ["tasks.create", "tasks.get", "tasks.spec.get"] as const;

/**
 * `session.start` stamps the caller as `actor` on the `session.started` event it
 * emits (mt#5086), so `warn-peer-task-activity` can tell a reader which PROCESS
 * created a session instead of leaving it to be inferred from timing — the
 * inference that misattributed a peer conversation's session to a subagent
 * (mt#5055 retraction). Same delivery need as the claim tools: only the resolved
 * MCP identity can supply it on this path.
 */
const SESSION_START_TOOL_NAME = "session.start";

/**
 * `init`, `setup` and `tasks.dispatch` derive the caller's HARNESS from this id
 * (mt#5153; closes mt#4510's detection half). The fourth reason in this set, and
 * the one the daemon's own environment can never supply: `process.env` here is
 * whatever spawned the daemon — nothing on 2026-08-24 / 09-03 (`standalone`
 * for Claude Code callers), `CLAUDECODE=1` on 2026-09-14 from a tray relaunched
 * out of an agent's Bash (`claude-code` for any caller). ADR-006 Layer 1 puts
 * the client's kind on the id at `initialize`, so the id is the witness.
 */
const HARNESS_TOOL_NAMES = ["init", "setup", "tasks.dispatch"] as const;
/**
 * `config.doctor`'s project-scope harness check (mt#5154) compares the recorded
 * `workspace.harness` against the CALLER's harness — the same witness `init`
 * and `setup` use to write it, for the same reason.
 */
const CONFIG_DOCTOR_TOOL_NAME = "config.doctor";
/**
 * `session.generate_prompt` picks the prompt's SHAPE from the harness (mt#5413):
 * a Claude Code caller gets the lean prompt, anything else gets skill bodies
 * embedded inline. Read from the caller's identity, for the reason above.
 */
const SESSION_GENERATE_PROMPT_TOOL_NAME = "session.generate_prompt";

/**
 * Tools the server injects the resolved caller `agentId` into as
 * `callerActorId` (mt#3121, extended mt#4408).
 *
 * Membership is EXACT-match on the REGISTERED name — dotted for a namespaced
 * command (`tasks.create`), plain for a top-level one (`init`, `setup`; PR #3759
 * R1) — never a substring, so a tool whose name merely CONTAINS one of these
 * cannot receive the param. Built once at module load rather than per request.
 *
 * Why a set rather than a second `if`: the injection is now twelve tools wide and
 * the matching rule (exact match on the resolved name, server overwrites any
 * caller-supplied value) is the part that must not drift between them. One
 * membership test cannot disagree with itself.
 *
 * REGISTERED NAMES ONLY (mt#4827). This Set used to flat-map each name through
 * `toClaudeDesktopName` so it held both spellings, because the call site tested
 * `request.params.name` — the raw wire name. The call site now tests the RESOLVED
 * `tool.name`, so the alias entries are dead weight, and their absence is what keeps
 * `src/mcp/` on ONE idiom instead of three.
 *
 * **The exact invariant, stated precisely (PR #3532 R1).** `addTool` maps BOTH the
 * canonical name and its underscored alias to the SAME `ToolDefinition` object, whose
 * `.name` is the name it was registered under. So `tool.name` is guaranteed to be the
 * REGISTERED name and never the wire alias — that is what makes a dotted-only Set
 * match an alias-calling client, and it is structural, not a convention.
 *
 * What is NOT guaranteed is that a registered name is DOTTED: `addTool("plain_name")`
 * is legal and registers exactly once (see the mt#1779 suite). Every entry in this Set
 * comes from the shared command registry, whose ids are dotted — that is a property of
 * the SOURCE, not of the dispatch path, so do not read this Set as proof that all
 * `tool.name` values contain a dot.
 *
 * Do not reintroduce the flat-map: a Set holding both spellings hides whether its call
 * site resolved the name, which is exactly how the two enrichment allowlists sat broken
 * and silent.
 */
const CALLER_ACTOR_ID_TOOL_NAMES: ReadonlySet<string> = new Set([
  DISPATCH_RECOVER_TOOL_NAME,
  CALIBRATION_REVIEW_TOOL_NAME,
  ASKS_CREATE_TOOL_NAME,
  ...ASK_TOOLS_NEEDING_CALLER,
  CLAIMS_RELEASE_TOOL_NAME,
  WORK_PACKAGE_CLAIM_TOOL_NAME,
  WORK_PACKAGE_RELEASE_TOOL_NAME,
  WORK_PACKAGE_SUCCEED_TOOL_NAME,
  ...TASK_TOOLS_NEEDING_CALLER,
  // Handoff preparation stamps the caller on creation, as does direct start.
  "tasks.prepare-claude-handoff",
  SESSION_START_TOOL_NAME,
  "session.commit",
  "session.pr.create",
  ...HARNESS_TOOL_NAMES,
  CONFIG_DOCTOR_TOOL_NAME,
  SESSION_GENERATE_PROMPT_TOOL_NAME,
  ...SCOPED_RULE_TOOL_NAMES, // mt#6159: file tools remember what each chat was shown
]);

const DI_FREE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "debug.echo",
  "debug.listMethods",
  "debug.systemInfo",
]);

/**
 * mt#2677: reports a human-readable progress message for a long-running tool
 * call. Bound (by `buildProgressReporter` below) to the MCP transport's
 * `notifications/progress` mechanism when the CALLER requested it (a
 * `_meta.progressToken` on the originating request) — a no-op function is
 * NOT passed when the caller didn't ask for progress, so tool handlers can
 * unconditionally call `progress?.("...")` without checking for support.
 *
 * Kept as a plain `(message: string) => void` (not the raw MCP SDK
 * notification shape) so nothing below this layer — command-mapper,
 * shared-command-integration, domain poll loops — needs to know about
 * `RequestHandlerExtra` or JSON-RPC notification framing.
 */
export type ToolProgressReporter = (message: string) => void;

type ToolHandler = (
  args: Record<string, unknown>,
  progress?: ToolProgressReporter,
  callerCapabilities?: ClientCapabilityRegistry,
  callSignal?: AbortSignal
) => Promise<unknown>;

export interface ToolDefinition extends ConnectorListing {
  name: string;
  description: string;
  inputSchema?: object;
  /**
   * Eager (legacy) handler. At least one of `handler` or `getHandler` must be
   * provided. When both are present, `handler` takes precedence.
   *
   * The optional second argument (mt#2677) is a progress reporter, present
   * only when the calling client requested progress notifications for this
   * request. Long-running tools (poll loops in particular) call it once per
   * poll interval so a legitimate multi-minute wait produces MCP transport
   * activity instead of total silence — see
   * `packages/domain/src/session/commands/pr-wait-for-review-subcommand.ts`
   * for the originating case (a harness-side 1800s MCP idle timeout killed
   * connections that were still correctly polling within their own
   * server-side timeout).
   *
   * `callSignal` (mt#3881) fires when the client cancels the call, so that a
   * tool can stop what it started. See `call-signal.ts`.
   */
  handler?: ToolHandler;
  /**
   * mt#1792: lazy handler thunk — defers handler-module loading until first
   * invocation. Mutually exclusive with `handler` at registration time: provide
   * EITHER a direct `handler` (eager, legacy form) OR a `getHandler` thunk
   * (lazy form). The CallTool dispatch resolves the thunk on first call and
   * caches the resolved function back onto `handler` for subsequent calls.
   *
   * When both are provided, the legacy `handler` takes precedence and
   * `getHandler` is ignored — backward-compatible coexistence.
   */
  getHandler?: () => Promise<ToolHandler>;
  /**
   * PR #1103 R1 NON-BLOCKING: in-flight thunk-resolution promise. Set on first
   * call when `getHandler` resolution starts; subsequent concurrent first
   * calls share this promise instead of invoking `getHandler()` again.
   * Cleared on success (resolved value cached on `handler`) and on rejection
   * (so retry can occur). Internal; not part of the registration API.
   */
  __resolving?: Promise<ToolHandler>;
  /**
   * When true, this tool performs external side effects (e.g. GitHub PR
   * create/edit/merge, force-push, session-update). The server will refuse
   * to execute it when drift is detected (loaded commit !== workspace HEAD).
   * Read-only tools leave this unset or set it to false.
   */
  mutating?: boolean;

  /**
   * When true, invoking this tool must NOT write a presence claim (mt#3889,
   * mt#3903). Declared at the command definition and threaded here by the
   * command mapper; `writeTaskClaim` is its only consumer.
   */
  readsPresence?: boolean;
  /**
   * mt#1751: when explicitly `false`, this tool does NOT require the DI
   * container to be initialized — the CallTool handler skips the init
   * await for it. Default (unset/`true`) is to await DI init, which is
   * the safe choice for any tool that calls `container.get(...)`.
   *
   * Opt out only for tools that demonstrably do not touch DI services
   * (e.g. `debug_echo`, `debug_listMethods`). Mis-opting-out a tool that
   * does need DI would surface as a "Service ... is not available"
   * runtime error on first call before background init completes.
   */
  requiresInit?: boolean;
}

/**
 * Build a `ToolProgressReporter` bound to this request's MCP transport
 * (mt#2677), or `undefined` when the calling client did not request progress
 * notifications for this request (no `_meta.progressToken`). Per the MCP
 * spec, progress notifications are only sent when the caller opts in with a
 * `progressToken` — sending them unconditionally would be protocol-incorrect
 * for clients that never asked.
 *
 * `progress` is a monotonically increasing counter (the `progress` field is
 * required by `notifications/progress`); callers only care about `message`,
 * so the counter is purely internal bookkeeping to satisfy the schema.
 *
 * Notification failures are logged and swallowed — a progress notification
 * is best-effort UX, never a reason to fail the underlying tool call.
 */
export function buildProgressReporter(
  progressToken: string | number | undefined,
  sendNotification: (notification: ServerNotification) => Promise<void>
): ToolProgressReporter | undefined {
  if (progressToken === undefined) return undefined;
  let progress = 0;
  return (message: string) => {
    progress += 1;
    void sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress, message },
    } satisfies ServerNotification).catch((err) => {
      log.debug("mt#2677: progress notification failed (non-blocking)", {
        error: getLoggableErrorSummary(err),
      });
    });
  };
}

interface ResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  spec?: string;
  handler: (uri: string) => Promise<unknown>;
}

interface PromptDefinition {
  name: string;
  description?: string;
  spec?: string;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * MinskyMCPServer is the main class for the Minsky MCP server
 * It handles the MCP protocol communication and tool registration using the official SDK
 */
export class MinskyMCPServer {
  private server: Server;
  private transport: StdioServerTransport | NodeStreamableHTTPServerTransport;
  private options: MinskyMCPServerOptions & {
    name: string;
    version: string;
    transportType: MCPTransportType;
  };
  private projectContext: ProjectContext;
  private tools: Map<string, ToolDefinition> = new Map();
  private resources: Map<string, ResourceDefinition> = new Map();
  private prompts: Map<string, PromptDefinition> = new Map();
  private stalenessDetector: StalenessDetector;
  private compileOnHeadMove: CompileOnHeadMove;
  private diag: DiagnosticCapture;
  private container: AppContainerInterface | undefined;
  /**
   * mt#4938 SC1: the tool-path prod-state refresh trigger. Lazily built (and cached) by
   * {@link getProdStateTouchRefresher} once the container exposes a persistence provider — see
   * that method's doc comment for why this MUST be a single long-lived instance rather than
   * rebuilt per call.
   */
  private prodStateTouchRefresher: ProdStateTouchRefresher | undefined;
  /**
   * In-flight dynamic `import("./prod-state-boot-refresh")` (mt#4938 PR #3615 R2), memoized so
   * concurrent tool calls before the module resolves share ONE import rather than each kicking
   * off their own. See the import comment above `ProdStateTouchRefresher` for why this is
   * dynamic rather than a static top-level import.
   */
  private prodStateBootRefreshModule:
    | Promise<typeof import("./prod-state-boot-refresh")>
    | undefined;
  /**
   * The RESOLVED module value, set once by the promise above's own continuation (mt#4938 PR
   * #3615 R3). Reading this — rather than trying to synchronously unwrap
   * `prodStateBootRefreshModule` — is what lets `getProdStateTouchRefresher()` stay
   * synchronous: a `Promise` cannot be read without `await`, but a plain field can be checked
   * on every call for free. Only ever set to a resolved module; never caches "not ready yet"
   * or "failed" as a value here (both stay `undefined`, indistinguishable from "not attempted
   * yet" — a later call always re-attempts).
   */
  private prodStateBootRefreshModuleResolved:
    | typeof import("./prod-state-boot-refresh")
    | undefined;
  /**
   * Memory service for the mt#1588 spike enrichment middleware. Optional —
   * when absent, enrichment middleware is a no-op (the dispatcher behaves
   * identically to pre-mt#1588). Set via `setMemoryService` from the MCP
   * start command after `registerAllTools` resolves the persistence provider.
   */
  private memoryService: MemoryServiceSurface | undefined;
  /**
   * mt#1625 spike: static memory bundle for MCP `instructions` injection.
   * When set, this text is appended to the `instructions` field passed to
   * every SDK `Server` constructor created by `createConfiguredServer`.
   * Passed via the `instructions` constructor option (composed by the MCP
   * start command from the memory store BEFORE this class is instantiated).
   * Stdio mode receives it at constructor time; HTTP per-session Servers
   * read it on each `createConfiguredServer` call.
   */
  private instructionsBundle: string | null | undefined = null;
  /**
   * Wake-pending service for the mt#1661 v0 wake-enrichment middleware. Optional —
   * when absent, the middleware is a no-op. Set via `setWakeService` from the
   * MCP start command after the persistence provider resolves.
   */
  private wakeService: WakeServiceSurface | undefined;
  /**
   * Session resolver paired with `wakeService`. Maps tool-call args to a Minsky
   * session UUID. v0 production resolver maps `args.session`/`args.sessionId`
   * directly and `args.task`/`args.taskId` via session lookup.
   */
  private wakeSessionResolver: WakeSessionResolver | undefined;
  /** Optional capability registry — when set, every Server created in
   * createConfiguredServer is register/unregister-tracked. */
  private connectionTracker: MCPConnectionTracker | undefined;
  /**
   * mt#1751: DI initialization promise. When set via `setInitPromise`, every
   * CallTool dispatch awaits this promise before invoking the tool handler.
   * The MCP `initialize` handshake and `tools/list` do NOT await it (they
   * don't need persistence) — only tool execution does. This lets the server
   * accept the initialize handshake while DI runs in the background.
   *
   * Null in HTTP mode (init runs synchronously via preAction) and in tests
   * that pre-populate the container.
   *
   * mt#1962: superseded by `initController` for the production stdio path —
   * the controller adds demand-driven retry on rejected attempts so a single
   * transient init failure no longer poisons the daemon. `setInitPromise` is
   * retained as the no-retry single-attempt API for tests and any caller
   * that wants the legacy behavior. Exactly one of `initPromise` /
   * `initController` is set at any time — each setter clears the other
   * (symmetric mutual exclusivity).
   */
  private initPromise: Promise<void> | null = null;

  /**
   * mt#1962: DI initialization controller. When set via `setInitController`,
   * CallTool dispatch calls `awaitReady()` instead of awaiting `initPromise`
   * directly. The controller tracks attempt state and re-invokes the
   * underlying initializer on demand (next tool call) when a prior attempt
   * rejected, subject to a backoff cap. Exactly one of `initPromise` /
   * `initController` is set at any time — each setter clears the other
   * (symmetric mutual exclusivity).
   */
  private initController: InitController | null = null;

  /**
   * mt#2562: PresenceClaimRepository for task-grain agent presence.
   * When set, every tool call with args.task/args.taskId fires a
   * session-independent upsertClaim (fire-and-forget). When absent, the
   * write path is a no-op (graceful degradation).
   */
  private presenceClaimRepo: PresenceClaimRepository | undefined;
  /** Which actor created which task, for the creator follow-up window (mt#5326). */
  private readonly taskCreationLedger = new TaskCreationLedger();
  /**
   * Latches once the conflicting-ambient-conversation warning has been emitted
   * (mt#3945 PR #2847 R1). The check sits on the presence write path, which
   * fires on every tool call carrying a task or session arg, so an unlatched
   * warning would repeat thousands of times for one misconfiguration.
   */
  private warnedAmbientConversationConflict = false;

  /**
   * Layer 1 agentIds already reported as an identity fallback (mt#3986).
   * Bounds the warning to one per distinct ascribed id — see
   * `reportIdentityFallback`. Capped at
   * {@link IDENTITY_FALLBACK_REPORT_CAP}; a Layer 1 id is derived from
   * (hostname, user, pid, start-time), so a long-lived shared daemon meets a
   * new one per client PROCESS and this would otherwise grow without bound
   * (PR #2877 R1).
   */
  private reportedIdentityFallbacks = new Set<string>();
  private identityFallbackObserver:
    | ((detail: IdentityFallbackLogDetail, isFirst: boolean) => void)
    | undefined;

  // For HTTP transport: map sessionId → {server, transport, lastActiveAt}.
  // Each MCP session owns its own Server instance because the SDK's Server
  // class binds 1:1 with a Transport and rejects a second connect().
  // `lastActiveAt` feeds the idle-timeout reaper so abandoned sessions
  // (client POSTed initialize but never closed) don't accumulate indefinitely.
  // It records client traffic and the end of a request; `openCalls` below says
  // which sessions have a request running right now.
  private httpSessions: Map<
    string,
    { server: Server; transport: NodeStreamableHTTPServerTransport; lastActiveAt: number }
  > = new Map();

  // mt#5879: requests in progress per HTTP session. The reaper never closes a
  // session that has one.
  private readonly openCalls = new OpenCalls<object>();

  // mt#5879: why this process is about to close a per-session Server, so the
  // disconnect log can name it. Absent means the close was not ours.
  private readonly closeCauses = new WeakMap<
    Server,
    import("./disconnect-tracker").McpDisconnectCause
  >();

  // How long close() waits for the error replies it sends to leave the process.
  private readonly CLOSE_REPLY_FLUSH_MS = 500;

  // Maximum concurrent HTTP sessions. When set, new initialize requests are
  // rejected with 503 Service Unavailable once the cap is reached. Configured
  // via MINSKY_MCP_MAX_SESSIONS env var. Absent or non-positive → no cap.
  private readonly MAX_HTTP_SESSIONS: number | null = null;

  // Retry-After value (seconds) sent with 503 responses when the cap is reached.
  // Configurable via MINSKY_MCP_RETRY_AFTER_SECS env var; defaults to 30.
  private readonly SESSION_CAP_RETRY_AFTER_SECS: number = 30;

  // mt#3814: resident-memory admission gate for the shared local daemon.
  //
  // Null (no gate) unless the daemon wiring installs one, which is why this is
  // a setter rather than an env read here: arming it changes when a server
  // refuses a session, and the hosted Railway surface is explicitly out of
  // mt#3814's scope. `mcp start --local-daemon` installs it; nothing else does.
  private sessionAdmissionGate: AdmissionGate | null = null;

  // Idle-timeout reaper for HTTP sessions. A client can POST initialize, get a
  // sessionId, and never call close() — leaving the Server+Transport pair
  // pinned in memory. The reaper periodically drops sessions whose
  // lastActiveAt is older than SESSION_IDLE_TIMEOUT_MS. A session with a request
  // in progress is never idle, however long the request runs (mt#5879); the
  // idle clock restarts when its last request ends. The GET/SSE stream a client
  // may hold open is not a request, so a session whose only activity is that
  // stream is still reaped. Tune with MINSKY_MCP_SESSION_IDLE_TIMEOUT_MS.
  private sessionReaperTimer: ReturnType<typeof setInterval> | null = null;
  private readonly SESSION_IDLE_TIMEOUT_MS: number =
    Number.parseInt(process.env.MINSKY_MCP_SESSION_IDLE_TIMEOUT_MS ?? "", 10) || 2 * 60 * 60 * 1000;
  // mt#3814: made env-configurable alongside the timeout above. With a fixed
  // 60s sweep, setting the idle timeout to seconds changes nothing observable
  // for up to a minute — so the local tuning ADR-038 §Question 6 asks for was
  // only half-tunable, and no bounded test could witness a reap at all. The
  // default is unchanged, so no existing deployment is affected.
  private readonly SESSION_REAPER_INTERVAL_MS: number =
    Number.parseInt(process.env.MINSKY_MCP_SESSION_REAPER_INTERVAL_MS ?? "", 10) || 60 * 1000;

  // mt#3764: sticky flag — true forever once the FIRST HTTP MCP session is
  // ever registered. Deliberately distinct from `httpSessions.size > 0`,
  // which reflects only CURRENTLY-open sessions: a client that connected
  // and later cleanly disconnected (or was reaped) must not be
  // indistinguishable from "no client ever connected" to the
  // never-connected idle-exit watcher in `orphan-exit.ts`.
  private hasEverHadAnyHttpSession = false;

  // Graceful shutdown tracking.
  //
  // mt#3973 widened the value from a bare start-timestamp to `{ toolName,
  // startedAtMs }`. Every other consumer reads `.size` or deletes by key, so
  // the shape change is confined to the two sites that write and read the
  // value. The tool name is what makes a resident-memory capture actionable:
  // "this process was at 40 GB" is an observation, "this process was at 40 GB
  // 90 seconds into transcripts_search-text" is a lead (mt#3885).
  private inFlightRequests = new Map<number, RunningCall & { toolName: string }>();
  /** Tool calls and background jobs, for the log line a frozen event loop leaves (mt#5905). */
  readonly activity = new ActivityLedger();
  // True ONLY during a genuine graceful shutdown initiated by `drain()`
  // (the SIGTERM/SIGINT signal path in start-command.ts). New tool calls are
  // rejected while this is true (see the `tools/call` handler gate) because
  // the process really is going away and accepting new work would just be
  // discarded.
  //
  // mt#2830: staleness-exit does NOT set this flag — see `pendingStaleExit`
  // below. Sharing this flag between the two mechanisms was the bug: a
  // staleness-triggered drain used to set `draining = true`, which caused
  // every NEW tool call arriving during the drain window to be rejected with
  // `Error("Server is shutting down")` (surfaced to callers as MCP error
  // -32603) even though the process had not decided to exit yet and the old
  // code was still fully able to serve the request.
  private draining = false;
  private nextRequestId = 0;

  // mt#1884: injectable per-tool dispatch latency emitter. Defaults to the shared
  // Braintrust emitter; overridable in tests (instance-field DI) so latency
  // instrumentation can be asserted without a global module mock
  // (custom/no-global-module-mocks).
  private emitDispatchEvent: typeof emitBraintrustEvent = emitBraintrustEvent;

  // mt#4749: injectable filesystem seam for boundToolResponseText's spool
  // path. Defaults to the real state dir / fs (see ResponseSizeGuardDeps);
  // overridable in tests (instance-field DI, same pattern as
  // emitDispatchEvent above) so the size cap is exercised without touching a
  // real tmpdir (custom/no-real-fs-in-tests).
  private responseSizeGuardDeps: ResponseSizeGuardDeps = {};

  // Staleness signal tracking
  private hasTriggeredStaleSignal = false;
  // mt#2830: set by `triggerStaleSignal` instead of `draining`. Signals that
  // the process intends to exit once genuinely idle, WITHOUT rejecting new
  // tool calls in the meantime — new requests arriving during this window are
  // served normally (on the currently-loaded, "old" code; the freshness
  // guarantee only applies to calls made AFTER the process actually exits and
  // is respawned by its supervisor). `scheduleStaleExitAfterDrain` polls
  // `inFlightRequests` for the first idle gap, and bounds how long a
  // continuously-busy server can postpone the exit.
  private pendingStaleExit = false;
  // mt#2830 R1 fix: set the MOMENT the exit decision is taken (the poll
  // observes `inFlightRequests.size === 0`, or the hard cap elapses) —
  // synchronously, in the SAME tick as that observation, with no `await`
  // in between. Closes a race the R1 review found: `pendingStaleExit` alone
  // admits new requests for the ENTIRE drain window, including the final
  // `FLUSH_BUFFER_MS` gap between "idle observed" and the actual
  // `process.exit(0)` — a request admitted in that gap would start
  // executing and then have the process die out from under it (worse than
  // the pre-fix -32603: a silently killed in-flight call instead of an
  // immediate, clear rejection the caller can retry). Once `exitCommitted`
  // is true the `tools/call` handler's gate rejects new admissions exactly
  // like `draining` does — the decision to exit is final at that point, so
  // there is nothing left to gain by admitting more work, and the
  // FLUSH_BUFFER_MS gap exists solely to let the transport flush already-
  // sent bytes, not to accept new requests.
  private exitCommitted = false;

  /** Every tool call runs in this, so that waits end when a restart is due (mt#6021). */
  private readonly restart = new ServerRestart();

  /**
   * Disconnect/reconnect event tracker for cadence measurement (mt#1645).
   * Records structured events to `~/.local/state/minsky/mcp-disconnect-log.json`
   * and exposes a summary via `debug.systemInfo`.
   */
  private disconnectTracker: DisconnectTracker;
  /** See `MinskyMCPServerOptions.exit`. */
  private readonly exit: (code: number) => void;

  /**
   * Whether SIGTERM/SIGINT/SIGHUP listeners have been installed in this
   * process. Static because the underlying process is a singleton — multiple
   * MinskyMCPServer instances per process should not double-register
   * listeners. mt#1682.
   */
  private static signalHandlersInstalled = false;

  /**
   * Create a new MinskyMCPServer
   * @param options Configuration options for the server
   */
  constructor(options: MinskyMCPServerOptions = {}) {
    // Set defaults
    this.options = {
      name: "Minsky MCP Server",
      version: "1.0.0",
      transportType: "stdio",
      ...options,
    };
    processMcpTransports.record(this.options.transportType);
    this.exit = options.exit ?? ((code) => process.exit(code));

    // Set up project context
    this.projectContext = options.projectContext || createProjectContextFromCwd();

    // DI container for service access (e.g. sessionProvider for agentId writes)
    this.container = options.container;

    // mt#1457: capability registry for the Ask router. When provided, each
    // Server created via createConfiguredServer is registered.
    this.connectionTracker = options.connectionTracker;

    // mt#1625: optional static memory bundle for the `instructions` field.
    // Must be set BEFORE createConfiguredServer is called below so the
    // eager-constructed stdio Server picks it up via the SDK constructor.
    this.instructionsBundle = options.instructions;

    // Parse session cap from env var. Non-positive or non-numeric values → no cap.
    const maxSessionsRaw = process.env.MINSKY_MCP_MAX_SESSIONS;
    if (maxSessionsRaw !== undefined && maxSessionsRaw !== "") {
      const parsed = Number.parseInt(maxSessionsRaw, 10);
      this.MAX_HTTP_SESSIONS = parsed > 0 ? parsed : null;
    }

    // Parse Retry-After override (seconds). Falls back to the field default (30).
    const retryAfterRaw = process.env.MINSKY_MCP_RETRY_AFTER_SECS;
    if (retryAfterRaw !== undefined && retryAfterRaw !== "") {
      const parsed = Number.parseInt(retryAfterRaw, 10);
      if (parsed > 0) {
        this.SESSION_CAP_RETRY_AFTER_SECS = parsed;
      }
    }

    // Initialize staleness detector to warn when server code is outdated
    // The detector's look at HEAD also starts the compile of this checkout when a compile input
    // changed. A restart waits for that compile first: see `scheduleStaleExitAfterDrain`.
    // `watchHead` also makes the detector the one `/health` reports on.
    const checkout = this.projectContext.repositoryPath || process.cwd();
    [this.stalenessDetector, this.compileOnHeadMove] = watchHead(checkout);

    // mt#1645: disconnect/reconnect cadence tracker. Server name is the
    // MCP server name as configured (e.g. "Minsky MCP Server", "minsky",
    // "minsky-hosted"). Normalised to the short form for readability in logs.
    this.disconnectTracker = DisconnectTracker.getInstance(this.options.name);
    // mt#1682: process_start lifecycle marker. Recorded in the constructor
    // before any tool can be invoked so log readers can count actual server
    // processes (including those that lived <1s and never recorded a
    // disconnect) and correlate disconnects back to their source process.
    this.disconnectTracker.recordProcessStart();
    // mt#1682: install signal handlers that record cause before the natural
    // process exit. Without these, signal-driven shutdowns surface as
    // generic `stdin_close` (because the SDK's onclose fires during stdio
    // teardown), conflating signal kills with harness-initiated closures.
    this.installSignalHandlers();

    // mt#953 — agent identity research diagnostic capture (env-gated)
    this.diag = createDiagnosticCapture();
    this.diag.captureProcess();

    // Create the primary server instance. For stdio, this is THE server. For
    // HTTP, each session creates an additional one via createConfiguredServer();
    // this instance is never connected to a transport in HTTP mode.
    // mt#1705: stdio uses the fixed STDIO_SESSION_KEY. The HTTP-primary instance
    // here also uses STDIO_SESSION_KEY because it is never connected when
    // transportType === "http" (the connected Server instances are created in
    // handleHttpRequest with their own UUIDs).
    this.server = this.createConfiguredServer(STDIO_SESSION_KEY);

    // Create transport based on configuration
    if (this.options.transportType === "stdio") {
      this.transport = new StdioServerTransport(process.stdin, this.options.protocolOutput);
      log.debug("Created stdio transport");
    } else {
      // For HTTP transport, we'll create transports on-demand in handleHttpRequest
      // This is a placeholder transport that won't be used
      this.transport = new StdioServerTransport();
      log.debug("HTTP transport mode - transports will be created on-demand");

      // Start the idle-session reaper. Cleared in close() to let the process
      // exit. Using an unref'd interval so tests that forget to close() don't
      // pin the event loop.
      this.sessionReaperTimer = setInterval(
        () => void this.reapIdleSessions(),
        this.SESSION_REAPER_INTERVAL_MS
      );
      if (typeof this.sessionReaperTimer.unref === "function") {
        this.sessionReaperTimer.unref();
      }
    }

    log.systemDebug(
      `[MCP] Server instance created with transport type: ${this.options.transportType}`
    );
  }

  /**
   * Refuse a mutating tool call when the server source is stale relative to the
   * workspace. Tools without the flag (false or unset) pass through.
   *
   * **This gate is a race-window backstop, not the primary staleness mechanism
   * (mt#3924).** Detecting staleness already makes the server remove itself:
   * `triggerStaleSignal` sets `pendingStaleExit` and schedules the process to exit
   * at the first idle gap (mt#2830), after which its supervisor starts it again on
   * the current build. What this gate covers is the span between the flag latching
   * and that exit landing — calls keep being served normally in the meantime, by
   * design.
   *
   * mt#3924 chose the refusal set when that span was seconds and a refusal cost one
   * retry; see its `## Outcome` and `CommandDefinition.mutating`'s docblock. Since
   * mt#5927 the span lasts until the running calls are done, which can be half an
   * hour, so {@link SESSION_WORK} passes. The rest (deletes, discards, bulk edits,
   * migrations) stays refused: those are rare and cannot be undone.
   *
   * Public so unit tests can exercise the real check without going through the
   * full MCP transport. The dispatcher in createConfiguredServer's
   * setRequestHandler(CallToolRequestSchema, ...) calls this before invoking
   * the registered tool handler, so removing the call site there is the only
   * way to break the gate at the dispatch layer (covered by a separate
   * dispatcher-level test).
   *
   * @throws Error with the loaded vs workspace commits and reconnect guidance
   */
  public checkDriftGate(tool: { name?: string; mutating?: boolean }): void {
    if (!tool.mutating || !this.stalenessDetector.isCurrentlyStale()) return;
    if (SESSION_WORK.test(tool.name ?? "")) return;
    const staleMessage = this.stalenessDetector.getStaleWarning() ?? "";
    const loadedMatch = /commit ([0-9a-f]{7,8})/i.exec(staleMessage);
    const headMatch = /now at ([0-9a-f]{7,8})/i.exec(staleMessage);
    const loaded = loadedMatch ? loadedMatch[1] : "unknown";
    const head = headMatch ? headMatch[1] : "unknown";
    throw new Error(
      `MCP server is stale relative to workspace (loaded ${loaded}, workspace ${head}). ` +
        `This call is refused because its effect is irreversible, bulk, or schema-migrating ` +
        `and this build predates the workspace. Nothing was done. Retry later: the server ` +
        `restarts on the current build once its running calls are done, at the latest about ` +
        `${Math.ceil(callLimitMs(undefined, undefined) / 60_000)} minutes after it noticed ` +
        `unless longer declared waits or sequential deployments are running. The ` +
        `\`minsky\` CLI runs the current code now. Only if nothing supervises this server does ` +
        `it need a manual /mcp reconnect.`
    );
  }

  /**
   * Connect a fully-configured SDK `Server` to a caller-supplied transport, and
   * return it (mt#4827).
   *
   * Public for the same reason {@link checkDriftGate} is: so a unit test can
   * exercise the REAL request handlers without standing up stdio or HTTP. The
   * difference is what it replaces — tests that need the dispatch path have been
   * reaching into the SDK's PRIVATE `_requestHandlers` map (~20 sites across five
   * files). That works, but it couples our suite to an SDK internal, which is
   * exactly the brittleness PR #3532 R1 flagged as BLOCKING. Paired with the SDK's
   * own `InMemoryTransport.createLinkedPair()`, this seam lets a test drive the
   * server through the SUPPORTED client/transport surface instead.
   *
   * Pre-existing `_requestHandlers` sites are deliberately NOT migrated here —
   * that is a test-only refactor across four files and does not belong in a
   * bugfix diff. Tracked at mt#4844; new tests should use this seam.
   */
  public async connectTransport(transport: Parameters<Server["connect"]>[0]): Promise<Server> {
    const sdkServer = this.createConfiguredServer(randomUUID());
    await sdkServer.connect(transport);
    return sdkServer;
  }

  /**
   * Construct a new Server with all request handlers and diagnostic capture
   * wired up. Each HTTP session gets its own instance; stdio uses the singleton
   * created in the constructor. Tools/resources/prompts are owned by
   * MinskyMCPServer and shared across all Server instances via closures in the
   * registered handlers.
   *
   * mt#1705: each Server is paired with a `sessionKey` for per-session
   * tool-call tracking. Stdio passes `STDIO_SESSION_KEY` (a fixed constant);
   * HTTP generates a unique UUID for each per-session Server. The key is
   * captured in the CallTool handler closure (so each session's tool calls
   * increment its own counter) and the wireDisconnectHooks chain (so each
   * session's disconnect reads its own counter).
   */
  private createConfiguredServer(sessionKey: string): Server {
    // mt#1625 spike: compose the `instructions` field from the static
    // reconnect note plus the optional memory bundle (when set). The bundle
    // is appended after the operational note so the agent sees the reconnect
    // guidance first, then the memory context.
    const baseInstructions =
      "You are connected to the Minsky MCP server. If a tool result or error references stale source code, run /mcp to reconnect minsky and pick up the latest server build.";
    const instructions = this.instructionsBundle
      ? `${baseInstructions}\n\n${this.instructionsBundle}`
      : baseInstructions;

    const server = new Server(
      {
        name: this.options.name,
        version: this.options.version,
      },
      {
        capabilities: {
          // listChanged: true advertises that the server may emit
          // `notifications/tools/list_changed`. The stdio proxy (mt#2011)
          // emits this notification on inner-server respawn so Claude Code
          // refreshes its tools/list cache without needing `/mcp` reconnect.
          // Per MCP spec, clients SHOULD ignore the notification when the
          // server has not advertised this capability.
          //
          // In direct-start mode (no proxy), the inner server itself does
          // not emit `notifications/tools/list_changed` — Minsky has no
          // in-process tool-set mutation today (PR #1216 R1 NON-BLOCKING 1).
          // The capability advertisement is therefore inert in direct mode.
          // We advertise unconditionally for two reasons: (a) the proxy is
          // the operator-recommended deployment path, and (b) advertising a
          // capability the server can deliver under SOME deployment shape is
          // spec-permissible (the spec frames `listChanged: true` as
          // "server MAY send", not "server WILL always send"). If direct-
          // start emits start to support in-process tool mutation in the
          // future, this declaration is already correct; no change needed.
          tools: { listChanged: true },
          resources: {},
          prompts: {},
          logging: {},
        },
        instructions,
      }
    );
    this.diag.captureInit(server);

    // mt#1457: register with the capability registry so the Ask router can
    // detect this connection's elicitation capability once initialize completes.
    // Capabilities are read live from the SDK Server (no caching), so registering
    // here pre-init is safe — the SDK populates getClientCapabilities() on
    // initialize. HTTP onclose / idle reaper / close() handle unregistration.
    this.connectionTracker?.registerServer(server);

    this.setupRequestHandlers(server, sessionKey);
    return server;
  }

  /**
   * Handle HTTP requests for StreamableHTTP transport
   * This handles both GET and POST requests on a single endpoint
   */
  async handleHttpRequest(req: Request, res: Response): Promise<void> {
    if (this.exitCommitted) {
      // Dropped before anything runs, so a client can safely send it again. The shim does, until
      // the next server answers (mt#5927). An error reply would be passed on as the call's result.
      req.socket.destroy();
      return;
    }
    if (this.options.transportType !== "http") {
      res.status(400).json({ error: "Server not configured for HTTP transport" });
      return;
    }

    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (req.method === "POST") {
        this.diag.captureRequest(
          "http/post",
          { headers: req.headers, body: req.body },
          { sessionId }
        );
        await this.handleHttpPost(req, res, sessionId);
      } else if (req.method === "GET") {
        this.diag.captureRequest("http/get", { headers: req.headers }, { sessionId });
        await this.handleHttpGet(req, res, sessionId);
      } else {
        res.status(405).set("Allow", "GET, POST").send("Method Not Allowed");
      }
    } catch (error) {
      // mt#1831 PR #1113 R1: keep the cause-chain enrichment inside the MCP
      // tool-response path (CallToolRequestSchema catch) where the consumer is
      // an MCP agent / operator. The outer HTTP transport's 500 handler fires
      // for transport-level errors (body-parser, malformed JSON-RPC, express
      // middleware crashes) whose audience includes arbitrary HTTP clients;
      // exposing the full `.cause` chain there widens the leak surface to
      // include driver messages and connection state beyond the spec's scope
      // (operator-facing MCP wire path). Log the enriched chain for operator
      // diagnostics but return only the shallow message to the wire.
      log.error("Error handling HTTP request", { error: getErrorMessageWithCause(error) });
      res.status(500).json({
        error: "Internal server error",
        message: getErrorMessage(error),
      });
    }
  }

  /**
   * Handle HTTP POST requests - main MCP message handling
   */
  private async handleHttpPost(req: Request, res: Response, sessionId?: string): Promise<void> {
    // Guard: body-parser middleware must be installed before this handler.
    // Without it req.body is undefined, and downstream isInitializeRequest(undefined)
    // returns false — causing a confusing protocol-violation error instead of a clear
    // deployment misconfiguration message.
    if (req.body === undefined) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message:
            "Internal error: request body not parsed. HTTP transport requires a JSON body parser (e.g. express.json()) installed before handleHttpRequest.",
        },
        id: null,
      });
      return;
    }

    let session: {
      server: Server;
      transport: NodeStreamableHTTPServerTransport;
      lastActiveAt: number;
    };

    // Reuse existing session if we have a session ID
    if (sessionId && this.httpSessions.has(sessionId)) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      session = this.httpSessions.get(sessionId)!;
      session.lastActiveAt = Date.now();
    } else if (sessionId && !this.httpSessions.has(sessionId)) {
      // Session ID provided but not found — reject with 404 JSON-RPC -32001
      // "Session not found". This matches the MCP Streamable HTTP spec and the
      // SDK's own webStandardStreamableHttp behavior: the session resource does
      // not exist on this instance (e.g. stale ID after a restart). 404 tells
      // compliant clients the condition is retryable via a fresh initialize.
      res.status(404).json({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Session not found",
        },
        id: null,
      });
      return;
    } else {
      // No session ID: only accept initialize requests (or batches containing one).
      // Any other request without a session ID is a protocol violation — the client
      // must start with an initialize before sending tool calls.
      const bodyIsInitialize =
        isInitializeRequest(req.body) ||
        (Array.isArray(req.body) && req.body.some((msg) => isInitializeRequest(msg)));

      if (!bodyIsInitialize) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32600,
            message: "Invalid Request: first request must be initialize",
          },
          id: null,
        });
        return;
      }

      // Admission control: reject new sessions when the concurrent-session cap
      // is reached. The cap is configurable via MINSKY_MCP_MAX_SESSIONS; absent
      // or non-positive values disable the cap entirely (no-op for backward
      // compatibility). Rejected requests receive 503 + Retry-After so that
      // well-behaved clients back off and retry rather than hammering the endpoint.
      if (this.MAX_HTTP_SESSIONS !== null && this.httpSessions.size >= this.MAX_HTTP_SESSIONS) {
        const currentCount = this.httpSessions.size;
        log.warn("mcp_session_reject", {
          reason: "cap_reached",
          currentCount,
          cap: this.MAX_HTTP_SESSIONS,
        });
        res
          .status(503)
          .set("Retry-After", String(this.SESSION_CAP_RETRY_AFTER_SECS))
          .json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: `Service unavailable: concurrent session cap (${this.MAX_HTTP_SESSIONS}) reached. Retry after ${this.SESSION_CAP_RETRY_AFTER_SECS}s.`,
            },
            id: null,
          });
        return;
      }

      // mt#3814: resident-memory admission. Distinct from the cap above in
      // WHAT it protects — the cap bounds concurrent sessions, this bounds the
      // process's memory footprint before the mt#3886 ceiling terminates it.
      // Refusing a NEW session while continuing to serve established ones is
      // the whole point: under a shared daemon the ceiling's self-terminate
      // costs every conversation on the machine at once, and this is the step
      // that exists between "serving normally" and "gone".
      if (this.sessionAdmissionGate) {
        const decision = this.sessionAdmissionGate();
        if (!decision.admit) {
          log.warn("mcp_session_reject", {
            reason: "memory_watermark",
            residentBytes: decision.residentBytes,
            watermarkBytes: decision.watermarkBytes,
            currentCount: this.httpSessions.size,
          });
          res
            .status(503)
            .set("Retry-After", String(this.SESSION_CAP_RETRY_AFTER_SECS))
            .json({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: formatAdmissionRefusal(decision, this.SESSION_CAP_RETRY_AFTER_SECS),
              },
              id: null,
            });
          return;
        }
      }

      // New session: each HTTP session gets its own Server instance because
      // the SDK's Server binds 1:1 with a Transport. A singleton Server across
      // sessions rejects every connect() past the first.
      // mt#1705: generate a per-session key for tool-call tracking BEFORE the
      // Server is constructed. The CallTool handler closure captures it so
      // each session's tool calls increment its own counter; wireDisconnectHooks
      // captures it so each session's disconnect reads its own counter. Using
      // a process-wide counter (the original mt#1705 approach) would misclassify
      // disconnects from other sessions once any session made a tool call.
      const sessionKey = randomUUID();
      const server = this.createConfiguredServer(sessionKey);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });

      // Connect server to its dedicated transport first, so any onclose /
      // onmessage handlers the SDK installs during connect() are captured
      // below when we chain our own.
      await server.connect(transport);
      // mt#1645: wire disconnect/reconnect tracking on this per-session Server.
      // HTTP sessions use "unknown" as the default cause — the transport close
      // event does not distinguish client-initiated vs. server-initiated closes
      // at the protocol level.
      // mt#1705: pass the per-session sessionKey so the disconnect reads the
      // correct per-session tool-call count.
      // mt#4511: stamp this session's start so its disconnect reports the SESSION's
      // lifetime rather than the daemon's uptime. Many short HTTP sessions live inside
      // one long-running process, so without this every one of them looked long-lived
      // and the escalation filter's short-lived-probe exclusion could never fire.
      //
      // ORDER IS LOAD-BEARING (PR #3304 R1): this must precede `wireDisconnectHooks`,
      // which installs the `onclose` handler that calls `recordDisconnect`. Stamping
      // after the wiring leaves a window in which a close could be recorded with no
      // start on file, silently falling back to process uptime — reintroducing exactly
      // the defect this change removes, and in the hardest case to notice (a session
      // that died immediately is the one most likely to be a probe). Stamping first
      // makes the fallback unreachable for HTTP rather than merely unlikely.
      //
      // It also sits AFTER `server.connect(transport)` on purpose: a connect that
      // throws never reaches here, so a failed session cannot leave an entry stranded
      // in the map (nothing would ever evict it — eviction happens in
      // `recordDisconnect`, which only runs for a session that actually wired hooks).
      this.disconnectTracker.noteSessionStart(sessionKey);
      this.wireDisconnectHooks(server, "unknown", sessionKey);
      this.disconnectTracker.recordReconnect();
      const entry: {
        server: Server;
        transport: NodeStreamableHTTPServerTransport;
        lastActiveAt: number;
      } = { server, transport, lastActiveAt: Date.now() };

      // Register onclose cleanup: drop the entry from httpSessions. Server
      // closure is owned by whoever initiated the close (reaper / MinskyMCPServer.close
      // / external signal) — this handler deliberately does NOT call server.close()
      // to avoid double-close paths when the reaper or close() initiates the transport
      // close and then expects to own server lifecycle. If a natural transport close
      // occurs (client disconnect) with no initiator, the Server is also torn down
      // here.
      const prevOnclose = transport.onclose;
      let externalInitiator = false;
      (entry as typeof entry & { markExternalClose: () => void }).markExternalClose = () => {
        externalInitiator = true;
      };
      transport.onclose = () => {
        try {
          prevOnclose?.();
        } finally {
          const closedId = transport.sessionId;
          if (closedId && this.httpSessions.has(closedId)) {
            this.httpSessions.delete(closedId);
            log.debug("HTTP session closed and cleaned up", { sessionId: closedId });
          }
          // mt#1457: unregister from the capability registry so a closed
          // connection's stale capabilities don't influence routing decisions.
          this.connectionTracker?.unregisterServer(server);
          // Only close the Server if no external initiator claimed ownership —
          // the initiator (reaper / MinskyMCPServer.close) is responsible for
          // closing the Server directly.
          if (!externalInitiator) {
            server.close().catch((error) => {
              log.warn("Error closing per-session MCP Server", {
                sessionId: closedId,
                error: getLoggableErrorSummary(error),
              });
            });
          }
        }
      };

      // Hook onmessage to (a) refresh lastActiveAt on any client→server
      // protocol traffic and (b) register the session in httpSessions the
      // moment transport.sessionId is assigned. Registering here (rather
      // than after handleRequest returns) closes the POST→GET race window:
      // a client racing an SSE GET immediately after receiving the initialize
      // response finds the session already in the map.
      const prevOnmessage = transport.onmessage;
      transport.onmessage = (message, extra) => {
        entry.lastActiveAt = Date.now();
        const id = transport.sessionId;
        if (id && !this.httpSessions.has(id)) {
          this.httpSessions.set(id, entry);
          this.hasEverHadAnyHttpSession = true;
          const newCount = this.httpSessions.size;
          log.debug("mcp_session_admit", {
            sessionId: id,
            currentCount: newCount,
            cap: this.MAX_HTTP_SESSIONS ?? "unlimited",
          });
        }
        prevOnmessage?.(message, extra);
      };

      session = entry;
    }

    // mt#5879: registered before the request is handled, so the session counts as
    // busy from the moment the call can start running.
    const tracked = session;
    this.openCalls.track(tracked, req.body, res, () => {
      tracked.lastActiveAt = Date.now();
    });

    // Handle the request
    await session.transport.handleRequest(req, res, req.body);

    // Defensive registration: under normal SDK behavior, onmessage already
    // populated httpSessions before handleRequest returned. If the transport
    // assigned a sessionId without firing onmessage for any reason, this
    // catches that path.
    if (session.transport.sessionId && !this.httpSessions.has(session.transport.sessionId)) {
      this.httpSessions.set(session.transport.sessionId, session);
      this.hasEverHadAnyHttpSession = true;
      log.debug("Registered new HTTP session (post-handle fallback)", {
        sessionId: session.transport.sessionId,
      });
    }
  }

  /**
   * Handle HTTP GET requests - SSE streaming
   */
  private async handleHttpGet(req: Request, res: Response, sessionId?: string): Promise<void> {
    if (!sessionId || !this.httpSessions.has(sessionId)) {
      // Return 404 Not Found — GET is a valid method on this endpoint, but only
      // when a session exists. A missing or unknown session-id means the resource
      // does not exist, not that the method is disallowed. Plain text body (no
      // JSON-RPC envelope) because SSE GET is a streaming connection, not a
      // JSON-RPC message exchange. Explicit text/plain Content-Type to match
      // documented behavior — Express defaults string bodies to text/html.
      res.status(404).type("text/plain").send("Session not found");
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const session = this.httpSessions.get(sessionId)!;
    session.lastActiveAt = Date.now();
    await session.transport.handleRequest(req, res);

    log.debug("Established SSE stream", { sessionId });
  }

  /**
   * Sweep httpSessions for entries whose lastActiveAt is older than
   * SESSION_IDLE_TIMEOUT_MS and which have no request in progress. Closes the
   * transport and paired Server for each idle entry. Runs on an interval scheduled in the HTTP-mode constructor.
   */
  private async reapIdleSessions(): Promise<void> {
    const now = Date.now();
    const idle: string[] = [];
    for (const [id, session] of this.httpSessions.entries()) {
      if (this.isIdle(session, now)) {
        idle.push(id);
      }
    }
    for (const id of idle) {
      const session = this.httpSessions.get(id);
      // Re-checked: closing the earlier entries yields, and a request can arrive.
      if (!session || !this.isIdle(session, Date.now())) continue;
      this.closeCauses.set(session.server, "idle_timeout");
      // Mark external initiator so onclose doesn't also call server.close().
      (session as typeof session & { markExternalClose?: () => void }).markExternalClose?.();
      this.httpSessions.delete(id);
      // mt#1457: unregister from capability registry. Idempotent — safe even
      // if onclose also fires and unregisters again.
      this.connectionTracker?.unregisterServer(session.server);
      const idleMinutes = Math.floor((now - session.lastActiveAt) / 60_000);
      log.debug("Reaping idle HTTP session", { sessionId: id, idleMinutes });
      try {
        await session.transport.close();
      } catch (error) {
        log.warn("Error closing idle HTTP transport", {
          sessionId: id,
          error: getLoggableErrorSummary(error),
        });
      }
      try {
        await session.server.close();
      } catch (error) {
        log.warn("Error closing idle per-session MCP Server", {
          sessionId: id,
          error: getLoggableErrorSummary(error),
        });
      }
    }
  }

  private isIdle(session: { lastActiveAt: number }, now: number): boolean {
    return (
      !this.openCalls.isBusy(session) && now - session.lastActiveAt > this.SESSION_IDLE_TIMEOUT_MS
    );
  }

  /**
   * Tell every caller still waiting on this session that the connection is being
   * closed under its call (mt#5879). Without a reply the caller only sees the
   * stream end. Nothing is retried: the call may already have taken effect.
   */
  private async failOpenCalls(
    sessionId: string,
    entry: { transport: NodeStreamableHTTPServerTransport }
  ): Promise<void> {
    const ids = this.openCalls.pendingIds(entry);
    if (ids.length === 0) return;
    const flushed = this.openCalls.whenAllClosed(entry);
    for (const id of ids) {
      try {
        await entry.transport.send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: CLOSED_DURING_CALL_MESSAGE },
        });
      } catch (error) {
        // The stream is gone or was already answered; there is nobody to tell.
        log.debug("Could not send close notice for an open call", {
          sessionId,
          requestId: id,
          error: getLoggableErrorSummary(error),
        });
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      flushed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.CLOSE_REPLY_FLUSH_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Set up request handlers for tools, resources, and prompts on the given
   * Server instance. Called once per Server — once from the constructor for
   * stdio, and once per HTTP session via createConfiguredServer.
   */
  /**
   * Register all request handlers on a Server instance.
   *
   * mt#1705: `sessionKey` is captured in the CallTool handler closure so each
   * session's tool calls increment that session's counter (not a process-wide
   * one). Stdio passes `STDIO_SESSION_KEY`; HTTP passes a per-session UUID
   * generated in `handleHttpRequest`.
   */
  private setupRequestHandlers(server: Server, sessionKey: string): void {
    // List tools
    server.setRequestHandler("tools/list", async (request, ctx) => {
      this.diag.captureRequest("tools/list", request, ctx);
      // mt#1779: dedupe by ToolDefinition identity (dual-registration in
      // `addTool` puts the same tool object under both dotted and underscored
      // keys). Whether to emit the underscored alias is feature-detected from
      // the client's `clientInfo.name` reported during `initialize` —
      // `shouldEmitDesktopAliases` defaults to false for non-Claude clients so
      // the canonical dotted wire contract is preserved. Claude clients
      // (clientInfo.name starts with "claude") see the underscored form that
      // passes their strict frontend validator regex.
      const clientInfo = server.getClientVersion() as { name?: string } | undefined;
      const emitDesktop = shouldEmitDesktopAliases(clientInfo);
      const seen = new Set<ToolDefinition>();
      // mt#4854: SDK v2 types `Tool.inputSchema` as `{ type: "object"; properties?; required? }`
      // (with a catchall) where v1 accepted a bare `object`, so the emitted shape now has to
      // say so. `ToolDefinition.inputSchema` stays `object` — its callers pass a JSON Schema
      // built elsewhere — hence the cast at the emit site rather than a contract change.
      //
      // The `{ type: "object" }` fallback replaces v1's `{}`, and that is NOT a wire change:
      // the only production `addTool` caller is `command-mapper.ts:508`, which always supplies
      // `inputSchema` — either a converted Zod JSON Schema or the
      // `{ type: "object", properties: {}, additionalProperties: true }` default initialized at
      // `command-mapper.ts:375`. The fallback is unreachable on that path. It is corrected
      // rather than cast away because a bare `{}` was never spec-valid — the Tool schema has
      // always required `type: "object"`, and v1's looser typing simply never said so.
      type EmittedInputSchema = { type: "object" } & Record<string, unknown>;
      const tools: Array<{
        name: string;
        description: string;
        inputSchema: EmittedInputSchema;
      }> = [];
      for (const tool of this.tools.values()) {
        if (seen.has(tool)) continue;
        seen.add(tool);
        tools.push({
          name: emitDesktop ? toClaudeDesktopName(tool.name) : tool.name,
          description: tool.description,
          inputSchema: (listedSchema(tool, clientInfo) ?? { type: "object" }) as EmittedInputSchema,
        });
      }
      return { tools };
    });

    // Call tool
    server.setRequestHandler("tools/call", async (request, ctx) => {
      this.diag.captureRequest("tools/call", request, ctx);
      // Only true `drain()` (SIGTERM/SIGINT graceful shutdown) sets `draining`
      // — staleness-exit sets `pendingStaleExit` instead, deliberately NOT
      // that flag, so a tool call arriving during the EARLY staleness drain
      // window is served normally instead of being rejected here (mt#2830).
      // `exitCommitted`, in contrast, IS checked here: once the exit decision
      // is taken (the idle gap is observed, or the hard cap elapses) there is
      // a short flush-buffer gap before process.exit(0) actually fires, and a
      // request admitted into THAT gap would be killed mid-execution rather
      // than cleanly rejected — worse than the original -32603 bug. See the
      // `exitCommitted` field comment and `scheduleStaleExitAfterDrain` for
      // where it is set (mt#2830 R1 fix).
      if (this.draining || this.exitCommitted) {
        throw new Error("Server is shutting down");
      }

      // mt#1705: count tool calls for process-role classification at disconnect
      // time. Incremented before the tool runs so the count is accurate even if
      // the handler throws. Per-session counter (keyed by `sessionKey` captured
      // in this handler's closure) — so HTTP sessions classify independently
      // and one session's tool call doesn't inflate another's count. This is
      // the discriminating signal: 0 calls → "helper" (harness helper / hook
      // spawner / probe), 1+ calls → "main_session".
      // mt#1715: skip increment after clean shutdown to prevent repopulating
      // an already-evicted counter during the 200ms exit delay or signal drain.
      if (!this.disconnectTracker.isCleanShutdownInitiated()) {
        this.disconnectTracker.incrementToolCallCount(sessionKey);
      }

      const trackingId = this.nextRequestId++;
      const call = trackCall(request.params, this.tools.get(request.params.name)?.inputSchema);
      this.inFlightRequests.set(trackingId, call.tracked);
      const endActivity = this.activity.begin(request.params.name);

      // Resolve agentId once per tool call — used for last-touched-by semantics
      const extras = ctx as RequestExtras | undefined;
      const callerIdentity = this.resolveCallerIdentity(server, extras, sessionKey);
      let agentId = callerIdentity.agentId;

      // mt#1884: per-tool dispatch latency instrumentation (flat Braintrust event).
      // Start timestamp captured at dispatch entry; the event is emitted once in the
      // `finally` below so it fires on both success and error paths. `outcome` defaults
      // to "error" and is flipped to "success" immediately before the successful return;
      // `error_class` is captured in the inner catch. This is the Phase-1 flat-event
      // level of the mt#1778 trace-shape program (Phase-2 turn/step spans = mt#1837,
      // which must first extend the flat-only shared emitter).
      const dispatchStartMs = Date.now();
      let dispatchOutcome: "success" | "error" = "error";
      let dispatchErrorClass: string | undefined;

      try {
        const tool = this.tools.get(request.params.name);
        if (!tool) {
          throw new Error(`Tool '${request.params.name}' not found`);
        }

        reportCodexCall(server, extras, tool.name, this.options.onCodexCallDiagnostic);

        try {
          // Drift gate: refuse mutating tools when the server is stale.
          // Read-only tools (mutating === false or unset) are allowed through.
          this.checkDriftGate(tool);

          // mt#1751: await DI initialization before dispatching to the tool
          // handler. The MCP `initialize` handshake completes before DI runs
          // in stdio mode (so the server appears connected fast); the first
          // DI-dependent tool call pays the cost. After the first await
          // resolves, the promise is settled and subsequent awaits are O(1).
          //
          // mt#1962: prefer `initController.awaitReady()` when set — it adds
          // demand-driven retry so a transient init failure recovers on the
          // next tool call (subject to backoff). Falls back to `initPromise`
          // for callers using the legacy single-attempt API (tests).
          //
          // Tools that declare `requiresInit: false` skip the await — this
          // gates the latency to DI-dependent tools only, so read-only
          // debug tools (`debug_echo`, `debug_listMethods`) respond
          // immediately even if init is still in flight. The DI-free
          // allowlist is checked against the resolved tool's CANONICAL
          // (dotted) name, not the request-provided name — so Claude
          // Desktop clients invoking via the underscored alias (mt#1779
          // dual-registration) still hit the fast path.
          const requiresInit = tool.requiresInit !== false && !DI_FREE_TOOL_NAMES.has(tool.name);
          if (requiresInit) {
            if (this.initController) {
              await this.initController.awaitReady();
            } else if (this.initPromise) {
              await this.initPromise;
            }
          }

          // mt#1792: lazy handler resolution. Resolve the getHandler thunk on
          // first call and cache the result back onto tool.handler so subsequent
          // calls use the resolved function directly (O(1) cached path).
          // Handler resolution happens AFTER initPromise so DI services are
          // available before the first handler module is loaded.
          //
          // PR #1103 R1 NON-BLOCKING: memoize the in-flight thunk resolution on
          // `tool.__resolving` so concurrent first calls share a single
          // `getHandler()` invocation (no redundant heavy module loads under
          // parallel load). On rejection, the sentinel is cleared so a
          // subsequent retry can re-attempt resolution.
          if (!tool.handler && tool.getHandler) {
            if (!tool.__resolving) {
              const thunk = tool.getHandler;
              tool.__resolving = thunk().catch((err) => {
                tool.__resolving = undefined;
                throw err;
              });
            }
            tool.handler = await tool.__resolving;
            tool.__resolving = undefined;
          }
          if (!tool.handler) {
            throw new Error(`Tool '${request.params.name}' has no handler or getHandler`);
          }

          // mt#2677: build a progress reporter bound to this request's
          // transport when the caller opted in via _meta.progressToken.
          const progressToken = (request.params as { _meta?: { progressToken?: string | number } })
            ._meta?.progressToken;
          const progress = call.progress(buildProgressReporter(progressToken, ctx.mcpReq.notify));

          // Inject the resolved caller agentId as `callerActorId` for the tools that
          // need caller identity (mt#3121, extended mt#4408). Two consumers, two reasons:
          //   - tasks.dispatch-recover EXCLUDES the caller's own task-grain presence claims
          //     from its contested check, so a caller is never flagged as its own peer.
          //   - observability.calibration-review takes its concurrency claim AS the caller.
          //     Without this, `resolveActorId` falls back to harness env vars the long-lived
          //     MCP server process does not have, and every MCP-invoked pass runs unclaimed.
          // Membership is EXACT, never a substring, and is tested against the RESOLVED
          // `tool.name` (mt#4827) — the REGISTERED name, never the wire alias — so the
          // Set carries one spelling per tool and an alias-calling client still matches.
          // The server overwrites any caller-supplied value, so it cannot be spoofed.
          if (CALLER_ACTOR_ID_TOOL_NAMES.has(tool.name)) {
            const injectedArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
            // mt#5989: on the claude.ai connector, throws unless a Code chat's hook vouches.
            const clientName = server.getClientVersion()?.name;
            const caller = { clientName, tool: tool.name, args: injectedArgs, agentId, extras };
            agentId = injectCaller(caller);
            request.params.arguments = injectedArgs;
          }

          // mt#4451: capabilities scoped to the connection that made THIS call.
          // `server` is this handler's own connection — `setupRequestHandlers`
          // takes it as a parameter and `createServer` registers the handler on
          // the same instance it just built, so no plumbing is needed to obtain
          // it. Built per request rather than per connection because the SDK
          // populates `getClientCapabilities()` during `initialize`, which may
          // not have completed when the connection was created.
          //
          // This replaces a process-wide lookup: under ADR-038's shared daemon
          // every conversation registers into one process, so asking "does ANY
          // connection support elicitation" let one connected client decide
          // routing for asks filed by every other, and dispatch to an arbitrary
          // one of them. `connectionTracker` still answers the fleet-wide
          // question, under a name that says so.
          const callerCapabilities: ClientCapabilityRegistry =
            new SingleConnectionCapabilityRegistry(server);

          const { handler } = tool;
          const result = await this.restart.run(() =>
            handler(
              request.params.arguments || {},
              progress,
              callerCapabilities,
              clientCancelSignal(ctx.mcpReq.signal)
            )
          );

          // Write agentId to any touched session record (fire-and-forget, non-blocking)
          this.writeAgentIdToSession(request.params.arguments || {}, agentId).catch((err) => {
            log.debug("agentId session update failed (non-blocking)", {
              error: getLoggableErrorSummary(err),
              tool: request.params.name,
            });
          });

          // mt#2562: Write task-grain presence claim (fire-and-forget, session-independent).
          // Fires whenever args.task or args.taskId is present — no Minsky session required.
          // mt#3889: except for presence-READ tools, which must not refresh the very
          // claims they were asked to report.
          // mt#5326: reads and the filer's own follow-ups write no claim
          // (`presence-claim-policy.ts`). Record the create FIRST so a follow-up
          // racing this response already finds it.
          if (isTaskCreateTool(tool.name)) {
            const createdId = createdTaskIdOf(result);
            const createdSubject = createdId ? normalizeTaskSubjectId(createdId) : null;
            if (createdSubject) {
              this.taskCreationLedger.record(createdSubject, agentId, Date.now());
            }
          }
          this.claimWrites.follow(
            this.writeTaskClaim(
              request.params.arguments || {},
              agentId,
              tool.readsPresence,
              tool.name,
              isPreviewCall(request.params.arguments || {}, tool.inputSchema)
            ),
            request.params.name
          );

          // mt#2284: Write session-grain runtime-attachment claim (fire-and-forget).
          // Session-SCOPED (unlike writeTaskClaim) — requires a resolvable session,
          // same resolution priority as writeAgentIdToSession.
          this.writeSessionAttachment(request.params.arguments || {}, agentId).catch((err) => {
            log.debug("session attachment write failed (non-blocking)", {
              error: getLoggableErrorSummary(err),
              tool: request.params.name,
            });
          });

          // Convert result to proper MCP tool response format
          let responseText: string;

          if (typeof result === "string") {
            responseText = result;
          } else if (Array.isArray(result)) {
            responseText = JSON.stringify(result, null, 2);
          } else if (typeof result === "object" && result !== null) {
            responseText = JSON.stringify(result, null, 2);
          } else {
            responseText = String(result);
          }

          // mt#4749: bound the response text BEFORE it is embedded in the
          // `content` block below. This is the single point both the
          // stdio-direct (`mcp start`) transport and the ADR-038 shared-daemon
          // transport funnel through, so it catches an oversized tool result
          // regardless of which transport carries it onward — including the
          // direct-stdio path `src/mcp/shim/response-bound.ts`'s cap never
          // sees. See `response-size-guard.ts` for the full rationale.
          responseText = boundToolResponseText(
            responseText,
            request.params.name,
            this.responseSizeGuardDeps
          );

          // Check for staleness after building the response — trigger fires
          // notification + clean exit after the current response is returned.
          this.checkForNewCode(server);

          // mt#4938 SC1: request-driven prod-state cache refresh trigger — the second
          // writer's tool-path leg, sitting beside the staleness check above. Debounced
          // (60s) and single-flight internally, so this call is cheap on every tool
          // dispatch: no file read unless the debounce window has elapsed, and no DB
          // round trip unless that read finds the cache stale. Never awaited — a broken
          // or slow refresh must never delay the tool response it rides along on.
          this.getProdStateTouchRefresher()?.touch();

          // mt#1588 spike: memory enrichment middleware. For allowlisted tools,
          // append a second `{type:"text"}` content block carrying top-K
          // memory_search results. No-op for non-allowlisted tools, when the
          // memoryService is unset, or when the env-var kill switch is set
          // (used by the benchmark script). Errors and degraded results are
          // silently dropped — enrichment must never break the tool call.
          // mt#4526 SC2 asks that EVERY awaited enrichment step on this path be bounded.
          // This one already is, and deliberately not by us: `enrichToolResponse` races
          // its own `MINSKY_MCP_MEMORY_ENRICHMENT_TIMEOUT_MS` deadline (5s default,
          // `memory-enrichment.ts:83`) internally. Wrapping a SECOND, shorter bound around
          // it would make that configurable timeout dead code and emit a duplicate late
          // log after the request had already returned — the wrapper-below-inner-timeout
          // corollary in `decision-defaults.mdc §Thresholds`, which this task cites about
          // postgres-js and then nearly repeated here. Caught in PR #3301 review.
          // mt#4827: pass the RESOLVED `tool.name` (canonical, dotted), not
          // `request.params.name` (the raw wire name). `ENRICHMENT_ALLOWLIST` holds
          // dotted names, and `tools/list` advertises the UNDERSCORED alias by default
          // (`shouldEmitDesktopAliases`), so a wire-name test can never match. Same
          // idiom as `DI_FREE_TOOL_NAMES` above.
          const enrichmentBlock = await enrichToolResponse(
            tool.name,
            request.params.arguments || {},
            this.memoryService
          );

          // mt#1661 v0: wake-enrichment middleware. For allowlisted tools, drains
          // undelivered wake_pending rows for the calling session and appends a
          // `<wake-events>` content block. No-op when the wakeService /
          // sessionResolver are unset, the tool is not allowlisted, the caller
          // carried no resolvable session arg, or there were no pending wakes.
          // Errors are logged at `wake.enrichment.failed` and suppressed —
          // enrichment failure must NEVER break the underlying tool call.
          // mt#4476: also pass the caller's conversation-grain identity, so an
          // answered ask reaches the conversation that filed it on ANY tool call
          // rather than only on the five that carry a session argument. Layer 1 is
          // withheld deliberately — it is a process hash, so every conversation on
          // this server would resolve the same value and drain each other's wakes.
          // mt#4827: `tool.name`, not `request.params.name` — see the note on the
          // memory-enrichment call above. This one was not merely latent: the
          // session-keyed leg has never fired in production, because every recorded
          // client calls via the underscored alias while the allowlist holds only
          // dotted names. `pr.watch` wakes are addressed by `parentSessionId` alone
          // (`wake-on-respond.ts` §addressing key), so this leg is their ONLY route.
          const wakeBlock = await enrichWakeResponse(
            tool.name,
            request.params.arguments || {},
            this.wakeService,
            this.wakeSessionResolver,
            {
              // mt#5446: keyed on scope as well as layer — see isConversationGrain.
              callerAgentId: isConversationGrain(callerIdentity)
                ? callerIdentity.agentId
                : undefined,
            }
          );

          // Return MCP-compliant tool response
          dispatchOutcome = "success";
          return {
            content: [
              {
                type: "text",
                text: responseText,
              },
              ...(enrichmentBlock ? [enrichmentBlock] : []),
              ...(wakeBlock ? [wakeBlock] : []),
              // A compile of this checkout that failed after HEAD moved is said once, on the
              // next response that goes out, with the command to run by hand. Its own block,
              // so the tool's result stays what the tool returned.
              ...this.compileOnHeadMove.warningBlocks(),
            ],
          };
        } catch (error) {
          dispatchErrorClass = error instanceof Error ? error.name : typeof error;
          // mt#1831: surface the underlying `.cause` chain so operators can
          // discriminate stale-connection failures (ECONNRESET, Connection
          // terminated) from real DB errors (schema mismatch, constraint
          // violation). DrizzleQueryError stashes the driver error on
          // `.cause` but only surfaces "Failed query: <SQL>" via `.message`.
          const wireMessage = getErrorMessageWithCause(error);
          log.error("Tool execution failed", {
            tool: request.params.name,
            error: wireMessage,
          });

          // Check for staleness on error path too — trigger fires notification
          // + clean exit after the error is thrown to the caller.
          this.checkForNewCode(server);

          // Preserve structured McpError instances (e.g. StructuredMcpError with
          // machine-readable data payload) so the SDK propagates `code` and `data`
          // to the caller intact. Plain Error objects are wrapped as before, but
          // mt#1831 PR #1113 R1 NON-BLOCKING: preserve the original error via the
          // ES2022 `cause` option so downstream handlers can still inspect machine-
          // readable fields (driver code, sub-error chain) even though the
          // user-facing message is the flattened wireMessage string.
          if (error instanceof ProtocolError) {
            throw error;
          }
          throw new Error(`Tool execution failed: ${wireMessage}`, { cause: error });
        }
      } catch (dispatchError) {
        // mt#1884: capture error_class for pre-dispatch throws (e.g. unknown tool)
        // that bypass the inner catch, so the emitted latency event's error shape is
        // consistent across all failure paths. The inner catch already sets
        // dispatchErrorClass on the handler-throw path; only fill it when still unset.
        if (dispatchErrorClass === undefined) {
          dispatchErrorClass =
            dispatchError instanceof Error ? dispatchError.name : typeof dispatchError;
        }
        throw dispatchError;
      } finally {
        this.inFlightRequests.delete(trackingId);
        endActivity();

        // mt#1884: emit the per-tool dispatch latency event (fire-and-forget).
        // `void` preserves the handler's control flow; the shared emitter never
        // throws and silently no-ops when Braintrust is unconfigured (e.g. CI).
        const dispatchDurationMs = Date.now() - dispatchStartMs;
        void this.emitDispatchEvent({
          output: {
            tool_name: request.params.name,
            duration_ms: dispatchDurationMs,
            outcome: dispatchOutcome,
            ...(dispatchErrorClass ? { error_class: dispatchErrorClass } : {}),
          },
          metadata: {
            request_id: String(trackingId),
            // The session/peer dimension (active-sessions count) is deferred to
            // mt#2289, which designs it deliberately; a per-connection identifier
            // is intentionally NOT emitted here (reviewer note on PR #2200).
            source: "minsky.mcp.server",
            timestamp: new Date(dispatchStartMs).toISOString(),
          },
        });
      }
    });

    // List resources
    server.setRequestHandler("resources/list", async (request, ctx) => {
      this.diag.captureRequest("resources/list", request, ctx);
      return {
        resources: Array.from(this.resources.values()).map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          description: resource.description,
        })),
      };
    });

    // Read resource
    server.setRequestHandler("resources/read", async (request, ctx) => {
      this.diag.captureRequest("resources/read", request, ctx);
      const resource = this.resources.get(request.params.uri);
      if (!resource) {
        throw new Error(`Resource '${request.params.uri}' not found`);
      }

      try {
        const content = await resource.handler(request.params.uri);
        return {
          contents: [
            {
              uri: request.params.uri,
              mimeType: "text/plain",
              text: typeof content === "string" ? content : JSON.stringify(content),
            },
          ],
        };
      } catch (error) {
        log.error("Resource read failed", {
          uri: request.params.uri,
          error: getLoggableErrorSummary(error),
        });
        throw new Error(`Resource read failed: ${getErrorMessage(error)}`);
      }
    });

    // List prompts
    server.setRequestHandler("prompts/list", async (request, ctx) => {
      this.diag.captureRequest("prompts/list", request, ctx);
      return {
        prompts: Array.from(this.prompts.values()).map((prompt) => ({
          name: prompt.name,
          description: prompt.description,
        })),
      };
    });

    // Get prompt
    server.setRequestHandler("prompts/get", async (request, ctx) => {
      this.diag.captureRequest("prompts/get", request, ctx);
      const prompt = this.prompts.get(request.params.name);
      if (!prompt) {
        throw new Error(`Prompt '${request.params.name}' not found`);
      }

      try {
        const result = await prompt.handler(request.params.arguments || {});
        return {
          description: prompt.description || `Generated prompt: ${prompt.name}`,
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: typeof result === "string" ? result : JSON.stringify(result),
              },
            },
          ],
        };
      } catch (error) {
        log.error("Prompt generation failed", {
          prompt: request.params.name,
          error: getLoggableErrorSummary(error),
        });
        throw new Error(`Prompt generation failed: ${getErrorMessage(error)}`);
      }
    });
  }

  /**
   * Set (or replace) the DI container after construction.
   * Called from start-command.ts after registerAllTools() completes.
   */
  setContainer(container: AppContainerInterface): void {
    this.container = container;
  }

  /**
   * Set the memory service used by the mt#1588 spike enrichment middleware.
   * Optional — when unset, the middleware is a no-op. Called from the MCP
   * start command after `registerAllTools` resolves the persistence provider.
   *
   * @see mt#1588 — spike that introduces this surface
   */
  setMemoryService(service: MemoryServiceSurface): void {
    this.memoryService = service;
  }

  /**
   * Set the memory bundle appended to the `instructions` of every SDK Server
   * created from now on (mt#5325). Used when the bundle could not be composed
   * at boot because persistence was down; HTTP sessions opened after recovery
   * get it. A stdio server built in the constructor keeps what it was given,
   * since its handshake has already happened.
   */
  setInstructionsBundle(bundle: string): void {
    this.instructionsBundle = bundle;
  }

  /**
   * Set the wake-pending service + session resolver used by the mt#1661 v0
   * wake-enrichment middleware. Optional — when unset, the middleware is a
   * no-op. Called from the MCP start command after the persistence provider
   * resolves.
   *
   * @see mt#1661 — v0 short-term bridge
   * @see mt#1506 — long-term InterfaceBinding model that retires this v0
   */
  setWakeService(service: WakeServiceSurface, sessionResolver: WakeSessionResolver): void {
    this.wakeService = service;
    this.wakeSessionResolver = sessionResolver;
  }

  /**
   * mt#1751: Set the DI initialization promise.
   *
   * When set, every CallTool dispatch awaits this promise before invoking the
   * tool handler. The MCP `initialize` handshake and `tools/list` do NOT await
   * it (they don't need persistence), so the server can become responsive
   * immediately while DI runs in the background.
   *
   * The promise must complete in finite time and must not be cancellable —
   * tool handlers depend on the container being fully resolved. If init
   * fails, the rejection propagates to the first tool call.
   *
   * Called from `src/commands/mcp/start-command.ts` for stdio mode after
   * `registerAllTools` returns but before `server.start()` resolves.
   */
  setInitPromise(p: Promise<void>): void {
    this.initPromise = p;
    // mt#1962: symmetric mutual exclusivity — setInitPromise clears any
    // previously-set controller, mirroring setInitController clearing
    // initPromise. This prevents the silent-ignore failure mode where
    // both fields are populated and the controller branch wins
    // unconditionally in the CallTool handler.
    this.initController = null;
  }

  /**
   * mt#1962: Set the DI initialization controller for stdio mode.
   *
   * When set, every CallTool dispatch calls `initController.awaitReady()`
   * before invoking the tool handler. The controller is responsible for
   * retrying transient init failures (subject to its own backoff policy);
   * a single rejected attempt no longer poisons the daemon.
   *
   * Clears any previously-set `initPromise` so the controller is the
   * single source of truth (symmetric with `setInitPromise` clearing
   * `initController`).
   *
   * Called from `src/commands/mcp/start-command.ts` for stdio mode after
   * `registerAllTools` returns but before `server.start()` resolves.
   */
  setInitController(controller: InitController): void {
    this.initController = controller;
    this.initPromise = null;
  }

  /**
   * Resolve the caller's agentId from MCP request extras.
   * Uses the priority resolver: Layer 2 (_meta declared, an ordered key list)
   * > Layer 1 (ascribed). Reads clientInfo from the underlying SDK server for
   * Layer 1 kind normalization.
   *
   * `server` is the Server instance handling this specific request — for HTTP,
   * each session has its own Server and thus its own clientVersion.
   */
  private resolveCallerAgentId(server: Server, extras: RequestExtras | undefined): string {
    return this.resolveCallerIdentity(server, extras).agentId;
  }

  /**
   * As {@link resolveCallerAgentId}, but keeps the LAYER alongside the id.
   *
   * The layer is what tells a conversation-SCOPED identity (Layer 2/3 — declared in
   * `_meta`, or stamped there by the stdio proxy) apart from an ascribed Layer 1
   * process hash. Callers that address something to a conversation need that
   * distinction; callers that only need a "who touched this last" label do not,
   * which is why the plain wrapper above still exists.
   */
  private resolveCallerIdentity(
    server: Server,
    extras: RequestExtras | undefined,
    sessionKey?: string
  ): { agentId: string; layer: 1 | 2 | 3; parsed: ParsedAgentId } {
    let clientInfoName: string | undefined;
    try {
      const clientVersion = server.getClientVersion();
      clientInfoName = (clientVersion as { name?: string })?.name;
    } catch {
      // getClientVersion() may throw if called before initialize completes
    }
    const resolved = resolveAgentIdWithLayer({
      extras,
      clientInfo: clientInfoName ? { name: clientInfoName } : undefined,
      declaredKeys: buildDeclaredIdentityKeys(this.options.protocolConversationIdKey),
      // mt#5446: see layer1ConnectionKeyFor — per-connection for HTTP, none for stdio.
      connectionKey: layer1ConnectionKeyFor(sessionKey),
      onFallback: (event) => this.reportIdentityFallback(event),
    });
    return { agentId: resolved.agentId, layer: resolved.layer, parsed: resolved.parsed };
  }

  /**
   * Log a resolution that fell through every declared key to Layer 1 (mt#3986).
   *
   * Layer 1 is a hash of (hostname, user, pid, start-time) — ADR-006 itself
   * says it is "not a conversation-scoped distinction" — so this line is the
   * moment presence claims, dispatch attribution and attention accounting stop
   * being conversation-scoped. Before this existed, that transition was
   * completely silent and only inferable later from bad attribution data.
   *
   * Rate policy lives here rather than in the resolver: a non-cooperating
   * client falls back on EVERY tool call, so the first occurrence of each
   * distinct Layer 1 id warns and the rest go to debug. Layer 1 ids are stable
   * per connection, which makes that one warning per client rather than one per
   * call.
   */
  private reportIdentityFallback(event: IdentityFallbackEvent): void {
    const isFirst = !this.reportedIdentityFallbacks.has(event.agentId);
    if (isFirst) {
      // Clear rather than stop adding when the cap is reached. Both bound the
      // memory; only this one keeps the mechanism alive — a set that fills and
      // then refuses new entries would warn about the FIRST N clients a daemon
      // ever saw and go permanently silent about every one after, which is the
      // silent degradation this whole task exists to end. Clearing costs a
      // periodic repeat warning for a still-connected client instead.
      if (this.reportedIdentityFallbacks.size >= IDENTITY_FALLBACK_REPORT_CAP) {
        this.reportedIdentityFallbacks.clear();
      }
      this.reportedIdentityFallbacks.add(event.agentId);
    }

    const detail = identityFallbackLogDetail(event);
    this.identityFallbackObserver?.(detail, isFirst);

    if (isFirst) {
      log.warn(
        "Agent identity fell back to Layer 1 (ascribed): no declared conversation identity on this request",
        detail
      );
    } else {
      log.debug("Agent identity resolved at Layer 1 (ascribed)", detail);
    }
  }

  /**
   * Write the resolved agentId to the session record for any session touched by this tool call.
   * Implements last-touched-by semantics — every session mutation updates agentId.
   *
   * Session identifier extraction priority:
   *   1. args.session / args.sessionId  — direct session name
   *   2. args.task / args.taskId        — look up session by task id
   *
   * This runs fire-and-forget (caller catches errors). Failures are logged at debug level
   * and never surface to the MCP caller — identity tracking is best-effort.
   */
  private async writeAgentIdToSession(
    args: Record<string, unknown>,
    agentId: string
  ): Promise<void> {
    if (!this.container) return;

    // Extract session name from args
    const sessionName =
      (typeof args.session === "string" ? args.session : undefined) ||
      (typeof args.sessionId === "string" ? args.sessionId : undefined);

    if (sessionName) {
      await this.updateSessionAgentId(sessionName, agentId);
      return;
    }

    // Fall back to task-based lookup
    const taskId =
      (typeof args.task === "string" ? args.task : undefined) ||
      (typeof args.taskId === "string" ? args.taskId : undefined);

    if (taskId && this.container.has("sessionProvider")) {
      const sessionProvider = this.container.get(
        "sessionProvider"
      ) as import("@minsky/domain/session/types").SessionProviderInterface;
      // Normalize taskId: strip "mt#" prefix to match storage format
      const storageTaskId = taskId.replace(/^mt#/i, "");
      const record = await sessionProvider.getSessionByTaskId(storageTaskId);
      if (record) {
        await this.updateSessionAgentId(record.sessionId, agentId);
      }
    }
  }

  /**
   * Call sessionProvider.updateSession() to write agentId to a session record.
   */
  private async updateSessionAgentId(sessionName: string, agentId: string): Promise<void> {
    if (!this.container?.has("sessionProvider")) return;
    const sessionProvider = this.container.get(
      "sessionProvider"
    ) as import("@minsky/domain/session/types").SessionProviderInterface;
    await sessionProvider.updateSession(sessionName, { agentId });
    log.debug("agentId written to session record", { session: sessionName, agentId });
  }

  /**
   * mt#2562: Set the presence claim repository. Called from the MCP start command
   * after the persistence provider resolves. When unset, `writeTaskClaim` is a no-op.
   */
  /**
   * Receive the exact detail the Layer-1 fallback reporter logs (mt#5326).
   * Called before the log line, with whether this is the first report of that
   * id. Diagnostics and tests only; the log line is unaffected.
   */
  setIdentityFallbackObserver(
    observer: ((detail: IdentityFallbackLogDetail, isFirst: boolean) => void) | undefined
  ): void {
    this.identityFallbackObserver = observer;
  }

  setPresenceClaimRepository(repo: PresenceClaimRepository): void {
    this.presenceClaimRepo = repo;
  }

  /** What no caller of a tool waits for; a test does. */
  readonly claimWrites = new ClaimWrites();

  /**
   * mt#2562: Write a task-grain presence claim for the current actor.
   * Session-independent: fires whenever args.task or args.taskId is present,
   * regardless of whether a Minsky workspace session exists.
   *
   * Runs fire-and-forget (caller catches errors). Failures are logged at debug
   * level and never surface to the MCP caller — presence tracking is best-effort.
   *
   * mt#2567: builds the presence repo per-call from the container when the
   * one-shot setPresenceClaimRepository() fast-path was not fired (e.g. on
   * proxy/staleness-respawned servers). Mirrors the buildAskRepository pattern.
   */
  private async writeTaskClaim(
    args: Record<string, unknown>,
    actorId: string,
    readsPresence?: boolean,
    toolName?: string,
    preview?: boolean,
    nowMs: number = Date.now()
  ): Promise<void> {
    // mt#3889: a presence READ must not write presence — an observation that
    // mutates what it observes cannot answer the question it was asked.
    // Concretely, `tasks.claims.list` is step 0 of the collision probe in
    // `user-preferences.mdc §Probe before claiming a shared resource`; before
    // this exemption, probing task T upserted a claim on T, so a long-stale
    // claim reported `stale: false` — the probe manufactured the freshness it
    // was checking for (measured 2026-08-09: two reads 3 minutes apart, no
    // other actor, each moving `lastRefreshedAt` to its own timestamp).
    //
    // mt#3903: the flag arrives from the TOOL (`CommandDefinition.readsPresence`
    // → command-mapper → the registered tool), not from a name matched against
    // a list in this file. Checked before the repo is resolved so the probe
    // costs nothing it did not already cost.
    if (readsPresence) return;

    const taskId =
      (typeof args.task === "string" ? args.task : undefined) ||
      (typeof args.taskId === "string" ? args.taskId : undefined);

    if (!taskId) return;

    // Canonicalize the task id so the write path and the read path
    // (tasks.claims.list) key on the SAME subject_id — `mt#2562`, `2562`, and
    // `MT-2562` must not fragment into distinct rows (PR #1755 R1).
    const subjectId = normalizeTaskSubjectId(taskId);
    if (!subjectId) return;

    // mt#5326: a read is not work, and neither is the filer finishing its
    // filing. A call with no tool name (direct callers) classifies as
    // `unclassified` and still writes.
    const decision = decideTaskClaim({
      toolName: toolName ?? "",
      readsPresence,
      preview,
      actorId,
      creation: this.taskCreationLedger.get(subjectId),
      nowMs,
    });
    if (!decision.write) {
      log.debug("presence claim skipped", { taskId, actorId, reason: decision.reason });
      return;
    }

    const repo = await this.getPresenceClaimRepo();
    if (!repo) return;

    // `args` is passed so the stamp honours the tool call's own workspace/repo
    // over the daemon's cwd (mt#5155) — on the shared daemon the cwd is the
    // spawner's, not this caller's.
    const projectId = await this.resolveProjectIdBestEffort(args);

    await repo.upsertClaim({
      subjectKind: "task",
      subjectId,
      actorId,
      ccConversationId: this.resolveCcConversationId(actorId),
      projectId,
    });

    log.debug("presence claim written", { taskId, actorId });
  }

  /**
   * The conversation a presence claim was written from (mt#3945).
   *
   * Derived from the caller's already-resolved `actorId`, which ADR-006 makes
   * the conversation-grain identity key — the same value the collision probe,
   * dispatch attribution and the workspace links all join on. Deriving means
   * `cc_conversation_id` cannot disagree with `actor_id`: for a
   * conversation-scoped actor the column IS the `conv:` segment, so the two
   * agree by construction rather than by both being read from the same place at
   * the same moment.
   *
   * Both writers previously read an env var instead, and each read a different
   * one. `writeTaskClaim` read `CC_CONVERSATION_ID`, which nothing sets — zero
   * of 6076 task rows ever carried a value. `writeSessionAttachment` read
   * `CLAUDE_CODE_SESSION_ID`, which Claude Code does set, but only into the
   * server process's environment AT SPAWN: a `/clear`, resume or fork changes
   * the conversation without respawning MCP servers, so the value goes stale
   * and stays stale for the life of the process (mt#3900, the same defect one
   * field over). Their apparent 88-of-88 agreement was two fields being wrong
   * together, not a correctness property.
   *
   * The env read survives ONLY as a last resort for a Layer-1 (`unknown:hash:`)
   * actor, where `actorId` names no conversation and this is the sole remaining
   * signal — 113 rows in prod. It is spawn-frozen there for exactly the reason
   * above, which is a floor, not a fix: the real remedy is for such callers to
   * reach Layer 2/3 so `actorId` carries the conversation. Deliberately NOT
   * consulted otherwise, and deliberately not a second opinion — a per-process
   * env read is the parallel identity source this change exists to retire, and
   * under a shared local daemon (ADR-038) it would be one value shared across
   * every conversation at once.
   */
  private resolveCcConversationId(actorId: string): string | undefined {
    // Ambient precedence, for the Layer-1 path only: CLAUDE_CODE_SESSION_ID
    // first, CC_CONVERSATION_ID second. Unifying two writers that read
    // different variables forces a choice, and this one is deliberate rather
    // than incidental — ADR-006 §Phase 2 names CLAUDE_CODE_SESSION_ID as the
    // variable Claude Code actually sets, and it is the only one of the two
    // ever observed populated (201 of 202 session rows; CC_CONVERSATION_ID has
    // never produced a value in 6076 task rows). A setup exporting both to
    // DIFFERENT values is a misconfiguration rather than a supported mode, so
    // it is surfaced once per process rather than silently resolved.
    const harnessValue = process.env.CLAUDE_CODE_SESSION_ID;
    const legacyValue = process.env.CC_CONVERSATION_ID;
    if (
      !this.warnedAmbientConversationConflict &&
      harnessValue &&
      legacyValue &&
      harnessValue !== legacyValue
    ) {
      this.warnedAmbientConversationConflict = true;
      log.warn("CLAUDE_CODE_SESSION_ID and CC_CONVERSATION_ID disagree", {
        using: "CLAUDE_CODE_SESSION_ID",
      });
    }

    return resolvePresenceConversationId(actorId, harnessValue ?? legacyValue);
  }

  /**
   * mt#4938 SC1: lazily build (and cache) the tool-path prod-state refresh trigger once the
   * container exposes a persistence provider.
   *
   * Unlike {@link getPresenceClaimRepo} below — rebuilt per call, resilient to a mid-life
   * container swap — this one MUST memoize: {@link ProdStateTouchRefresher} holds
   * `lastDecisionAtMs` and an in-flight-refresh guard as closure state, so a fresh instance
   * per tool call would silently reset the debounce and single-flight guards on every call,
   * defeating both.
   *
   * Guarded with `container.has("persistence")` rather than a bare `.get()` — a boot that
   * races persistence initialization and throws `Service "persistence" is not available` is
   * exactly the SC2 defect this task fixes on the boot-time call site
   * (`start-command.ts`); repeating that race here, on the per-tool-call path, would
   * reintroduce it under a different name.
   *
   * Loads `./prod-state-boot-refresh` via a DYNAMIC import (mt#4938 PR #3615 R2) — see the
   * comment on the `ProdStateTouchRefresher` type import at the top of this file for why a
   * static one is a regression. This method itself stays SYNCHRONOUS (the hot dispatch path
   * cannot await it): a call before the import resolves, or before persistence is available,
   * returns `null` and is silently a no-op — the same accepted gap this module's doc comment
   * already names ("a daemon that receives no tool calls... the next tool call refreshes it").
   *
   * mt#4938 PR #3615 R3 BLOCKING fix: the import is kicked off UNCONDITIONALLY on the first
   * call — NOT gated behind `container.has("persistence")` — and only the import PROMISE is
   * memoized (`prodStateBootRefreshModule`); the "is persistence available" question is
   * re-asked, fresh, on every single call via `container.has("persistence")`, and a
   * provider-less or failed construction attempt is never cached as a terminal outcome. R2's
   * version gated starting the import behind an already-true `has()` check, and only attempted
   * construction from inside the import's OWN `.then` — a single one-shot callback that ran
   * once, at whatever moment the import happened to resolve. If persistence became available
   * only AFTER that callback had already run (and found it unavailable), no later `touch()`
   * ever got another chance to build the refresher: the memoized promise made
   * `!this.prodStateBootRefreshModule` false forever, so no second `.then` was ever attached.
   * Kicking the import off eagerly and re-checking `has()` on every call removes that single
   * decision point entirely — there is no longer a moment whose outcome gets cached.
   */
  private getProdStateTouchRefresher(): ProdStateTouchRefresher | null {
    if (this.prodStateTouchRefresher) return this.prodStateTouchRefresher;

    if (!this.prodStateBootRefreshModule) {
      this.prodStateBootRefreshModule = import("./prod-state-boot-refresh");
      this.prodStateBootRefreshModule.then(
        (mod) => {
          this.prodStateBootRefreshModuleResolved = mod;
        },
        (err) => {
          log.debug("mcp: prod-state-boot-refresh module load failed", {
            error: getLoggableErrorSummary(err),
          });
          // Allow a LATER call to retry the import rather than being permanently stuck on
          // one failed attempt.
          this.prodStateBootRefreshModule = undefined;
        }
      );
    }

    const mod = this.prodStateBootRefreshModuleResolved;
    if (!mod) return null; // import kicked off but not resolved yet — try again next call

    if (!this.container?.has("persistence")) {
      log.debug("mcp: prod-state tool-path refresher skipped — persistence not yet available");
      return null; // NOT cached — the next call re-checks has(), it does not remember this
    }

    try {
      const persistence = this.container.get("persistence");
      this.prodStateTouchRefresher = mod.createProdStateTouchRefresherForProvider(persistence);
      return this.prodStateTouchRefresher;
    } catch (err) {
      log.debug("mcp: prod-state tool-path refresher unavailable", {
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  /**
   * mt#2284: resolve the presence-claim repository, fast-path or per-call
   * (mirrors the pre-set-vs-container-build pattern buildAskRepository uses).
   * Shared by writeTaskClaim (mt#2562) and writeSessionAttachment (mt#2284).
   */
  private async getPresenceClaimRepo(): Promise<PresenceClaimRepository | null> {
    // Use pre-set repo (fast-path from one-shot startup wiring in start-command.ts),
    // or build per-call from the container (resilient fallback — mirrors
    // buildAskRepository which constructs new DrizzleAskRepository(db) on each call).
    // mt#2567: the one-shot wiring may not complete on proxy/staleness-respawned
    // servers, leaving presenceClaimRepo unset and making every call a no-op.
    let repo: PresenceClaimRepository | null = this.presenceClaimRepo ?? null;
    if (!repo) {
      if (!this.container?.has("persistence")) return null;
      try {
        const persistence = this.container.get("persistence") as {
          getDatabaseConnection?: () => Promise<unknown>;
        };
        if (!persistence.getDatabaseConnection) return null;
        const db = await persistence.getDatabaseConnection();
        if (!db) return null;
        const { buildPresenceClaimRepository } = await import("@minsky/domain/presence/index");
        repo = buildPresenceClaimRepository(db);
        if (!repo) return null;
      } catch {
        return null; // fail silently — presence tracking is best-effort
      }
    }
    return repo;
  }

  /**
   * mt#2284: resolve the caller's project scope, best-effort (shared by
   * writeTaskClaim and writeSessionAttachment). Fails silently — project
   * scope is informational for presence, never a hard requirement.
   *
   * mt#5155: the tool call's own `workspace` / `repo` argument outranks the
   * daemon's cwd — on the shared daemon (ADR-038) that cwd is the spawner's, so
   * a flotato conversation's claims were stamped with minsky's project. An
   * explicit argument that names no project stamps NOTHING (undefined), never
   * the spawner's project and never the read side's nil-uuid sentinel — a
   * presence row is a write, and an unknown project is the honest value.
   */
  private async resolveProjectIdBestEffort(
    args: Record<string, unknown> = {}
  ): Promise<string | undefined> {
    try {
      if (!this.container?.has("persistence")) return undefined;
      const { resolveReadScope } = await import("@minsky/domain/project/read-scope");
      const persistence = this.container.get("persistence") as {
        getDatabaseConnection?: () => Promise<unknown>;
      };
      if (!persistence.getDatabaseConnection) return undefined;
      const rawDb = await persistence.getDatabaseConnection();
      // No cast, and no shape check HERE (mt#4509; PR #3288 R1). The resolver takes
      // `unknown` and validates the handle itself, so a bad one is classified and
      // logged as `invalid-db-handle` in one place. Narrowing at this call site instead
      // would SUPPRESS that log — the handle would silently fail the `if` and vanish,
      // which is the failure mode this task exists to end.
      // A null handle stays silent: persistence not being ready is not a defect.
      if (!rawDb) return undefined;
      const resolution = await resolveReadScope(
        {
          workspace: typeof args.workspace === "string" ? args.workspace : undefined,
          repo: typeof args.repo === "string" ? args.repo : undefined,
        },
        rawDb,
        "mcp.presence"
      );
      return resolution.kind === "scoped" ? resolution.scope : undefined;
    } catch {
      // Fail silently — project scope is informational for presence
    }
    return undefined;
  }

  /**
   * mt#2284: self-registration write path for session runtime-attachment.
   * Fires at the same seam as writeAgentIdToSession — session-SCOPED (unlike
   * writeTaskClaim, which is session-independent): requires a resolvable
   * session (args.session/sessionId directly, or via args.task/taskId lookup).
   *
   * Records/refreshes a `subject_kind = "session"` presence claim keyed on
   * (sessionId, actorId) — repeated activity from the same actor refreshes
   * `registeredAt` (the domain-layer name for `lastRefreshedAt`) rather than
   * appending a duplicate row; a distinct actor (e.g. a subagent attached to
   * the same session workspace) produces its own row (set semantics).
   *
   * Runs fire-and-forget (caller catches errors). Failures are logged at
   * debug level and never surface to the MCP caller — attachment tracking is
   * best-effort, matching writeAgentIdToSession/writeTaskClaim's posture.
   */
  private async writeSessionAttachment(
    args: Record<string, unknown>,
    actorId: string
  ): Promise<void> {
    if (!this.container) return;

    const sessionName =
      (typeof args.session === "string" ? args.session : undefined) ||
      (typeof args.sessionId === "string" ? args.sessionId : undefined);

    let sessionId = sessionName;
    if (!sessionId) {
      const taskId =
        (typeof args.task === "string" ? args.task : undefined) ||
        (typeof args.taskId === "string" ? args.taskId : undefined);
      if (!taskId || !this.container.has("sessionProvider")) return;
      const sessionProvider = this.container.get(
        "sessionProvider"
      ) as import("@minsky/domain/session/types").SessionProviderInterface;
      const storageTaskId = taskId.replace(/^mt#/i, "");
      const record = await sessionProvider.getSessionByTaskId(storageTaskId);
      if (!record) return;
      sessionId = record.sessionId;
    }
    if (!sessionId) return;

    const repo = await this.getPresenceClaimRepo();
    if (!repo) return;

    // `args` is passed so the stamp honours the tool call's own workspace/repo
    // over the daemon's cwd (mt#5155) — on the shared daemon the cwd is the
    // spawner's, not this caller's.
    const projectId = await this.resolveProjectIdBestEffort(args);

    const ccConversationId = this.resolveCcConversationId(actorId);
    // "Where" context — env bag of only-the-keys-present (emulator-agnostic;
    // stores env strings, introspects no terminal app). Claude Code sets
    // CLAUDE_CODE_ENTRYPOINT (e.g. "cli", "sdk-cli") — see
    // packages/domain/src/runtime/harness-detection.ts.
    const entrypoint =
      typeof process.env.CLAUDE_CODE_ENTRYPOINT === "string"
        ? process.env.CLAUDE_CODE_ENTRYPOINT
        : undefined;

    const TERMINAL_CONTEXT_KEYS = [
      "TERM_PROGRAM",
      "TERM_SESSION_ID",
      "TERM",
      "TMUX",
      "TMUX_PANE",
      "WEZTERM_PANE",
      "KITTY_WINDOW_ID",
    ] as const;
    const terminalContext: Record<string, string> = {};
    for (const key of TERMINAL_CONTEXT_KEYS) {
      const value = process.env[key];
      if (typeof value === "string") terminalContext[key] = value;
    }

    // Only stdio is spawned by the caller. For shared HTTP, leave the PID unknown
    // so the upsert also clears any previous daemon parent stamp on this claim.
    const pid = this.options.transportType === "stdio" ? process.ppid : undefined;

    try {
      await repo.upsertClaim({
        subjectKind: "session",
        subjectId: sessionId,
        actorId,
        ccConversationId,
        host: hostname(),
        projectId,
        pid,
        entrypoint,
        terminalContext: Object.keys(terminalContext).length > 0 ? terminalContext : undefined,
      });
      log.debug("session attachment written", { sessionId, actorId, pid });
    } catch (err) {
      log.debug("session attachment write failed (non-blocking)", {
        error: getLoggableErrorSummary(err),
        sessionId,
      });
    }
  }

  /**
   * Look for new code after a tool call, and begin the restart if the server loads any of it: now,
   * or as soon as the detector has worked that out.
   */
  private checkForNewCode(server: Server): void {
    const restart = () => this.triggerStaleSignal(server);
    if (this.stalenessDetector.getStaleWarning(undefined, restart) !== null) restart();
  }

  /**
   * Begin a staleness-driven shutdown (mt#1315): tell the client, then exit as
   * soon as no tool call is running. New calls are still served meanwhile, on the
   * loaded (old) code, because `draining` stays false (mt#2830).
   *
   * Only fires once per process lifetime (guarded by hasTriggeredStaleSignal).
   *
   * See scheduleStaleExitAfterDrain.
   */
  private triggerStaleSignal(server: Server): void {
    if (this.hasTriggeredStaleSignal) return;
    this.hasTriggeredStaleSignal = true;

    // Extract 8-char head slices from the detector's cached stale message.
    // The detector already has startupHead/currentHead as private fields used
    // to build staleMessage; we re-derive them by reading the stale message
    // text rather than adding new public surface to StalenessDetector.
    const staleMessage = this.stalenessDetector.getStaleWarning() ?? "";
    const startupHeadMatch = /commit ([0-9a-f]{7,8})/i.exec(staleMessage);
    const currentHeadMatch = /now at ([0-9a-f]{7,8})/i.exec(staleMessage);
    const startupHead = startupHeadMatch ? startupHeadMatch[1] : "unknown";
    const currentHead = currentHeadMatch ? currentHeadMatch[1] : "unknown";

    server
      .sendLoggingMessage({
        level: "alert",
        logger: "minsky-staleness",
        data: {
          text: "Minsky source has changed since this server started; reconnect via /mcp.",
          startupHead,
          currentHead,
        },
      })
      .catch((err) => {
        log.debug("Failed to send staleness notification (non-blocking)", {
          error: getLoggableErrorSummary(err),
        });
      });

    // mt#2830: set pendingStaleExit (NOT draining) so the exit is sequenced
    // into the first idle gap while new tool calls keep being served normally
    // in the meantime. See the field comments and this method's docstring.
    this.pendingStaleExit = true;
    this.restart.announce();
    this.scheduleStaleExitAfterDrain(staleMessage);
  }

  /**
   * Exit once no tool call is running or their time is up ({@link waitForRunningCalls}),
   * after a short flush buffer so the final response reaches the transport before
   * the process dies (mt#2701). A call still open then is told that it may have
   * taken effect.
   *
   * mt#2830 R1 fix: the exit DECISION and marking `exitCommitted = true` happen
   * in the same synchronous section, so no request can be admitted "in between"
   * the decision and its enforcement. From that flip onward the `tools/call`
   * handler's gate rejects new admissions for the short time until the exit,
   * instead of starting a call the exit would kill.
   */
  private scheduleStaleExitAfterDrain(staleMessage: string): void {
    const FLUSH_BUFFER_MS = 200;
    // A running compile of the checkout is waited for first; calls are admitted meanwhile, and
    // each keeps its own limit (`thenWaitForRunningCalls`).
    this.compileOnHeadMove.thenWaitForRunningCalls(this.inFlightRequests, async (waitedMs) => {
      this.exitCommitted = true;
      try {
        await this.closeForStaleExit(staleMessage, waitedMs);
      } finally {
        // Whatever went wrong above: from here on the server answers nobody.
        setTimeout(() => this.exit(0), FLUSH_BUFFER_MS);
      }
    });
  }

  /** Record why the process ends, and answer the callers whose calls it cuts off. */
  private async closeForStaleExit(staleMessage: string, waitedMs: number): Promise<void> {
    // mt#1682: tag the exit as `staleness_exit` BEFORE process.exit fires.
    // Without this, the SDK's onclose handler (chained via
    // wireDisconnectHooks) records `stdin_close` during stdio teardown,
    // conflating the by-design staleness exit with harness-initiated
    // closures. Append-only persistence (mt#1682) guarantees the event hits
    // disk before the flush buffer has passed. Not earlier: a recorded exit
    // makes the tracker ignore the disconnects that follow it.
    this.disconnectTracker.recordDisconnect("staleness_exit", {
      sessionKey: STDIO_SESSION_KEY,
      errorMessage: staleMessage || undefined,
    });
    const running = this.getInFlightToolCalls();
    const { endedWaits } = this.restart;
    log.info("Restart for new code", { waitedMs, endedWaits, cutOff: running.length });
    if (running.length > 0) {
      log.warn("Restart for new code: closing the calls that still run", { waitedMs, running });
      await Promise.all(
        Array.from(this.httpSessions, ([id, session]) => this.failOpenCalls(id, session))
      );
    }
  }

  /**
   * Install SIGTERM / SIGINT / SIGHUP listeners that record a cause-tagged
   * disconnect event before the process exits. Without these, signal-driven
   * shutdowns surface as generic `stdin_close` (because the SDK's onclose
   * fires during stdio teardown) — losing the distinction between by-design
   * shutdowns and harness-initiated closures.
   *
   * The handler is a no-op if a previous MinskyMCPServer instance in the same
   * process already installed listeners. Multiple servers per process is
   * unusual but possible (tests); the singleton DisconnectTracker means the
   * recorded events are still correctly attributed.
   *
   * The handler explicitly does NOT call process.exit. After recording the
   * cause, control returns to Node's default signal handling (or any
   * additional listeners installed by other parts of the application), which
   * is what eventually terminates the process. This avoids interfering with
   * graceful-shutdown paths that other code may have wired up.
   *
   * @see mt#1682 — cause classification
   */
  private installSignalHandlers(): void {
    if (MinskyMCPServer.signalHandlersInstalled) return;
    MinskyMCPServer.signalHandlersInstalled = true;

    type ProcSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

    const tracker = this.disconnectTracker;
    const listeners: Record<ProcSignal, () => void> = {
      SIGTERM: () => handle("SIGTERM"),
      SIGINT: () => handle("SIGINT"),
      SIGHUP: () => handle("SIGHUP"),
    };
    const handle = (signal: ProcSignal) => {
      const cause: import("./disconnect-tracker").McpDisconnectCause =
        signal === "SIGTERM"
          ? "signal_sigterm"
          : signal === "SIGINT"
            ? "signal_sigint"
            : "signal_sighup";
      try {
        tracker.recordDisconnect(cause, { sessionKey: STDIO_SESSION_KEY });
      } catch (err) {
        log.debug("signal handler: recordDisconnect failed (non-blocking)", {
          error: getLoggableErrorSummary(err),
        });
      }
      // Remove our own listener so we don't re-enter on the kernel-default
      // re-emit below, and so the post-removal listenerCount reflects only
      // OTHER registered handlers.
      process.removeListener(signal, listeners[signal]);

      // mt#1987: only re-emit when there are no other listeners. When
      // `start-command.ts` (or any other module) has registered a graceful-
      // shutdown handler (e.g. the `cleanup` async closure that drains the
      // DB pool and exits cleanly), defer to it — re-emitting SIGTERM mid-
      // tick races against the cleanup handler and causes the kernel default
      // to fire before the JS handler can run, exiting with `signal:SIGTERM`
      // / code:null and bypassing the cleanup path entirely. Standalone
      // usages (tests that construct an MCPServer without a cleanup handler)
      // still get the kernel-default termination because the listenerCount
      // is 0 after our removal.
      if (process.listenerCount(signal) > 0) return;
      process.kill(process.pid, signal);
    };

    process.on("SIGTERM", listeners.SIGTERM);
    process.on("SIGINT", listeners.SIGINT);
    process.on("SIGHUP", listeners.SIGHUP);
  }

  /**
   * Wire disconnect/reconnect tracking hooks onto an SDK Server instance
   * (mt#1645). Chains onto any existing `onclose`/`onerror` callbacks rather
   * than replacing them so other SDK internals continue to work.
   *
   * @param server   The SDK Server to instrument.
   * @param defaultCause  Cause to record when `onclose` fires without an
   *                 accompanying transport error (e.g. `"stdin_close"` for
   *                 stdio, `"unknown"` for HTTP sessions).
   * @param sessionKey  Per-session key for tool-call-count tracking (mt#1705).
   *                 Passed through to `recordDisconnect` so the disconnect
   *                 reads THIS session's tool-call count, not the process-wide
   *                 one. Stdio uses `STDIO_SESSION_KEY`; HTTP uses a per-
   *                 session UUID generated in `createConfiguredServer`.
   */
  private wireDisconnectHooks(
    server: Server,
    defaultCause: import("./disconnect-tracker").McpDisconnectCause,
    sessionKey: string
  ): void {
    const prevOnclose = server.onclose;
    server.onclose = () => {
      prevOnclose?.();
      // mt#1682: if a server-initiated disconnect (staleness_exit, signal_*,
      // server_close) was already recorded by triggerStaleSignal /
      // installSignalHandlers / explicit close, suppress the duplicate
      // `stdin_close` event that the SDK fires during stdio teardown.
      if (this.disconnectTracker.isCleanShutdownInitiated()) return;
      const cause = this.closeCauses.get(server) ?? defaultCause;
      this.disconnectTracker.recordDisconnect(cause, { sessionKey });
    };

    const prevOnerror = server.onerror;
    server.onerror = (error: Error) => {
      prevOnerror?.(error);
      this.disconnectTracker.recordTransportError(getErrorMessage(error));
    };
  }

  /**
   * Expose the disconnect tracker for use by the `debug.systemInfo` command.
   * Read-only — callers must not mutate the tracker.
   */
  getDisconnectTracker(): DisconnectTracker {
    return this.disconnectTracker;
  }

  /**
   * Add a tool to the server.
   *
   * mt#1779: Tools whose canonical name contains a dot (e.g., `tasks.list`,
   * `session.pr.get`) are dual-registered under both the canonical name AND
   * an underscored alias produced by `toClaudeDesktopName(name)`. Reason:
   * Claude Desktop's frontend validator regex `^[a-zA-Z0-9_-]{1,64}$` rejects
   * dotted names, blocking every tool call. Legacy consumers using dotted
   * names (Reviewer service: `session.list`, `session.pr.get`) keep working
   * because the dotted key remains in the map. Both keys point to the SAME
   * `ToolDefinition` object, so `tool.name` (used by logs, drift gate, and
   * `DI_FREE_TOOL_NAMES` allowlist) keeps its canonical dotted form.
   *
   * `tools/list` (see `setupRequestHandlers`) dedupes by ToolDefinition
   * identity and emits the variant appropriate for the connected client
   * (see `shouldEmitDesktopAliases`).
   *
   * PR #1071 R1 BLOCKING #1 fix: pre-flight check BOTH the canonical and
   * alias keys before any write. The pre-fix code wrote `tool.name` first
   * then checked the alias — a canonical-name collision (e.g., adding
   * `foo_bar` after `foo.bar` had been registered and created the
   * `foo_bar` alias key) would overwrite silently. The fix is symmetric:
   * any collision on either key to a different `ToolDefinition` refuses
   * the registration and logs a clear warning. Idempotent re-adds of the
   * same `ToolDefinition` object are allowed (no-op).
   */
  addTool(tool: ToolDefinition): void {
    const desktopName = toClaudeDesktopName(tool.name);
    const aliasDiffers = desktopName !== tool.name;

    // Pre-flight: detect collisions BEFORE writing. Idempotent re-adds (same
    // ToolDefinition object) are permitted as no-ops.
    const canonicalExisting = this.tools.get(tool.name);
    if (canonicalExisting && canonicalExisting !== tool) {
      log.warn("mt#1779: tool name collision — refusing to overwrite existing tool", {
        name: tool.name,
        existing: canonicalExisting.name,
      });
      return;
    }
    if (aliasDiffers) {
      const aliasExisting = this.tools.get(desktopName);
      if (aliasExisting && aliasExisting !== tool) {
        log.warn("mt#1779: Claude Desktop alias collision — refusing to register tool", {
          canonical: tool.name,
          desktopAlias: desktopName,
          existing: aliasExisting.name,
        });
        return;
      }
    }

    // No conflicts — register under both keys (or just the one if equal).
    this.tools.set(tool.name, tool);
    if (aliasDiffers) {
      this.tools.set(desktopName, tool);
    }
    log.debug("Added tool", {
      name: tool.name,
      ...(aliasDiffers ? { desktopAlias: desktopName } : {}),
    });
  }

  /**
   * Add a resource to the server
   */
  addResource(resource: ResourceDefinition): void {
    this.resources.set(resource.uri, resource);
    log.debug("Added resource", { uri: resource.uri });
  }

  /**
   * Add a prompt to the server
   */
  addPrompt(prompt: PromptDefinition): void {
    this.prompts.set(prompt.name, prompt);
    log.debug("Added prompt", { name: prompt.name });
  }

  /**
   * Start the server with the configured transport
   */
  async start(): Promise<void> {
    try {
      log.systemDebug("[MCP] Starting server initialization");
      if (this.options.transportType === "stdio") {
        log.systemDebug("[MCP] Connecting to stdio transport");
        await this.server.connect(this.transport);
        // mt#1645: wire disconnect/reconnect hooks on the SDK Server after connect().
        // onclose fires when the stdio pipe closes (client-side disconnect or process exit).
        // onerror fires on transport-level errors (I/O errors on stdin/stdout).
        // mt#1705: stdio mode is one-server-per-process, so a fixed sessionKey
        // is correct here.
        this.wireDisconnectHooks(this.server, "stdin_close", STDIO_SESSION_KEY);
        // Record the reconnect event (this process starting = a reconnect from the client's POV)
        this.disconnectTracker.recordReconnect();
        // mt#1717: write daemon state so the staleness detector hook can compare
        // the running daemon's start-commit against the current HEAD.
        writeDaemonState("minsky", "stdio");
        log.cli("Minsky MCP Server started with stdio transport");
        log.systemDebug("[MCP] Stdio transport connected successfully");
      } else {
        // For HTTP transport, we don't connect here since transports are created on-demand
        const httpConfig = this.options.httpConfig || {};
        const host = httpConfig.host || "localhost";
        const port = httpConfig.port || 3000;
        log.cli(`Minsky MCP Server ready for HTTP transport (${host}:${port})`);
        // mt#1717: write daemon state for HTTP mode too — the hook gates on
        // transport === "http" and skips, but the file must exist so the hook
        // knows a daemon is running (BLOCKING 2, PR #1035 R1).
        writeDaemonState("minsky", "http");
      }

      // Debug log of registered items
      log.debug("MCP Server registered items", {
        transportType: this.options.transportType,
        httpConfig: this.options.transportType === "http" ? this.options.httpConfig : undefined,
        toolCount: this.tools.size,
        resourceCount: this.resources.size,
        promptCount: this.prompts.size,
      });

      log.systemDebug("[MCP] Server start completed successfully");
    } catch (error) {
      log.error("Failed to start MCP server", { error: getLoggableErrorSummary(error) });
      log.systemDebug(`[MCP] Server start failed: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  /**
   * Close the server and cleanup resources
   */
  async close(): Promise<void> {
    try {
      if (this.sessionReaperTimer) {
        clearInterval(this.sessionReaperTimer);
        this.sessionReaperTimer = null;
      }

      if (this.options.transportType === "http") {
        // Close all HTTP sessions (transport + per-session Server). Mark
        // external-initiator so each session's onclose handler doesn't also
        // call server.close().
        for (const [sessionId, entry] of this.httpSessions.entries()) {
          (entry as typeof entry & { markExternalClose?: () => void }).markExternalClose?.();
          // mt#1457: unregister from capability registry on shutdown.
          this.connectionTracker?.unregisterServer(entry.server);
          await this.failOpenCalls(sessionId, entry);
          try {
            await entry.transport.close();
            log.debug("Closed HTTP transport", { sessionId });
          } catch (error) {
            log.warn("Error closing HTTP transport", {
              sessionId,
              error: getLoggableErrorSummary(error),
            });
          }
          try {
            await entry.server.close();
            log.debug("Closed per-session MCP Server", { sessionId });
          } catch (error) {
            log.warn("Error closing per-session MCP Server", {
              sessionId,
              error: getLoggableErrorSummary(error),
            });
          }
        }
        this.httpSessions.clear();
      }

      // mt#1457: unregister the singleton stdio Server (HTTP sessions are
      // unregistered above). Idempotent for the http-mode path.
      this.connectionTracker?.unregisterServer(this.server);

      await this.server.close();
      log.debug("MCP Server closed");
    } catch (error) {
      log.error("Error closing MCP server", { error: getLoggableErrorSummary(error) });
      throw error;
    }
  }

  /**
   * Gracefully drain in-flight requests and then close the server.
   * New tool calls are rejected while draining. Waits up to 5 seconds for
   * all in-flight requests to complete before closing.
   */
  async drain(): Promise<void> {
    this.draining = true;
    const count = this.inFlightRequests.size;
    log.debug("MCP Server draining", { inFlightCount: count });

    const POLL_INTERVAL_MS = 100;
    const TIMEOUT_MS = 5000;
    const start = Date.now();

    await new Promise<void>((resolve) => {
      const poll = () => {
        if (this.inFlightRequests.size === 0) {
          log.debug("MCP Server drain complete — all requests finished");
          resolve();
          return;
        }
        if (Date.now() - start >= TIMEOUT_MS) {
          log.warn("MCP Server drain timed out", {
            remainingRequests: this.inFlightRequests.size,
          });
          resolve();
          return;
        }
        setTimeout(poll, POLL_INTERVAL_MS);
      };
      poll();
    });

    await this.close();
  }

  /**
   * Return the number of currently in-flight tool call requests.
   */
  getInFlightCount(): number {
    return this.inFlightRequests.size;
  }

  /**
   * The tool calls in flight right now, with how long each has been running.
   *
   * Read by the mt#3973 resident-memory capture when a process crosses its
   * watermark, so the artifact names what the process was doing rather than
   * only how large it had grown. `nowMs` is a parameter rather than a `Date.now()`
   * call so the elapsed figures are consistent across the set and the method is
   * testable without patching the clock.
   */
  getInFlightToolCalls(nowMs: number = Date.now()): InFlightToolCall[] {
    return Array.from(this.inFlightRequests.values()).map((state) => ({
      toolName: state.toolName,
      elapsedMs: nowMs - state.startedAtMs,
    }));
  }

  /**
   * Install (or clear) the resident-memory session-admission gate (mt#3814).
   *
   * A setter rather than a constructor option because the gate needs the
   * ceiling value resolved by `orphan-exit.ts` at wiring time in
   * `start-command.ts`, which happens well after the server is constructed.
   */
  setSessionAdmissionGate(gate: AdmissionGate | null): void {
    this.sessionAdmissionGate = gate;
  }

  /**
   * Return the number of currently active HTTP sessions.
   * Returns 0 for stdio transport (no HTTP sessions).
   */
  getSessionCount(): number {
    return this.httpSessions.size;
  }

  /**
   * Return the configured maximum concurrent HTTP sessions, or null if no cap.
   */
  getMaxSessions(): number | null {
    return this.MAX_HTTP_SESSIONS;
  }

  /**
   * mt#3764: true once the first HTTP MCP session has EVER been
   * established, and stays true afterward even if all sessions later
   * close/reap. Feeds the never-connected idle-exit watcher in
   * `orphan-exit.ts` — deliberately NOT the same as `getSessionCount() > 0`,
   * which only reflects currently-open sessions.
   */
  hasEverHadHttpSession(): boolean {
    return this.hasEverHadAnyHttpSession;
  }

  /**
   * Check if the server is using HTTP transport
   */
  isHttpTransport(): boolean {
    return this.options.transportType === "http";
  }

  /**
   * Get HTTP transport configuration
   */
  getHttpConfig(): MCPHttpTransportConfig | undefined {
    return this.options.transportType === "http" ? this.options.httpConfig : undefined;
  }

  /**
   * Get project context
   */
  getProjectContext(): ProjectContext {
    return this.projectContext;
  }

  /**
   * Get the registered tools
   */
  getTools(): Map<string, ToolDefinition> {
    return this.tools;
  }

  /**
   * Get the registered resources
   */
  getResources(): Map<string, ResourceDefinition> {
    return this.resources;
  }

  /**
   * Get the registered prompts
   */
  getPrompts(): Map<string, PromptDefinition> {
    return this.prompts;
  }
}
