/**
 * Deployment adapter for a service that runs nowhere (`platform: "not-deployed"`,
 * mt#5485). Every read answers with the declared reason, so a deploy tool says
 * "not deployed" plainly instead of probing a host that does not exist.
 */

import { injectable } from "tsyringe";
import type { DeploymentConfig, NotDeployedTargetConfig } from "../config";
import type { DeploymentPlatformAdapter, DeploymentRecord, LogLine } from "../types";

/** Thrown by every read of a service declared `not-deployed`. */
export class ServiceNotDeployedError extends Error {
  constructor(public readonly reason: string) {
    super(`This service is not deployed: ${reason}`);
    this.name = "ServiceNotDeployedError";
  }
}

@injectable()
export class NotDeployedAdapter implements DeploymentPlatformAdapter {
  constructor(private readonly config: NotDeployedTargetConfig) {}

  waitForLatestDeployment(): Promise<DeploymentRecord> {
    return Promise.reject(new ServiceNotDeployedError(this.config.reason));
  }

  getLatestDeploymentStatus(): Promise<DeploymentRecord> {
    return Promise.reject(new ServiceNotDeployedError(this.config.reason));
  }

  getDeploymentLogs(): Promise<LogLine[]> {
    return Promise.reject(new ServiceNotDeployedError(this.config.reason));
  }
}

export function notDeployedAdapterFactory(config: DeploymentConfig): NotDeployedAdapter {
  if (config.platform !== "not-deployed") {
    throw new Error(
      `notDeployedAdapterFactory invoked with a different platform (platform="${config.platform}")`
    );
  }
  return new NotDeployedAdapter(config);
}
