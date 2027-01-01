import { z } from "zod";
import { ValidationError } from "../errors";

const identifier = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && !/[\r\n\0]/.test(value));

// The observer supplies physical paths. Never resolve a worker path against the controller disk.
function canonicalParts(path: string): boolean {
  return (
    !path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

const root = identifier.refine((path) => path.startsWith("/") && canonicalParts(path.slice(1)));
const location = z.object({ host: identifier, root });
const checkout = location.extend({
  repository: identifier,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  runId: identifier,
});
const live = z.object({
  taskId: identifier,
  sessionId: identifier,
  owner: identifier,
  version: identifier,
});
const observation = location.extend({ read: identifier });
const capability = z.enum([
  "bun",
  "workspace",
  "memory_search",
  "memory_get",
  "hooks",
  "session_exec",
]);
const toolState = z.enum(["unavailable", "unverified", "exercised"]);
const step = z.object({
  name: identifier,
  host: identifier,
  durationMs: z.number().nonnegative().nullish(),
});

function executionSite(host: string, worker: string, controller?: string) {
  if (host === controller) return "local";
  if (host === worker) return "remote";
  return "unknown";
}

// A binding is a nonsecret name for the worker's selected MCP connection.
const binding = identifier.regex(/^[a-zA-Z0-9_.-]+$/);
const route = z.enum([
  "session_read_file",
  "session_write_file",
  "session_search_replace",
  "session_exec",
]);
type WorkerRoute = z.infer<typeof route>;

const publicationOperation = z.enum(["session_commit", "session_pr_create"]);
// The host resolves the same selector that each publishing command would use.
// A non-writing inspection may read a marker there. Never publish as a probe.
const publicationDestination = checkout.extend({
  operation: publicationOperation,
  binding,
  taskId: identifier,
  sessionId: identifier,
  read: identifier,
});

// The host snapshots the same checkout before creating either probe and after
// removing both. Include untracked work and check ignored probe paths directly.
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const probeState = z.object({
  index: digest,
  worktree: digest,
  probesAbsent: z.literal(true),
});

const evidence = z.object({
  expected: z.object({
    checkout,
    live,
    binding,
    writeMarker: identifier.optional(),
    replaceMarker: identifier.optional(),
    shellMarker: identifier,
    fileMarker: identifier,
    required: z.array(capability),
    controllerHost: identifier.optional(),
  }),
  observed: z.object({
    checkout,
    live,
    cleanup: location.extend({ before: probeState, after: probeState }),
    shell: observation,
    files: observation,
    routes: z.partialRecord(route, observation.extend({ binding, before: identifier.optional() })),
    publication: z.partialRecord(publicationOperation, publicationDestination).optional(),
    tools: z.partialRecord(capability, toolState),
    steps: z.array(step).optional(),
  }),
});

// For reads and commands, read is the value returned by that tool. For writes and
// replacements it is the value the independent worker shell read back afterwards.
function checkedRoutes({ expected, observed }: z.infer<typeof evidence>): WorkerRoute[] {
  const markers = {
    session_read_file: expected.shellMarker,
    session_write_file: expected.writeMarker,
    session_search_replace: expected.replaceMarker,
    session_exec: expected.fileMarker,
  };
  const verified: WorkerRoute[] = [];
  for (const name of route.options) {
    const endpoint = observed.routes[name];
    if (!endpoint) continue;
    same(`${name} host`, endpoint.host, observed.checkout.host);
    same(`${name} root`, endpoint.root, observed.checkout.root);
    same(`${name} binding`, endpoint.binding, expected.binding);
    const marker = markers[name];
    if (!marker) throw new ValidationError(`Missing worker ${name} marker.`);
    if (name === "session_write_file" || name === "session_search_replace") {
      const previous = name === "session_write_file" ? expected.fileMarker : expected.writeMarker;
      if (!previous || !endpoint.before) {
        throw new ValidationError(`Missing worker ${name} before value.`);
      }
      same(`${name} before value`, endpoint.before, previous);
    }
    same(`${name} marker`, endpoint.read, marker);
    verified.push(name);
  }
  return verified;
}

function checkedPublication({ expected, observed }: z.infer<typeof evidence>) {
  const verified: z.infer<typeof publicationOperation>[] = [];
  for (const name of publicationOperation.options) {
    const destination = observed.publication?.[name];
    if (!destination) continue;
    same(`${name} operation`, destination.operation, name);
    same(`${name} binding`, destination.binding, expected.binding);
    for (const key of ["host", "root", "revision", "repository", "runId"] as const) {
      same(`${name} ${key}`, destination[key], observed.checkout[key]);
    }
    for (const key of ["taskId", "sessionId"] as const) {
      same(`${name} ${key}`, destination[key], observed.live[key]);
    }
    if (!expected.replaceMarker) throw new ValidationError(`Missing worker ${name} marker.`);
    same(`${name} marker`, destination.read, expected.replaceMarker);
    verified.push(name);
  }
  return verified;
}

export interface CheckoutController {
  repository: string;
  taskId: string;
  sessionId: string;
  root: string;
  scope: readonly string[];
}

function same(label: string, actual: string, expected: string): void {
  if (actual !== expected) {
    throw new ValidationError(
      `Worker ${label} does not match the assignment. Check it again before editing.`
    );
  }
}

function checkScope(controller: CheckoutController, workerRoot: string): string[] {
  const local = controller.root;
  if (
    !root.safeParse(local).success ||
    workerRoot === local ||
    workerRoot.startsWith(`${local}/`) ||
    local.startsWith(`${workerRoot}/`)
  ) {
    throw new ValidationError("Keep the controller and worker checkout paths separate.");
  }
  if (
    !controller.scope.length ||
    new Set(controller.scope).size !== controller.scope.length ||
    controller.scope.some((path) => !identifier.safeParse(path).success || !canonicalParts(path))
  ) {
    throw new ValidationError(
      "Give the worker an explicit scope of relative file paths within the checkout."
    );
  }
  return controller.scope.map((path) => `${workerRoot}/${path}`);
}

/** Apply the caller's requirements and the prepared project's contract independently. */
export function requireWorkerTools(
  tools: z.infer<typeof evidence>["observed"]["tools"],
  required: readonly z.infer<typeof capability>[]
): void {
  for (const name of required) {
    const state = tools[name] ?? "unverified";
    if (state !== "exercised") {
      throw new ValidationError(
        `Worker capability ${name} is ${state}. Verify it before this assignment.`
      );
    }
  }
}

/**
 * Compare a new observation with the lead's independently obtained assignment and challenges.
 * Call at preparation and on resume. A previous result is not evidence for the next exchange.
 */
export function checkWorkerCheckout(controller: CheckoutController, input: unknown) {
  const parsed = evidence.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    throw new ValidationError(
      `Missing or invalid worker checkout evidence${field ? ` at ${field}` : ""}.`
    );
  }
  const { expected, observed } = parsed.data;
  const actual = observed.checkout;
  same("repository", actual.repository, controller.repository);
  same("task", observed.live.taskId, controller.taskId);
  same("workspace", observed.live.sessionId, controller.sessionId);
  for (const key of ["taskId", "sessionId", "owner", "version"] as const) {
    same(`live ${key}`, observed.live[key], expected.live[key]);
  }
  for (const key of ["repository", "revision", "runId", "host", "root"] as const) {
    same(key, actual[key], expected.checkout[key]);
  }
  for (const tool of ["files", "shell"] as const) {
    if (observed[tool].host !== actual.host && observed[tool].host === expected.controllerHost) {
      throw new ValidationError(
        `Worker tool "${tool}" would run locally on the controller. Check its connection before editing.`
      );
    }
    same(`${tool} host`, observed[tool].host, actual.host);
    same(`${tool} root`, observed[tool].root, actual.root);
  }
  const markers = [
    expected.shellMarker,
    expected.fileMarker,
    expected.writeMarker,
    expected.replaceMarker,
  ].filter((marker) => marker !== undefined);
  if (new Set(markers).size !== markers.length) {
    throw new ValidationError(
      "Use distinct markers for the shell, file probe, writer and replacement."
    );
  }
  same("files marker", observed.files.read, expected.shellMarker);
  same("shell marker", observed.shell.read, expected.fileMarker);

  const scope = checkScope(controller, actual.root);
  const { cleanup } = observed;
  same("cleanup host", cleanup.host, actual.host);
  same("cleanup root", cleanup.root, actual.root);
  same("cleanup index", cleanup.after.index, cleanup.before.index);
  same("cleanup worktree", cleanup.after.worktree, cleanup.before.worktree);

  requireWorkerTools(observed.tools, expected.required);

  return {
    ...actual,
    live: observed.live,
    scope,
    binding: expected.binding,
    routes: checkedRoutes(parsed.data),
    publicationRoutes: checkedPublication(parsed.data),
    requiresExec: expected.required.includes("session_exec"),
    tools: observed.tools,
    steps: (observed.steps ?? []).map((operation) => ({
      ...operation,
      location: executionSite(operation.host, actual.host, expected.controllerHost),
    })),
  };
}

export type CheckedWorkerCheckout = ReturnType<typeof checkWorkerCheckout>;
