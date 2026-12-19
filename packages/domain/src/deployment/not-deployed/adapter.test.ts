import { describe, expect, test } from "bun:test";
import { defineDeployment } from "@minsky/shared/deployment-config";
import { notDeployedAdapterFactory, ServiceNotDeployedError } from "./adapter";

const config = defineDeployment({ platform: "not-deployed", reason: "offline on purpose" });

describe("not-deployed adapter", () => {
  test("every read rejects with the declared reason", async () => {
    const adapter = notDeployedAdapterFactory(config);
    for (const read of [
      () => adapter.getLatestDeploymentStatus(),
      () => adapter.waitForLatestDeployment(),
      () => adapter.getDeploymentLogs(),
    ]) {
      const error = await read().then(
        () => null,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(ServiceNotDeployedError);
      expect((error as Error).message).toContain("not deployed: offline on purpose");
    }
  });

  test("refuses a config for another platform", () => {
    const local = defineDeployment({
      platform: "railway",
      railway: { projectId: "p", environmentId: "e", serviceId: "s" },
    });
    expect(() => notDeployedAdapterFactory(local)).toThrow(/different platform/);
  });
});
