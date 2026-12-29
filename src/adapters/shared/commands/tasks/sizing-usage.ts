import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { parseUsageLine } from "@minsky/domain/tasks/task-sizing-receipts";
import {
  nodeTranscriptFs,
  type TranscriptFs,
} from "@minsky/domain/capacity/transcript-usage-files";
import { directCollector, type ReceiptReader } from "@minsky/domain/tasks/task-sizing-direct";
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
  archived?: string;
  claude: string;
}
export interface WorkerFiles extends Pick<TranscriptFs, "list"> {
  read(path: string, header: boolean): Promise<string>;
  chunks?: TranscriptFs["chunks"];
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
  async *chunks(path) {
    if (!isAbsolute(path) || (await realpath(path)) !== path)
      throw new Error("Untrusted creator path");
    yield* nodeTranscriptFs.chunks(path);
  },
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
  const codex = env.CODEX_HOME || join(home, ".codex");
  return {
    codex: join(codex, "sessions"),
    archived: join(codex, "archived_sessions"),
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"),
  };
}

type Issues = Set<string>;

type Direct = ReturnType<typeof directCollector>;
const DIRECT_GAP = "direct-read-incomplete";
// The largest creator file in the five-day replay was 464 MB. Stream it
// with a bounded per-record remainder and keep the worker read cap intact.
const CREATOR_BYTES = 512 * 1024 * 1024;

async function readCreator(fs: WorkerFiles, path: string, reader: ReceiptReader, issues: Issues) {
  try {
    if (!fs.chunks) throw new Error("Missing transcript stream");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let rest = "";
    let bytes = 0;
    for await (const chunk of fs.chunks(path)) {
      bytes += chunk.length;
      if (bytes > CREATOR_BYTES) throw new Error("Creator exceeds read limit");
      const text = rest + decoder.decode(chunk, { stream: true });
      let begin = 0;
      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", begin)) {
        reader.push(text.slice(begin, end));
        begin = end + 1;
      }
      rest = text.slice(begin);
      if (rest.length > FILE_BYTES) throw new Error("Oversized transcript record");
    }
    reader.push(rest + decoder.decode());
    reader.finish();
  } catch {
    // intentional-swallow: never disclose paths, user data or OS errors
    issues.add(DIRECT_GAP);
  }
}

function creatorId(head: string) {
  const meta = parseUsageLine(head);
  if (meta?.type !== "session_meta") return null;
  const payload = meta.payload as Record<string, unknown> | undefined;
  if (
    typeof payload?.id !== "string" ||
    payload.parent_thread_id != null ||
    typeof payload.source !== "string"
  )
    return null;
  return payload.id;
}

function includePartial(tasks: FeedbackTask[], readings: WorkerReading[]) {
  return !readings.some((r) => {
    if (r.state !== "complete" || !r.ended) return false;
    const bound = tasks.find((t) => t.taskId === r.taskId)?.through;
    return bound == null || r.ended <= bound;
  });
}

