/**
 * deployment.status across services (mt#5439).
 *
 * What is pinned here is the DECISION: one record, every service, or a
 * per-service error. The service scan, the config load and the platform call
 * are injected (ADR-036), so nothing below reads `services/`, imports a
 * `deploy.config.ts` or reaches a platform.
 *
 * What is deliberately NOT asserted here: that the five real services resolve,
 * or what each platform returns. That is a live read, recorded in the PR.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import {
  assertDeploymentStatusParams,
  readDeploymentStatus,
  registerDeploymentCommands,
  type DeploymentStatusDeps,
} from "./deployment";
import {
  AmbiguousDeploymentServiceError,
  DeploymentConfigNotFoundError,
  NoDeploymentServicesError,
  type DeploymentConfig,
  type DeploymentRecord,
} from "@minsky/domain/deployment";
import { ValidationError } from "@minsky/domain/errors/index";
import { sharedCommandRegistry } from "../command-registry";

const FIVE_SERVICES = ["cockpit", "minsky-mcp", "minsky-ops", "reviewer", "site"];
/** The kind of reason one service gives when it cannot report. */
const MISSING_TOKEN = "RAILWAY_TOKEN is not set";
const STATUS_ID = "deployment.status";

function record(id: string): DeploymentRecord {
  return {
    id,
    status: "SUCCESS",
    commitHash: "abc123",
    commitMessage: "test commit",
    imageDigest: null,
    createdAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:05:00Z",
    durationMs: 300_000,
    url: null,
  };
}

/**
 * A project with `services` declared. `defaultService` plays the part of a
 * configured default or a runtime match: with it, an unnamed call resolves to
 * one service; without it, an unnamed call over several services is ambiguous,
 * which is what the real resolver throws.
 */
function project(options: {
  services: string[];
  defaultService?: string;
  failing?: Record<string, Error>;
}) {
  const configs = new Map<DeploymentConfig, string>();
  const statusCalls: string[] = [];

  const configFor = (service: string): DeploymentConfig => {
    const config = { platform: "local", marker: service } as unknown as DeploymentConfig;
    configs.set(config, service);
    return config;
  };

  const deps: DeploymentStatusDeps = {
    listServices: () => [...options.services],
    resolveConfig: async (service) => {
      if (service) {
        if (!options.services.includes(service)) {
          throw new DeploymentConfigNotFoundError(service, `services/${service}/deploy.config.ts`);
        }
        return { service, config: configFor(service) };
      }
      // Mirrors the real resolver: no declared service is its own error, and it
      // is NOT the ambiguity error.
      if (options.services.length === 0) {
        throw new NoDeploymentServicesError("services");
      }
      const [only] = options.services;
      if (options.services.length === 1 && only) {
        return { service: only, config: configFor(only) };
      }
      if (options.defaultService) {
        return { service: options.defaultService, config: configFor(options.defaultService) };
      }
      throw new AmbiguousDeploymentServiceError([...options.services]);
    },
    getStatus: async (config) => {
      const service = configs.get(config);
      if (!service) throw new Error("getStatus was handed a config this project never resolved");
      statusCalls.push(service);
      const failure = options.failing?.[service];
      if (failure) throw failure;
      return record(`dep-${service}`);
    },
  };

  return { deps, statusCalls };
}

