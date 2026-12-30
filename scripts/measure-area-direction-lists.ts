#!/usr/bin/env bun
/**
 * How many new tasks are shown the direction list of their area, and a replay of one filing.
 *
 * ## What question this answers
 *
 * `tasks.create` shows a task that is linked to no direction list the list of its area
 * (`packages/domain/src/tasks/area-direction-lines.ts`). A rule that fires on most creations is
 * noise, and one that never fires is dead. This script runs the shipped rule over the tasks
 * created in a recent window and counts how many it gives lines, and for which list. A task
 * that is linked, and is given the list it serves because a list in its own text is shown
 * first, is counted apart.
 *
 * The rule decides; this script only loads the data once and hands it over in memory. It is
 * wired into nothing.
 *
 * ## Reading the output
 *
 * The count uses each task's tags and parents AS THEY ARE NOW. Their state at creation is not
 * stored, so a task that was linked or tagged later is counted by its present state.
 *
 * `--replay` answers for one filing that never has to exist: a title, tags and a text, with no
 * parent. `--project-of <task>` gives it the project of that task; without it the filing has no
 * project and is compared only with umbrellas that have none either. `--list <task>=<file>`
 * puts the text of a file in place of a task's stored text, to replay against a list as it was
 * on another day.
 *
 * `--through-services` answers the replay through the task service and the task graph of the
 * container, which are what `tasks.create` is wired to, where the other runs answer from one
 * copy of the data in memory. It shows that the rule works against those services. It only
 * reads: the filing it asks about is never stored.
 *
 * ## Egress
 *
 * Reads tasks, parent edges and task texts from the project's own Postgres through the
 * configured persistence provider, with SELECT only, and reads the files named by
 * `--spec-file` and `--list`. Writes to **stdout** (results) and **stderr** (errors) only: no
 * file is written, no network call is made beyond that database connection, no subprocess is
 * started and no third-party SDK is called.
 *
 * By default it prints counts, task ids and line numbers. `--print` also prints lines of a
 * direction list, which are the principal's own words: keep that output out of public places.
 *
 * ## Usage
 *
 *   bun scripts/measure-area-direction-lists.ts
 *   bun scripts/measure-area-direction-lists.ts --days 10 --until 2026-12-30T01:02:45Z --json
 *   bun scripts/measure-area-direction-lists.ts --replay --title "A title" --tag harbour \
 *     --tag ferries [--project-of <task>] [--spec-file <file>] [--list <task>=<file>] [--print]
 *   bun scripts/measure-area-direction-lists.ts --replay --through-services --title "A title" \
 *     --tag harbour [--project-of <task>]
 *
 * Exit 0 = measured or replayed. Exit 1 = a malformed argument, or the data could not be read.
 * Exit 2 = the read succeeded and the window holds no task, which means the query or the window
 * is wrong: never taken for a clean count of zero.
 */

import "reflect-metadata";

import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { CustomConfigFactory, initializeConfiguration } from "@minsky/domain/configuration";
import {
  PersistenceProvider,
  type SqlCapablePersistenceProvider,
} from "@minsky/domain/persistence/types";
import { ALL_PROJECTS } from "@minsky/domain/project/scope";
import {
  areaDirectionLinesFor,
  type AreaDirectionDeps,
  type AreaTaskFacts,
} from "@minsky/domain/tasks/area-direction-lines";
import type { Task } from "@minsky/domain/tasks/types";
import {
  areaDirectionsField,
  renderAreaDirectionsField,
} from "../src/adapters/shared/commands/tasks/area-direction-field";
import { createCliContainer } from "../src/composition/cli";

/** The window of the count: the observed cadence of this project's budgets is five days. */
const DEFAULT_DAYS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The id of the filing that a replay answers for. No stored task carries it. */
const REPLAY_ID = "replay#0";
const MAX_ANCESTORS = 10;

interface Args {
  days: number;
  until: Date;
  json: boolean;
  replay: boolean;
  title: string;
  tags: string[];
  projectOf?: string;
  specFile?: string;
  lists: Map<string, string>;
  print: boolean;
  /** Ask the task service and the graph of the container, not the corpus read into memory. */
  throughServices: boolean;
}