async function codexWorkers(
  tasks: FeedbackTask[],
  roots: WorkerRoots,
  fs: WorkerFiles,
  issues: Issues,
  direct?: Direct
) {
  const owners = new Set<string>();
  let from = Infinity;
  for (const task of tasks) {
    for (const w of task.workspaces) {
      if (!w.owner) continue;
      owners.add(w.owner);
      from = Math.min(from, w.started);
    }
  }
  for (const [owner, created] of direct?.authors ?? []) {
    owners.add(owner);
    from = Math.min(from, created);
  }
  if (!owners.size) return [];
  // Filenames are in a local calendar. Include the preceding UTC day at a boundary.
  const floor = new Date(from - DAY).toISOString().slice(0, 10).replaceAll("-", "");
  const workers: NonNullable<ReturnType<typeof parseCodexWorker>>[] = [];
  // An archive can overlap the live store. Retain only a fingerprint of
  // each body and withhold the child if any copy disagrees or cannot be read.
  const revisions = new Map<string, string>();
  const disputed = new Set<string>();
  const starts = new Map<string, number>();
  const candidates = new Map<string, ReceiptReader>();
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
        if (direct || date >= floor.slice(0, date.length)) await scan(sub, date);
        continue;
      }
      if (entry.isDirectory || !/^rollout-[\da-fT-]+\.jsonl$/.test(name)) continue;
      // A creator may have started months before the task. On older
      // days inspect names only. Never open all the earlier worker files.
      const fileDay = name.slice(8, 18).replaceAll("-", "");
      if (fileDay < floor && (!direct || !owners.has(name.slice(-42, -6)))) continue;
      count++;
      if (count > DEFAULT_LIST_CAP) {
        issues.add("codex-history-truncated");
        return;
      }
      const fileId = name.slice(-42, -6);
      try {
        const head = (await fs.read(sub, true)).split("\n", 1)[0];
        if (!head || !head.trimEnd().endsWith("}")) {
          disputed.add(fileId);
          issues.add(CODEX_GAP);
          continue;
        }
        const creator = direct && creatorId(head);
        if (direct && creator && owners.has(creator) && name.endsWith(`-${creator}.jsonl`)) {
          await readCreator(fs, sub, direct.codex(creator, creator), issues);
          continue;
        }
        const identity = codexIdentity(head);
        // A shorter or unreadable copy may have a valid header without a
        // workspace call. Remember its start before filtering or reading
        // the body so a later retry cannot become the first attempt.
        if (identity && identity.id === fileId) {
          starts.set(fileId, Math.min(starts.get(fileId) ?? Infinity, identity.started));
        }
        if (
          !identity ||
          !owners.has(identity.owner) ||
          identity.started < from ||
          !name.endsWith(`-${identity.id}.jsonl`)
        ) {
          disputed.add(fileId);
          continue;
        }
        const body = await fs.read(sub, false);
        const revision = new Bun.CryptoHasher("sha256").update(body.trimEnd()).digest("hex");
        const previous = revisions.get(identity.id);
        if (previous === revision) continue;
        if (previous !== undefined) disputed.add(identity.id);
        revisions.set(identity.id, revision);
        const lines = body.split("\n");
        const worker = parseCodexWorker(lines);
        if (
          !worker ||
          worker.id !== identity.id ||
          worker.owner !== identity.owner ||
          worker.started !== identity.started ||
          worker.role !== identity.role
        ) {
          disputed.add(identity.id);
          issues.add(CODEX_GAP);
          continue;
        }
        workers.push(worker);
        if (direct && !disputed.has(worker.id)) {
          // Buffer numeric receipts only. Wait until both archives are scanned
          // before deciding which children lack a complete measurement.
          const reader = direct.codex(worker.owner, worker.id);
          for (const line of lines) reader.push(line);
          candidates.set(worker.id, reader);
        }
      } catch {
        // intentional-swallow: these errors include private paths
        disputed.add(fileId);
        issues.add(CODEX_GAP);
      }
    }
  }
  try {
    await scan(roots.codex, "");
  } catch {
    // intentional-swallow: the other archive may still be available
    issues.add(CODEX_GAP);
  }
  if (roots.archived) {
    try {
      await scan(roots.archived, "archived");
    } catch (error) {
      // Not all local installations have archived a conversation.
      if ((error as { code?: string })?.code !== "ENOENT") issues.add(CODEX_GAP);
    }
  }
  const disputedStarts = new Map([...starts].filter(([id]) => disputed.has(id)));
  const linked = linkCodexWorkers(tasks, workers, disputedStarts);
  for (const [id, reader] of candidates) {
    if (!disputed.has(id) && includePartial(tasks, linked.get(id) ?? [])) reader.finish();
  }
  return [...linked.values()].flat();
}

/** Multi-task sidechains may have no invocation for any individual task.
 * Only count isolated responses. A known launch is handled by its own window. */
async function readOtherChildren(
  fs: WorkerFiles,
  directory: string,
  owner: string,
  known: ReadonlySet<string>,
  direct: Direct,
  issues: Issues
) {
  const path = join(directory, owner, "subagents");
  try {
    const children = await fs.list(path);
    let count = 0;
    for (const child of children) {
      const agent = /^agent-([a-f0-9]{1,64})\.jsonl$/.exec(child.name)?.[1];
      if (child.isDirectory || !agent || known.has(`${owner}/${agent}`)) continue;
      if (++count > DEFAULT_LIST_CAP) {
        issues.add(DIRECT_GAP);
        return;
      }
      try {
        const reader = direct.claude(owner, agent);
        for (const line of (await fs.read(join(path, child.name), false)).split("\n"))
          reader.push(line);
        reader.finish();
      } catch {
        // intentional-swallow: other files remain independently verifiable
        issues.add(DIRECT_GAP);
      }
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== "ENOENT") issues.add(DIRECT_GAP);
  }
}

