/**
 * Starts Minsky processes in tests so that they cannot see this machine's configuration.
 *
 * `tests/setup.ts` already isolates the test process and everything it starts. What this adds is
 * described in `isolated-services.ts`, which scripts use directly.
 */
import { afterAll } from "bun:test";
import { createIsolatedServices } from "./isolated-services";

export { minskyEnvironment, writeDecoyConfig } from "./isolated-services";

/**
 * Start Minsky processes that cannot see this machine's configuration. Call this once, at the top
 * level of a test file: it registers an `afterAll` that kills what is still running and removes the
 * folder. The pre-commit hook runs tests with the environment of the Minsky server itself, so an
 * empty HOME alone would not be enough.
 */
export function isolatedMinsky() {
  const services = createIsolatedServices();
  // Normally nothing is left by now. A test that failed before it could stop its process leaves one
  // behind, which would keep running and could hold a port.
  afterAll(() => services.stop());
  return services;
}
