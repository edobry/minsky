import { describe, test, expect } from "bun:test";
import type { DeploymentConfig } from "@minsky/domain/deployment";
import {
  describeDeclaredTarget,
  GENERIC_REMEDY,
  resolveDeclaredTarget,
  UNREADABLE_TARGET,
} from "./declared-target";

const LOCAL = {
  platform: "local",
  healthUrl: "http://127.0.0.1:48765/health",
  local: { startCommand: "minsky mcp restart --execute", workingDirectory: ".", port: 48765 },
} as unknown as DeploymentConfig;

const RAILWAY = {
  platform: "railway",
  healthUrl: "https://minsky-mcp-production.up.railway.app/health",
  railway: { projectId: "p", environmentId: "e", serviceId: "s" },
} as unknown as DeploymentConfig;

describe("describeDeclaredTarget", () => {
  test("local target: remedy names the declared start command and not Railway", () => {
    const target = describeDeclaredTarget(LOCAL);
    expect(target.platform).toBe("local");
    expect(target.healthUrl).toBe("http://127.0.0.1:48765/health");
    expect(target.remedy).toContain("minsky mcp restart --execute");
    expect(target.remedy).not.toContain("Railway");
  });

  test("railway target: remedy points at Railway logs", () => {
    const target = describeDeclaredTarget(RAILWAY);
    expect(target.remedy).toBe("Check Railway logs.");
    expect(target.healthUrl).toContain("railway.app");
  });
});

describe("resolveDeclaredTarget", () => {
  test("loads the named service's config", async () => {
    const seen: string[] = [];
    const target = await resolveDeclaredTarget("minsky-mcp", async (s) => {
      seen.push(s);
      return LOCAL;
    });
    expect(seen).toEqual(["minsky-mcp"]);
    expect(target.platform).toBe("local");
  });

  test("an unreadable config yields the generic target instead of throwing", async () => {
    const target = await resolveDeclaredTarget("minsky-mcp", async () => {
      throw new Error("no deploy.config.ts");
    });
    expect(target).toEqual(UNREADABLE_TARGET);
    expect(target).toMatchObject({ platform: null, healthUrl: null, remedy: GENERIC_REMEDY });
  });
});

describe("describeDeclaredTarget: process and public endpoints (mt#5483)", () => {
  const TUNNELLED = {
    platform: "local",
    healthUrl: "https://linkslate.example.ts.net/health",
    local: {
      startCommand: "the tray menu's Reviewer daemon → Restart",
      workingDirectory: "services/reviewer",
      port: 3000,
      publicUrl: "https://linkslate.example.ts.net",
      selfRestart: { how: "it exits when idle", expectWithinSeconds: 120 },
    },
  } as unknown as DeploymentConfig;

  test("a local service published through a tunnel has a loopback process URL and a distinct public URL", () => {
    const target = describeDeclaredTarget(TUNNELLED);
    expect(target.processHealthUrl).toBe("http://127.0.0.1:3000/health");
    expect(target.publicHealthUrl).toBe("https://linkslate.example.ts.net/health");
    expect(target.restartCommand).toBe("the tray menu's Reviewer daemon → Restart");
    expect(target.restartExpectedWithinSeconds).toBe(120);
  });

  test("a local service whose health URL is its own loopback port has one endpoint", () => {
    const target = describeDeclaredTarget(LOCAL);
    expect(target.processHealthUrl).toBe("http://127.0.0.1:48765/health");
    expect(target.publicHealthUrl).toBeNull();
    // LOCAL declares no selfRestart, so there is no bound to hold it to.
    expect(target.restartExpectedWithinSeconds).toBeNull();
  });

  test("loopback on a different port is a different endpoint, so it is probed as the public one", () => {
    const target = describeDeclaredTarget({
      ...TUNNELLED,
      healthUrl: "http://localhost:8080/healthz",
    } as unknown as DeploymentConfig);
    expect(target.processHealthUrl).toBe("http://127.0.0.1:3000/healthz");
    expect(target.publicHealthUrl).toBe("http://localhost:8080/healthz");
  });

  test("a railway target has the same fields: one endpoint, nothing declared about restarts", () => {
    const target = describeDeclaredTarget(RAILWAY);
    expect(target.processHealthUrl).toBe(RAILWAY.healthUrl ?? null);
    expect(target.publicHealthUrl).toBeNull();
    expect(target.restartCommand).toBeNull();
    expect(target.restartExpectedWithinSeconds).toBeNull();
  });
});