async function claudeWorkers(
  tasks: FeedbackTask[],
  root: string,
  fs: WorkerFiles,
  issues: Issues,
  direct?: Direct
) {
  const launches = tasks.flatMap((task) =>
    task.launches
      .filter((l) => l.agent && l.parent)
      .map((launch) => ({ taskId: task.taskId, launch }))
  );
  const creators = new Set(
    direct ? tasks.flatMap((t) => t.workspaces.flatMap((w) => (w.owner ? [w.owner] : []))) : []
  );
  for (const owner of direct?.authors.keys() ?? []) creators.add(owner);
  if (!launches.length && !creators.size) return [];
  const projects = new Map<string, string[]>();
  const parents = new Set([...creators, ...launches.map((l) => l.launch.parent)]);
  try {
    for (const project of await fs.list(root)) {
      if (!project.isDirectory) continue;
      const directory = join(root, project.name);
      for (const chat of await fs.list(directory)) {
        if (!chat.isDirectory && direct && chat.name.endsWith(".jsonl")) {
          const id = chat.name.slice(0, -6);
          if (creators.has(id) && z.uuid().safeParse(id).success) {
            await readCreator(fs, join(directory, chat.name), direct.claude(id), issues);
          }
        }
        if (!chat.isDirectory || !parents.has(chat.name)) continue;
        projects.set(chat.name, [...(projects.get(chat.name) ?? []), directory]);
      }
    }
  } catch {
    // intentional-swallow: report coverage instead of the raw filesystem error
    issues.add(CLAUDE_GAP);
  }

  const readings: WorkerReading[] = [];
  const unique = [...new Map(launches.map((row) => [JSON.stringify(row), row])).values()];
  const byAgent = Map.groupBy(unique, ({ launch }) => `${launch.parent}/${launch.agent}`);
  if (direct) {
    const known = new Set(byAgent.keys());
    for (const owner of creators) {
      const paths = projects.get(owner);
      if (paths?.length === 1 && paths[0] && z.uuid().safeParse(owner).success)
        await readOtherChildren(fs, paths[0], owner, known, direct, issues);
    }
  }
  for (const { taskId, launch } of unique) {
    const { agent, parent } = launch;
    const related = byAgent.get(`${parent}/${agent}`) ?? [];
    // Never resolve a conflict by input order. Duplicate edges were folded
    // above. Only disjoint windows can share a resumed worker file.
    if (
      related.some(
        ({ launch: other, taskId: id }) =>
          (other !== launch || id !== taskId) &&
          other.started <= (launch.ended ?? Infinity) &&
          launch.started <= (other.ended ?? Infinity)
      )
    ) {
      readings.push({ ...readClaudeWorker(taskId, launch, null), state: "ambiguous" });
      continue;
    }
    let lines: string[] | null = null;
    let meta: string | null = null;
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
        const base = join(dir, parent, "subagents", `agent-${agent}`);
        if (launch.spawnTool != null) meta = await fs.read(`${base}.meta.json`, false);
        const data = await fs.read(`${base}.jsonl`, false);
        lines = data.split("\n");
      } catch {
        // intentional-swallow: missing measurements must not reveal paths
        issues.add(CLAUDE_GAP);
      }
    }
    if (!lines) issues.add(CLAUDE_GAP);
    const reading = readClaudeWorker(taskId, launch, lines, meta);
    readings.push(reading);
    if (
      direct &&
      agent &&
      parent &&
      lines &&
      includePartial(tasks, [reading]) &&
      related.length === 1
    ) {
      const reader = direct.claude(parent, agent);
      for (const line of lines) reader.push(line);
      reader.finish();
    }
  }
  return readings;
}

/** Called only after the same local-caller check as capacity advice. */
export async function collectWorkerReadings(
  tasks: FeedbackTask[],
  roots: WorkerRoots,
  fs: WorkerFiles = liveFiles,
  includeDirect = false
) {
  const issues = new Set<string>();
  const direct = includeDirect ? directCollector(tasks) : undefined;
  const codex = await codexWorkers(tasks, roots, fs, issues, direct);
  const claude = await claudeWorkers(tasks, roots.claude, fs, issues, direct);
  return {
    workers: [...codex, ...claude],
    issues: [...issues],
    ...(direct && { direct: direct.results(), shared: direct.shared() }),
  };
}
