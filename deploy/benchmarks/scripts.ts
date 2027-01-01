/** The two wrapper scripts as they are shipped: the shared part, then the role's own. */
import common from "./wrappers/common.sh" with { type: "text" };
import grader from "./wrappers/grader.sh" with { type: "text" };
import worker from "./wrappers/worker.sh" with { type: "text" };

export type Role = "worker" | "grader";

export const WRAPPERS: Record<Role, string> = {
  worker: `${common}${worker}`,
  grader: `${common}${grader}`,
};
