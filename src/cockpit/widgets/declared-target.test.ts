import { describe, test, expect } from "bun:test";
import type { DeploymentConfig } from "@minsky/domain/deployment";
import { describeDeclaredTarget, GENERIC_REMEDY, resolveDeclaredTarget } from "./declared-target";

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
    expect(target).toEqual({ platform: null, healthUrl: null, remedy: GENERIC_REMEDY });
  });
});