describe("readDeploymentStatus (mt#5439)", () => {
  test("no service, several declared, nothing resolves one: every service is returned", async () => {
    const { deps } = project({ services: FIVE_SERVICES });

    const result = await readDeploymentStatus({}, deps);

    expect(result).toEqual({
      services: FIVE_SERVICES.map((service) => ({ service, record: record(`dep-${service}`) })),
    });
  });

  test("one service failing to report does not fail the call", async () => {
    const { deps } = project({
      services: FIVE_SERVICES,
      failing: { reviewer: new Error(MISSING_TOKEN) },
    });

    const result = await readDeploymentStatus({}, deps);

    expect(result).toEqual({
      services: [
        { service: "cockpit", record: record("dep-cockpit") },
        { service: "minsky-mcp", record: record("dep-minsky-mcp") },
        { service: "minsky-ops", record: record("dep-minsky-ops") },
        { service: "reviewer", error: MISSING_TOKEN },
        { service: "site", record: record("dep-site") },
      ],
    });
  });

  test("a thrown non-Error still becomes that service's error string", async () => {
    const { deps } = project({ services: ["a", "b"] });
    const failingDeps: DeploymentStatusDeps = {
      ...deps,
      getStatus: async (config) => {
        const result = await deps.getStatus(config);
        // A platform client can reject with something that is not an Error.
        const notAnError: unknown = "platform said no";
        if (result.id === "dep-b") throw notAnError;
        return result;
      },
    };

    const result = await readDeploymentStatus({ all: true }, failingDeps);

    expect(result).toEqual({
      services: [
        { service: "a", record: record("dep-a") },
        { service: "b", error: "platform said no" },
      ],
    });
  });

  test("all: true returns the list even when a default would have picked one service", async () => {
    const { deps } = project({ services: FIVE_SERVICES, defaultService: "reviewer" });

    const result = await readDeploymentStatus({ all: true }, deps);

    expect(result).toHaveProperty("services");
    expect((result as { services: unknown[] }).services).toHaveLength(5);
  });

  test("all: true with no declared service is an empty list, not an error", async () => {
    const { deps } = project({ services: [] });

    expect(await readDeploymentStatus({ all: true }, deps)).toEqual({ services: [] });
  });

  // Review round 1: the docs first said a call with no service falls back to the
  // list whenever resolution cannot pick one. Only AMBIGUITY does. A project
  // with no service at all is a different failure and is still an error.
  test("no arguments in a project with no declared service still fails, and reads nothing", async () => {
    const { deps, statusCalls } = project({ services: [] });

    await expect(readDeploymentStatus({}, deps)).rejects.toThrow(NoDeploymentServicesError);
    expect(statusCalls).toEqual([]);
  });

  test("an explicit service returns the single record, unwrapped, and reads only that service", async () => {
    const { deps, statusCalls } = project({ services: FIVE_SERVICES });

    const result = await readDeploymentStatus({ service: "reviewer" }, deps);

    expect(result).toEqual(record("dep-reviewer"));
    expect(statusCalls).toEqual(["reviewer"]);
  });

  test("a resolved default returns the single record, as before", async () => {
    const { deps, statusCalls } = project({ services: FIVE_SERVICES, defaultService: "reviewer" });

    const result = await readDeploymentStatus({}, deps);

    expect(result).toEqual(record("dep-reviewer"));
    expect(statusCalls).toEqual(["reviewer"]);
  });

  test("a single declared service returns its record, as before", async () => {
    const { deps } = project({ services: ["site"] });

    expect(await readDeploymentStatus({}, deps)).toEqual(record("dep-site"));
  });

  test("an explicit service that fails still throws: only the multi-service read collects errors", async () => {
    const { deps } = project({
      services: FIVE_SERVICES,
      failing: { reviewer: new Error(MISSING_TOKEN) },
    });

    await expect(readDeploymentStatus({ service: "reviewer" }, deps)).rejects.toThrow(
      MISSING_TOKEN
    );
  });

  test("an unknown explicit service still throws its not-found error", async () => {
    const { deps } = project({ services: FIVE_SERVICES });

    await expect(readDeploymentStatus({ service: "nope" }, deps)).rejects.toThrow(
      DeploymentConfigNotFoundError
    );
  });

  test("a resolution failure that is not ambiguity is rethrown, not turned into a list", async () => {
    const boom = new Error("services directory is unreadable");
    const { deps } = project({ services: FIVE_SERVICES });

    await expect(
      readDeploymentStatus(
        {},
        {
          ...deps,
          resolveConfig: async () => {
            throw boom;
          },
        }
      )
    ).rejects.toBe(boom);
  });
});

describe("assertDeploymentStatusParams (mt#5439)", () => {
  test("service together with all is rejected as a ValidationError", () => {
    expect(() => assertDeploymentStatusParams({ service: "reviewer", all: true })).toThrow(
      ValidationError
    );
  });

  test.each([{}, { service: "reviewer" }, { all: true }, { service: "reviewer", all: false }])(
    "%j is accepted",
    (params) => {
      expect(() => assertDeploymentStatusParams(params)).not.toThrow();
    }
  );
});

/**
 * The wiring half: the registered command actually carries the `validate`
 * phase and the `all` parameter, and the two commands that act on ONE
 * deployment were not given either.
 */
describe("deployment command registration (mt#5439)", () => {
  const IDS = ["deployment.wait-for-latest", STATUS_ID, "deployment.logs"] as const;
  let registeredHere = false;

  beforeAll(() => {
    // Same guard as deployment-command-surface.test.ts: another suite in this
    // process may already have registered these, and a duplicate id throws.
    if (!sharedCommandRegistry.getCommand(IDS[0])) {
      registerDeploymentCommands();
      registeredHere = true;
    }
  });

  afterAll(() => {
    if (!registeredHere) return;
    for (const id of IDS) sharedCommandRegistry.unregisterCommand(id);
  });

  test("deployment.status rejects service + all in its validate phase, before execute", async () => {
    const command = sharedCommandRegistry.getCommand(STATUS_ID);
    expect(command?.validate).toBeDefined();

    await expect(
      command?.validate?.({ service: "reviewer", all: true }, {} as never)
    ).rejects.toThrow(ValidationError);
  });

  test("deployment.status declares the all parameter", () => {
    const command = sharedCommandRegistry.getCommand(STATUS_ID);

    expect(Object.keys(command?.parameters ?? {}).sort()).toEqual(["all", "service"]);
  });

  test("wait-for-latest and logs did not gain an all parameter", () => {
    for (const id of ["deployment.wait-for-latest", "deployment.logs"] as const) {
      const command = sharedCommandRegistry.getCommand(id);
      expect(command, `${id} should be registered`).toBeDefined();
      expect(Object.keys(command?.parameters ?? {})).not.toContain("all");
    }
  });
});
