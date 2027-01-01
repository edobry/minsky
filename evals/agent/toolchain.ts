/** What the development environment knows about a repository: see `agent/profile.ts`. */

/**
 * The commands, folders and settings a repository is checked and tested with. The names of the
 * fields are the keys of the preflight records (`pilot/preflight/*.json`), so they stay as the
 * Python has them, and so does their order.
 */
export interface Toolchain {
  language: string;
  /** Folders and files copied into the development container. */
  roots: string[];
  /** Those of them a submission may change. */
  editable: string[];
  /** Production files that are neither checked nor tested. Some toolchains have no such field. */
  assets?: string[];
  check: string[];
  lint: string[];
  test: string[];
  runner: string;
  /** Pairs of a path under `evals/` and the path it is mounted at. */
  mounts: string[][];
  env: Record<string, string>;
  compose: string[];
  hook_typecheck: boolean;
  /** A file that must fail the check: its path, its text and what the check then reports. */
  control: string[];
}
