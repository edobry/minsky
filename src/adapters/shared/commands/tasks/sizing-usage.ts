import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  nodeTranscriptFs,
  type TranscriptFs,
} from "@minsky/domain/capacity/transcript-usage-files";
import { DEFAULT_LIST_CAP } from "@minsky/domain/utils/list-pagination";
import type { FeedbackTask, WorkerReading } from "@minsky/domain/tasks/task-sizing-feedback";
import {
  codexIdentity,
  linkCodexWorkers,
  parseCodexWorker,
  readClaudeWorker,
} from "@minsky/domain/tasks/task-sizing-usage";

interface WorkerRoots {
  codex: string;
  claude: string;
}
export interface WorkerFiles extends Pick<TranscriptFs, "list"> {
  read(path: string, header: boolean): Promise<string>;
}

// On the Dec 25-26 sample the largest metadata record was 29 KB and largest
// implementer file 24.5 MB. Stop visibly at the next powers of two.
const HEADER_BYTES = 32 * 1024;
const FILE_BYTES = 32 * 1024 * 1024;
const DAY = 86_400_000;
const CODEX_GAP = "codex-read-incomplete";
const CLAUDE_GAP = "claude-read-incomplete";
const liveFiles: WorkerFiles = {
  list: nodeTranscriptFs.list,
  async read(path, header) {
    if (!isAbsolute(path) || (await realpath(path)) !== path)
      throw new Error("Untrusted worker path");
    const file = Bun.file(path);
    if (header) return file.slice(0, HEADER_BYTES).text();
    if (file.size > FILE_BYTES) throw new Error("Worker exceeds read limit");
    return file.text();
  },
};

export function workerRoots(
  env: Readonly<Record<string, string | undefined>>,
  home = homedir()
): WorkerRoots {
  return {
    codex: join(env.CODEX_HOME || join(home, ".codex"), "sessions"),
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"),
  };
}

type Issues = Set<string>;

async function codexWorkers(tasks: FeedbackTask[], root: string, fs: WorkerFiles, issues: Issues) {
  const owners = new Set<string>();
  let from = Infinity;
  for (const task of tasks) {
    for (const w of task.workspaces) {
      if (!w.owner) continue;
      owners.add(w.owner);
      from = Math.min(from, Math.max(task.ready, w.started));
    }
  }
  if (!owners.size) return [];
  // Filenames are in a local calendar. Include the preceding UTC day at a boundary.
  const floor = new Date(from - DAY).toISOString().slice(0, 10).replaceAll("-", "");
  const workers: ReturnType<typeof parseCodexWorker>[] = [];
  let count = 0;
  async function scan(path: string, prefix: string): Promise<void> {
    if (count > DEFAULT_LIST_CAP) return;
    const entries = (await fs.list(path)).sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (count > DEFAULT_LIST_CAP) return;
      const name = entry.name;
      const sub = join(path, name);
      if (prefix.length < 8) {
        if (!entry.isDirectory || !(prefix ? /^\d{2}$/ : /^\d{4}$/).test(name)) continue;
        const date = prefix + name;
        if (date >= floor.slice(0, date.length)) await scan(sub, date);
        continue;
      }
      if (entry.isDirectory || !/^rollout-[\da-fT-]+\.jsonl$/.test(name)) continue;
      count++;
      if (count > DEFAULT_LIST_CAP) {
        issues.add("codex-history-truncated");
        return;
      }
      try {
        const head = (await fs.read(sub, true)).split("\n", 1)[0];
        if (!head || !head.trimEnd().endsWith("}")) {
          issues.add(CODEX_GAP);
          continue;
        }
        const identity = codexIdentity(head);
        if (
          !identity ||
          !owners.has(identity.owner) ||
          identity.started < from ||
          !name.endsWith(`-${identity.id}.jsonl`)
        )
          continue;
        const worker = parseCodexWorker((await fs.read(sub, false)).split("\n"));
        if (worker?.id === identity.id) workers.push(worker);
        else issues.add(CODEX_GAP);
      } catch {
        // intentional-swallow: these errors include private paths
        issues.add(CODEX_GAP);
      }
    }
  }
  try {
    await scan(root, "");
  } catch {
    // intentional-swallow: the other archive may still be available
    issues.add(CODEX_GAP);
  }
  return linkCodexWorkers(tasks, workers);
}

async function claudeWorkers(tasks: FeedbackTask[], root: string, fs: WorkerFiles, issues: Issues) {
  const launches = tasks.flatMap((task) =>
    task.launches
      .filter((l) => l.agent && l.parent)
      .map((launch) => ({ taskId: task.taskId, launch }))
  );
  if (!launches.length) return [];
  const projects = new Map<string, string[]>();
  const parents = new Set(launches.map((l) => l.launch.parent));
  try {
    for (const project of await fs.list(root)) {
      if (!project.isDirectory) continue;
      const directory = join(root, project.name);
      for (const chat of await fs.list(directory)) {
        if (!chat.isDirectory || !parents.has(chat.name)) continue;
        projects.set(chat.name, [...(projects.get(chat.name) ?? []), directory]);
      }
    }
  } catch {
    // intentional-swallow: report coverage instead of the raw filesystem error
    issues.add(CLAUDE_GAP);
  }

  const seen = new Set<string>();
  const readings: WorkerReading[] = [];
  for (const { taskId, launch } of launches) {
    const { agent, parent } = launch;
    const key = [parent, agent, launch.started].join("/");
    if (seen.has(key)) continue;
    seen.add(key);
    let lines: string[] | null = null;
    const paths = projects.get(parent ?? "") ?? [];
    const dir = paths[0];
    if (
      dir &&
      paths.length === 1 &&
      agent &&
      /^[a-f0-9]{1,64}$/.test(agent) &&
      parent &&
      z.uuid().safeParse(parent).success
    ) {
      try {
        const data = await fs.read(join(dir, parent, "subagents", `agent-${agent}.jsonl`), false);
        lines = data.split("\n");
      } catch {
        // intentional-swallow: missing measurements must not reveal paths
        issues.add(CLAUDE_GAP);
      }
    }
    if (!lines) issues.add(CLAUDE_GAP);
    readings.push(readClaudeWorker(taskId, launch, lines));
  }
  return readings;
}

/** Called only after the same local-caller check as capacity advice. */
export async function collectWorkerReadings(
  tasks: FeedbackTask[],
  roots: WorkerRoots,
  fs: WorkerFiles = liveFiles
) {
  const issues = new Set<string>();
  const codex = await codexWorkers(tasks, roots.codex, fs, issues);
  const claude = await claudeWorkers(tasks, roots.claude, fs, issues);
  return { workers: [...codex, ...claude], issues: [...issues] };
}