interface Corpus {
  tasks: Task[];
  /** Child to parent. */
  parentOf: Map<string, string>;
  /** The texts that have a Direction heading, and those of the tasks in the window. */
  texts: Map<string, string>;
}

function fail(message: string, code = 1): never {
  process.stderr.write(`[measure-area-direction-lists] ${message}\n`);
  process.exit(code);
}

function parseArgs(argv: readonly string[], now: Date): Args {
  const args: Args = {
    days: DEFAULT_DAYS,
    until: now,
    json: false,
    replay: false,
    title: "",
    tags: [],
    lists: new Map(),
    print: false,
    throughServices: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => argv[++i] ?? fail(`${flag} needs a value`);
    if (flag === "--json") args.json = true;
    else if (flag === "--replay") args.replay = true;
    else if (flag === "--print") args.print = true;
    else if (flag === "--through-services") args.throughServices = true;
    else if (flag === "--title") args.title = value();
    else if (flag === "--tag") args.tags.push(value());
    else if (flag === "--project-of") args.projectOf = value();
    else if (flag === "--spec-file") args.specFile = value();
    else if (flag === "--days") {
      args.days = Number(value());
      if (!(args.days > 0)) fail("--days needs a number above 0");
    } else if (flag === "--until") {
      args.until = new Date(value());
      if (Number.isNaN(args.until.getTime())) fail("--until needs a date, such as 2026-12-30");
    } else if (flag === "--list") {
      const [task, file] = value().split("=");
      if (!task || !file) fail("--list needs <task>=<file>");
      args.lists.set(task, file);
    } else fail(`unknown argument ${flag}`);
  }
  if (args.replay && args.title === "") fail("--replay needs --title");
  return args;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function tagsOf(value: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(text(value) || "[]");
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === "string") : [];
  } catch {
    // intentional-swallow: a row whose tags are not a JSON list carries no tag for this count.
    return [];
  }
}

const rowsOf = (result: unknown): Array<Record<string, unknown>> =>
  Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [];

type Container = Awaited<ReturnType<typeof createCliContainer>>;

async function openContainer(): Promise<Container> {
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const container = await createCliContainer();
  await container.initialize();
  return container;
}

/** Three reads: the tasks, the parent edges, and the texts the rule can need. */
async function readCorpus(container: Container, since: Date): Promise<Corpus> {
  const persistence = container.has("persistence") ? container.get("persistence") : undefined;
  if (
    !(persistence instanceof PersistenceProvider) ||
    !persistence.capabilities.sql ||
    typeof persistence.getDatabaseConnection !== "function"
  ) {
    fail("this measurement needs a SQL-capable persistence provider (Postgres)");
  }
  const db = await (persistence as SqlCapablePersistenceProvider).getDatabaseConnection();
  if (!db) fail("this measurement needs an initialized Postgres connection");

  const [tasks, edges, texts] = await Promise.all([
    db.execute(sql`
      select id, title, status::text as status, kind, tags, project_id as project,
             created_at as created
      from tasks
      where backend = 'minsky'
    `),
    db.execute(sql`
      select from_task_id as child, to_task_id as parent
      from task_relationships
      where type = 'parent'
    `),
    db.execute(sql`
      select s.task_id as id, s.content as content
      from task_specs s
      join tasks t on t.id = s.task_id
      where s.content ~* '(^|\n)#{1,6}[[:space:]]+direction'
         or t.created_at >= ${since.toISOString()}::timestamptz
    `),
  ]);
  return {
    tasks: rowsOf(tasks).map((row) => ({
      id: text(row.id),
      title: text(row.title),
      status: text(row.status),
      kind: text(row.kind),
      tags: tagsOf(row.tags),
      projectId: typeof row.project === "string" ? row.project : null,
      createdAt: row.created instanceof Date ? row.created : new Date(text(row.created)),
    })),
    parentOf: new Map(rowsOf(edges).map((row) => [text(row.child), text(row.parent)])),
    texts: new Map(rowsOf(texts).map((row) => [text(row.id), text(row.content)])),
  };
}

