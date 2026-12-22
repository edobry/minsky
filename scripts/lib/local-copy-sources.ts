/**
 * What the local copy takes and what it leaves out (mt#5827). This is the one
 * place to edit the list. Paths are relative to the home folder.
 */

export interface Source {
  path: string;
  /** A missing required folder makes the run incomplete. A missing optional one is only noted. */
  required: boolean;
}

export const SOURCES: readonly Source[] = [
  { path: ".claude/projects", required: true },
  { path: ".claude/history.jsonl", required: false },
  { path: ".codex/sessions", required: true },
  { path: ".codex/history.jsonl", required: false },
  { path: ".codex/visualizations", required: false },
  { path: ".local/share/minsky", required: true },
  { path: "minsky-harbor", required: false },
  { path: "Cockpit-Home-0UJ94n", required: false },
  { path: "Cockpit-Reading-tr1K9e", required: false },
  { path: "Cockpit-study-Bx1RgF", required: false },
  { path: "Minsky-identity-h1Msey", required: false },
  { path: "Minsky-mark-Ml5HjO", required: false },
];

/** Each folder in here is one Minsky workspace (or a leftover of one). */
export const WORKSPACES_DIR = ".local/state/minsky/sessions";

/**
 * Git checkouts outside the workspaces folder. Each is saved like a workspace,
 * and so is every linked worktree of it.
 */
export const REPOSITORIES: readonly Source[] = [{ path: "Projects/minsky", required: true }];

/** Installed dependencies. They are rebuilt from lock files. */
export const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", ".venv"]);

export const LEFT_OUT: readonly string[] = [
  "node_modules and .venv folders (installed again from lock files)",
  "build output and other git-ignored files in workspaces and checkouts (.minsky/sessions notes are kept)",
  "~/.local/share/minsky-eval-runs (benchmark evidence, over 400,000 files)",
  "~/.password-store (the recovery key must not sit next to the encrypted database copies)",
  "~/Backups, and every folder not named in scripts/lib/local-copy-sources.ts",
];