function ancestorsOf(parentOf: Map<string, string>, id: string): string[] {
  const above: string[] = [];
  let next = parentOf.get(id);
  while (next !== undefined && above.length < MAX_ANCESTORS && !above.includes(next)) {
    above.push(next);
    next = parentOf.get(next);
  }
  return above;
}

/** The corpus as the services the rule asks, answered from memory. */
function servicesOver(corpus: Corpus, replaced: Map<string, string>): AreaDirectionDeps {
  return {
    taskService: {
      listTasks: async (options) =>
        corpus.tasks.filter(
          (task) =>
            (!options?.kind || task.kind === options.kind) &&
            (!options?.projectScope ||
              options.projectScope === ALL_PROJECTS ||
              task.projectId === options.projectScope)
        ),
      getTasks: async (ids) => corpus.tasks.filter((task) => ids.includes(task.id)),
      getTaskSpecContent: async (id) => fail(`the text of ${id} was asked for one by one`),
      getTaskSpecTexts: async (ids) =>
        Object.fromEntries(
          ids.flatMap((id) => {
            const found = replaced.get(id) ?? corpus.texts.get(id);
            return found === undefined ? [] : [[id, found]];
          })
        ),
    },
    graph: { getAncestors: async (id) => ancestorsOf(corpus.parentOf, id) },
  };
}

const numberOf = (printed: string): string => printed.split(" ")[0] ?? "";
const percent = (part: number, whole: number): string =>
  whole === 0 ? "0.0%" : `${((part / whole) * 100).toFixed(1)}%`;

async function count(args: Args, corpus: Corpus, since: Date): Promise<void> {
  const created = corpus.tasks.filter(
    (task) =>
      task.createdAt !== undefined && task.createdAt >= since && task.createdAt <= args.until
  );
  if (created.length === 0) fail("no task was created in the window", 2);
  const deps = servicesOver(corpus, new Map());
  const byHome = new Map<string, { shown: number; tag: string }>();
  let shown = 0;
  let unread = 0;
  let failed = 0;
  let behindOwnList = 0;
  let severalLists = 0;
  for (const task of created) {
    const facts: AreaTaskFacts = {
      id: task.id,
      title: task.title,
      spec: corpus.texts.get(task.id) ?? "",
      tags: task.tags ?? [],
      projectId: task.projectId,
    };
    const found = await areaDirectionLinesFor(facts, deps, { now: args.until });
    if (found === null) continue;
    if (found.home === null) failed++;
    else if (found.linkedBy !== undefined) behindOwnList++;
    else if (found.lines.length === 0) unread++;
    else {
      shown++;
      if (found.otherLists.length > 0) severalLists++;
      const entry = byHome.get(found.home) ?? { shown: 0, tag: found.tag ?? "" };
      entry.shown++;
      byHome.set(found.home, entry);
    }
  }
  const homes = [...byHome.entries()]
    .map(([home, entry]) => ({ home, ...entry }))
    .sort((a, b) => b.shown - a.shown || a.home.localeCompare(b.home));
  const result = {
    window: { days: args.days, since: since.toISOString(), until: args.until.toISOString() },
    created: created.length,
    withoutTag: created.filter((task) => (task.tags ?? []).length === 0).length,
    shownAnAreaList: shown,
    share: percent(shown, created.length),
    withSeveralLists: severalLists,
    listCouldNotBeRead: unread,
    lookupFailed: failed,
    linkedBehindOwnList: behindOwnList,
    homes,
  };
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    [
      `window: ${args.days} days, ${result.window.since} to ${result.window.until}`,
      `tasks created: ${result.created} (${result.withoutTag} without any tag)`,
      `shown an area's list: ${shown} (${result.share})`,
      ...homes.map((home) => `  ${home.home}: ${home.shown} (tag "${home.tag}")`),
      `with more than one list sharing a tag: ${severalLists}`,
      `list there and not readable: ${unread}; lookup failed: ${failed}`,
      `linked, and shown the list in their own text before the one they serve: ${behindOwnList}`,
      "tags and parents are read as they are now, not as they were at creation",
      "",
    ].join("\n")
  );
}

/** What a replay asks: the corpus in memory, or the services `tasks.create` itself is given. */
interface ReplaySource {
  deps: AreaDirectionDeps;
  projectId: string | null | undefined;
  replaced: string[];
  through: "memory" | "services";
}

function sourceInMemory(args: Args, corpus: Corpus): ReplaySource {
  const like = args.projectOf
    ? (corpus.tasks.find((task) => task.id === args.projectOf) ??
      fail(`no task ${args.projectOf} to take the project from`))
    : undefined;
  const replaced = new Map(
    [...args.lists.entries()].map(([task, file]) => [task, readFileSync(file, "utf8")])
  );
  return {
    deps: servicesOver(corpus, replaced),
    projectId: like?.projectId,
    replaced: [...replaced.keys()],
    through: "memory",
  };
}

/** The task service and the graph of the container: what the command is wired to. Reads only. */
async function sourceThroughServices(args: Args, container: Container): Promise<ReplaySource> {
  if (args.lists.size > 0) fail("--list replaces a stored text and cannot go through the services");
  if (!container.has("taskService") || !container.has("taskGraphService")) {
    fail("the task services are not in the container");
  }
  const taskService = container.get("taskService");
  const like = args.projectOf
    ? ((await taskService.getTask(args.projectOf)) ??
      fail(`no task ${args.projectOf} to take the project from`))
    : undefined;
  return {
    deps: { taskService, graph: container.get("taskGraphService") },
    projectId: like?.projectId,
    replaced: [],
    through: "services",
  };
}

async function replay(args: Args, source: ReplaySource, now: Date): Promise<void> {
  const { deps } = source;
  const field = await areaDirectionsField(
    {
      id: REPLAY_ID,
      title: args.title,
      spec: args.specFile ? readFileSync(args.specFile, "utf8") : "",
      tags: args.tags,
      projectId: source.projectId,
    },
    { getTaskService: () => deps.taskService, getTaskGraphService: () => deps.graph },
    { now }
  );
  const answer = {
    tags: args.tags,
    through: source.through,
    replacedLists: source.replaced,
    home: field?.home ?? null,
    tag: field?.tag ?? null,
    linkedBy: field?.linkedBy ?? null,
    total: field?.total ?? 0,
    shown: (field?.lines ?? []).map(numberOf),
    notShown: (field?.notShown ?? []).map(numberOf),
    otherLists: field?.otherLists ?? [],
    couldNotLook: field?.couldNotLook ?? null,
  };
  if (args.json) {
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  } else {
    const replacedNote =
      source.replaced.length > 0 ? `; text replaced for ${source.replaced.join(", ")}` : "";
    const tagList = args.tags.join(", ") || "(none)";
    const reached = answer.linkedBy ? `linked by ${answer.linkedBy}` : `tag "${answer.tag}"`;
    process.stdout.write(
      [
        `replay through ${source.through}: tags ${tagList}; no parent${replacedNote}`,
        field === undefined
          ? "nothing is added to the answer"
          : `home: ${answer.home} (${reached}, ${answer.total} lines)`,
        `shown: ${answer.shown.join(" ") || "-"}`,
        `not shown, named by number and title: ${answer.notShown.join(" ") || "-"}`,
        `other lists: ${answer.otherLists.map((other) => `${other.home} (${other.total})`).join(", ") || "-"}`,
        ...(answer.couldNotLook ? [`could not look: ${answer.couldNotLook}`] : []),
        "",
      ].join("\n")
    );
  }
  if (args.print && field) process.stdout.write(`\n${renderAreaDirectionsField(field)}\n`);
}

async function main(): Promise<void> {
  // The one read of the clock: the window, the replay and the printed days all take it from here.
  const now = new Date();
  const args = parseArgs(process.argv.slice(2), now);
  const since = new Date(args.until.getTime() - args.days * DAY_MS);
  const container = await openContainer();
  if (args.replay && args.throughServices) {
    await replay(args, await sourceThroughServices(args, container), now);
    process.exit(0);
  }
  const corpus = await readCorpus(container, since);
  if (corpus.tasks.length === 0) fail("the task table gave no row", 2);
  if (args.replay) await replay(args, sourceInMemory(args, corpus), now);
  else await count(args, corpus, since);
  process.exit(0);
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
});
