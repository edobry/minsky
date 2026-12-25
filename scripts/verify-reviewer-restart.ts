#!/usr/bin/env bun
/**
 * What happens to waiting reviews when the Reviewer process is replaced.
 *
 * Real Reviewer processes run against a throwaway Postgres in Docker, a fake GitHub and a
 * fake `claude` program. Nothing reaches the network, the operator's configuration, the live
 * database or a model.
 *
 *   bun scripts/verify-reviewer-restart.ts [--check <name>] [--server <path to server.ts>] [--keep-logs]
 *
 * Six checks:
 *   crash    A Reviewer is killed during six reviews. Its `claude` runs end with it. The next
 *            one reviews all six heads, once each, together.
 *   records  Twenty webhook records that are not reviews and three that are: all three are
 *            recovered. The sweeper is off, so only the recovery can find them.
 *   overlap  A second Reviewer starts while the first still runs three reviews. It leaves them
 *            alone, and takes them over when the first one is killed.
 *   merge    The checkout moves to new code while three reviews run, and three more are requested:
 *            by a push, at `/retrigger` and with a `/review` comment. The Reviewer finishes the
 *            three, starts no other, and exits. The next one starts the other three together. The
 *            sweeper is off. Takes a minute longer, because the checkout is read once a minute.
 *   stop     The same with a SIGTERM in place of the new code. The drain is two seconds and must
 *            not count while the reviews still have time. A second SIGTERM makes it count.
 *   hold     The same with a SIGUSR2, as before a rollout. The Reviewer stays up when its reviews
 *            have ended, and exits at the SIGTERM. One that never gets it exits when its time is up.
 *
 * Exit codes: 0 all checks passed, or skipped because Docker is not available; 1 a check failed.
 */

import { createHmac, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import postgres from "postgres";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const OWNER = "fixture-owner";
const REPO = "fixture-repo";
const BOT = "fixture-reviewer";
const SECRET = "fixture-webhook-secret";
const TOKEN = "fixture-token";
const HEALTH_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 60_000;
/** Reviews that belong together may start this far apart. */
const TOGETHER_MS = 10_000;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

const SERVER = resolve(
  option("--server") ?? join(import.meta.dir, "../services/reviewer/src/server.ts")
);

const dir = mkdtempSync(join(tmpdir(), "reviewer-restart-"));
const startsFile = join(dir, "claude-starts.log");
const releaseFile = join(dir, "release");
const gitHeadFile = join(dir, "git-head");
const servers = new Set<ReturnType<typeof Bun.spawn>>();

// ---------------------------------------------------------------------------
// Fake GitHub
// ---------------------------------------------------------------------------

interface PostedReview {
  pr: number;
  commit: string;
  at: string;
}

const headOf = (pr: number) => pr.toString(16).padStart(4, "0").repeat(10);
let openPrs: number[] = [];
let posted: PostedReview[] = [];

const pullJson = (pr: number) => ({
  number: pr,
  title: `Fixture ${pr}`,
  body: `<!-- minsky:tier=3 -->\nFIXTURE-PR-${pr}-END`,
  state: "open",
  draft: false,
  merged: false,
  changed_files: 1,
  user: { login: "fixture-author" },
  head: {
    sha: headOf(pr),
    ref: `branch-${pr}`,
    repo: { name: REPO, full_name: `${OWNER}/${REPO}`, owner: { login: OWNER } },
  },
  base: {
    sha: "b".repeat(40),
    ref: "main",
    repo: { name: REPO, full_name: `${OWNER}/${REPO}`, owner: { login: OWNER } },
  },
});

const reviewJson = (review: PostedReview, id: number) => ({
  id,
  user: { login: `${BOT}[bot]`, type: "Bot" },
  state: "APPROVED",
  body: "fixture",
  commit_id: review.commit,
  submitted_at: review.at,
  html_url: `https://github.invalid/${review.pr}#${id}`,
});

const DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

const github = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const repo = `/repos/${OWNER}/${REPO}`;
    const pull = pathname.match(new RegExp(`^${repo}/pulls/(\\d+)(/\\w+)?$`));
    const pr = Number(pull?.[1]);

    if (pathname.endsWith("/access_tokens")) {
      const expires = new Date(Date.now() + 3_600_000).toISOString();
      return Response.json({ token: "fixture-token", expires_at: expires }, { status: 201 });
    }
    if (pathname === "/app") return Response.json({ slug: BOT });
    if (pathname === `${repo}/pulls`) return Response.json(openPrs.map(pullJson));
    if (pull && !pull[2]) {
      return request.headers.get("accept")?.includes("diff")
        ? new Response(DIFF)
        : Response.json(pullJson(pr));
    }
    if (pull?.[2] === "/files") {
      const patch = "@@ -1 +1 @@\n-old\n+new";
      return Response.json([
        { filename: "a.ts", status: "modified", additions: 1, deletions: 1, patch },
      ]);
    }
    if (pull?.[2] === "/reviews") {
      if (request.method === "GET") {
        return Response.json(posted.filter((review) => review.pr === pr).map(reviewJson));
      }
      const { commit_id } = (await request.json()) as { commit_id?: string };
      const review = { pr, commit: commit_id ?? headOf(pr), at: new Date().toISOString() };
      posted.push(review);
      return Response.json(reviewJson(review, posted.length));
    }
    if (pathname === "/graphql") {
      const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return Response.json({
        data: { repository: { pullRequest: { reviewThreads: empty } } },
      });
    }
    if (pathname.endsWith("/check-runs")) {
      return request.method === "GET"
        ? Response.json({ total_count: 0, check_runs: [] })
        : Response.json({ id: 1, html_url: "https://github.invalid/check" }, { status: 201 });
    }
    if (request.method === "GET") return Response.json([]);
    return Response.json({ id: 1 }, { status: 201 });
  },
});

// ---------------------------------------------------------------------------
// Fake `claude` and `git`, and the preload that keeps a Reviewer off the network
// ---------------------------------------------------------------------------

const binDir = join(dir, "bin");
mkdirSync(binDir);

// Notes which pull request it was started for, waits for the release file, approves.
const CLAUDE = `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const pr = (await Bun.stdin.text()).match(/FIXTURE-PR-(\\d+)-END/)?.[1];
appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify({ pr: Number(pr), at: Date.now(), pid: process.pid }) + "\\n");
for (let waited = 0; waited < 180_000 && !existsSync(${JSON.stringify(releaseFile)}); waited += 100) await Bun.sleep(100);
console.log(JSON.stringify({ subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 },
  structured_output: { findings: [], spec_verifications: [],
    documentation_impact: { kind: "no-update-needed", evidence: "Fixture review." },
    conclude: { event: "APPROVE", summary: "Fixture review." } } }));
`;
writeFileSync(join(binDir, "claude"), CLAUDE);
chmodSync(join(binDir, "claude"), 0o755);

// A checkout whose HEAD is in a file, and whose every move changes the Reviewer's own code.
const GIT = `#!/bin/sh
case "$1" in
  rev-parse) cat ${JSON.stringify(gitHeadFile)} ;;
  diff) printf 'services/reviewer/src/server.ts\\0' ;;
  *) exit 1 ;;
esac
`;
writeFileSync(join(binDir, "git"), GIT);
chmodSync(join(binDir, "git"), 0o755);
writeFileSync(gitHeadFile, "a".repeat(40));

const preload = join(dir, "preload.ts");
writeFileSync(
  preload,
  `const real = globalThis.fetch;
globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.hostname !== "api.github.com") throw new Error("fixture: no network, asked for " + url.hostname);
  return real("http://127.0.0.1:${github.port}" + url.pathname + url.search, init);
}, real);
`
);

// ---------------------------------------------------------------------------
// Reviewer processes
// ---------------------------------------------------------------------------

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

interface Reviewer {
  name: string;
  url: string;
  kill: () => Promise<void>;
  signal: (name: "SIGTERM" | "SIGUSR2") => void;
  exitCode: () => number | null;
}

async function until(what: string, timeoutMs: number, done: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await done()) return true;
    await Bun.sleep(100);
  }
  console.error(`  timed out after ${timeoutMs}ms waiting for ${what}`);
  return false;
}

interface ReviewerOptions {
  sweeper?: boolean;
  followsCheckout?: boolean;
  env?: Record<string, string>;
}

async function startReviewer(
  name: string,
  dbUrl: string,
  { sweeper = true, followsCheckout = false, env = {} }: ReviewerOptions = {}
): Promise<Reviewer> {
  // A free port, released again right before the Reviewer binds it.
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);

  const child = Bun.spawn([process.execPath, "--preload", preload, SERVER], {
    cwd: dirname(SERVER),
    stdout: Bun.file(join(dir, `${name}.log`)),
    stderr: Bun.file(join(dir, `${name}.err`)),
    // Not the caller's environment: that may name the live database or hold real keys.
    env: {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: dir,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      XDG_CONFIG_HOME: dir,
      XDG_STATE_HOME: dir,
      TMPDIR: dir,
      PORT: String(port),
      MINSKY_PERSISTENCE_POSTGRES_URL: dbUrl,
      MINSKY_REVIEWER_APP_ID: "1",
      MINSKY_REVIEWER_INSTALLATION_ID: "1",
      MINSKY_REVIEWER_PRIVATE_KEY: privateKey,
      MINSKY_REVIEWER_WEBHOOK_SECRET: SECRET,
      MINSKY_REVIEWER_TIER2_ENABLED: "true",
      REVIEWER_PROVIDER: "anthropic",
      REVIEWER_ANTHROPIC_AUTH: "subscription",
      REVIEWER_DISABLE_STALENESS_EXIT: followsCheckout ? "0" : "1",
      MINSKY_MCP_AUTH_TOKEN: TOKEN,
      SWEEPER_ENABLED: String(sweeper),
      SWEEPER_REPO_OWNER: OWNER,
      SWEEPER_REPO_NAME: REPO,
      MERGE_STATE_SWEEPER_ENABLED: "false",
      PR_WATCH_ENABLED: "false",
      ...env,
    },
  });
  servers.add(child);
  const url = `http://127.0.0.1:${port}`;
  const healthy = await until(`${name} to answer`, HEALTH_TIMEOUT_MS, async () => {
    if (child.exitCode !== null) return true;
    try {
      return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_000) })).ok;
    } catch {
      // intentional-swallow: not listening yet; the timeout above reports a Reviewer that never does
      return false;
    }
  });
  if (!healthy || child.exitCode !== null) {
    throw new Error(`${name} did not start:\n${logTail(name)}`);
  }
  return {
    name,
    url,
    // A process that a signal ended has no exit code of its own.
    exitCode: () => child.exitCode ?? (child.signalCode ? -1 : null),
    signal: (name) => child.kill(name),
    kill: async () => {
      child.kill("SIGKILL");
      await child.exited;
      servers.delete(child);
    },
  };
}

function logTail(name: string): string {
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const all = `${read(join(dir, `${name}.log`))}${read(join(dir, `${name}.err`))}`;
  return all.split("\n").slice(-40).join("\n");
}

const pullRequestEvent = (pr: number, action: string) => ({
  action,
  number: pr,
  pull_request: pullJson(pr),
  repository: { name: REPO, full_name: `${OWNER}/${REPO}`, owner: { login: OWNER } },
});

async function sendWebhook(
  reviewer: Reviewer,
  pr: number,
  event = "pull_request",
  payload: object = pullRequestEvent(pr, "synchronize")
): Promise<void> {
  const body = JSON.stringify(payload);
  const response = await fetch(`${reviewer.url}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": `delivery-${pr}`,
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`webhook for ${pr} answered ${response.status}`);
}

interface ClaudeStart {
  pr: number;
  at: number;
  pid: number;
}

function isRunning({ pid }: ClaudeStart): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // intentional-swallow: no such process is the answer "no"
    return false;
  }
}

const claudeStarts = (): ClaudeStart[] =>
  existsSync(startsFile)
    ? readFileSync(startsFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ClaudeStart)
    : [];

/** Forget the pull requests and `claude` runs of the check before. */
function reset(prs: number[]): void {
  openPrs = prs;
  posted = [];
  rmSync(startsFile, { force: true });
  rmSync(releaseFile, { force: true });
}

const numbers = (values: number[]) => [...values].sort((a, b) => a - b);
const same = (a: number[], b: number[]) => numbers(a).join() === numbers(b).join();
const spread = (starts: ClaudeStart[]) =>
  Math.max(...starts.map((s) => s.at)) - Math.min(...starts.map((s) => s.at));

/** Let every waiting `claude` finish, and wait until each head has its review. */
async function finishReviews(prs: number[]): Promise<number[]> {
  writeFileSync(releaseFile, "");
  await until("the reviews to be posted", 30_000, () => posted.length >= prs.length);
  // Long enough for a second review of a head to show up as well.
  await Bun.sleep(2_000);
  return posted.map((review) => review.pr);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

type Check = { name: string; pass: boolean } & Record<string, unknown>;

async function crash(dbUrl: string): Promise<Check> {
  const prs = [1, 2, 3, 4, 5, 6];
  reset(prs);
  const first = await startReviewer("crash-1", dbUrl);
  await Promise.all(prs.map((pr) => sendWebhook(first, pr)));
  const running = await until("six running reviews", START_TIMEOUT_MS, () =>
    same(
      claudeStarts().map((s) => s.pr),
      prs
    )
  );
  if (!running)
    throw new Error(`the first Reviewer did not start six reviews\n${logTail("crash-1")}`);
  const runsOfTheFirst = claudeStarts();
  await first.kill();
  const killedAt = Date.now();
  await until(
    "the killed Reviewer's claude runs to end",
    5_000,
    () => !runsOfTheFirst.some(isRunning)
  );
  const leftoverRuns = runsOfTheFirst.filter(isRunning).length;

  const second = await startReviewer("crash-2", dbUrl);
  const again = () => claudeStarts().filter((s) => s.at > killedAt);
  await until("six reviews by the second Reviewer", START_TIMEOUT_MS, () => again().length >= 6);
  const restarted = again();
  const reviewed = await finishReviews(prs);
  await second.kill();
  return {
    name: "crash",
    pass:
      same(
        restarted.map((s) => s.pr),
        prs
      ) &&
      spread(restarted) <= TOGETHER_MS &&
      same(reviewed, prs) &&
      leftoverRuns === 0,
    leftoverRuns,
    restarted: numbers(restarted.map((s) => s.pr)),
    startedWithinMs: restarted.length > 0 ? spread(restarted) : null,
    lastStartAfterKillMs: Math.max(0, ...restarted.map((s) => s.at - killedAt)),
    postedReviews: numbers(reviewed),
  };
}

async function records(dbUrl: string): Promise<Check> {
  const prs = [11, 12, 13];
  reset(prs);
  // Creates the tables.
  await (await startReviewer("records-setup", dbUrl, { sweeper: false })).kill();
  const sql = postgres(dbUrl, { max: 1 });
  try {
    const insert = (id: string, event: object, secondsAgo: number) =>
      sql`INSERT INTO reviewer_webhook_events (delivery_id, event_type, headers, body, outcome, received_at)
          VALUES (${id}, 'pull_request', '{}'::jsonb, ${sql.json(event as never)}, 'received',
                  now() - ${secondsAgo} * interval '1 second')`;
    for (let i = 0; i < 20; i++) {
      await insert(`labeled-${i}`, pullRequestEvent(100 + i, "labeled"), 600 - i);
    }
    for (const pr of prs) await insert(`delivery-${pr}`, pullRequestEvent(pr, "opened"), 60);

    const reviewer = await startReviewer("records", dbUrl, { sweeper: false });
    await until("three recovered reviews", 20_000, () => claudeStarts().length >= prs.length);
    const started = claudeStarts().map((s) => s.pr);
    const reviewed = await finishReviews(prs);
    await reviewer.kill();
    return {
      name: "records",
      pass: same(started, prs) && same(reviewed, prs),
      recovered: numbers(started),
      postedReviews: numbers(reviewed),
    };
  } finally {
    await sql.end();
  }
}

async function overlap(dbUrl: string): Promise<Check> {
  const prs = [21, 22, 23];
  reset(prs);
  const first = await startReviewer("overlap-1", dbUrl);
  await Promise.all(prs.map((pr) => sendWebhook(first, pr)));
  await until("three running reviews", START_TIMEOUT_MS, () => claudeStarts().length >= prs.length);

  const second = await startReviewer("overlap-2", dbUrl);
  await Bun.sleep(20_000);
  const whileBothRun = claudeStarts().length - prs.length;

  await first.kill();
  const killedAt = Date.now();
  const again = () => claudeStarts().filter((s) => s.at > killedAt);
  await until("the takeover", START_TIMEOUT_MS, () => again().length >= prs.length);
  const taken = again();
  const reviewed = await finishReviews(prs);
  await second.kill();
  return {
    name: "overlap",
    pass:
      whileBothRun === 0 &&
      same(
        taken.map((s) => s.pr),
        prs
      ) &&
      spread(taken) <= TOGETHER_MS &&
      same(reviewed, prs),
    secondReviewsWhileBothRun: whileBothRun,
    takenOver: numbers(taken.map((s) => s.pr)),
    lastStartAfterKillMs: Math.max(0, ...taken.map((s) => s.at - killedAt)),
    postedReviews: numbers(reviewed),
  };
}

const merge = (dbUrl: string): Promise<Check> =>
  finishThenRestart("merge", dbUrl, 30, {
    options: { followsCheckout: true },
    makeRestartDue: async () => {
      writeFileSync(gitHeadFile, "b".repeat(40));
      await until("the Reviewer to notice the new code", 70_000, () =>
        logTail("merge-1").includes("staleness_exit.pending")
      );
    },
  });

async function stop(dbUrl: string): Promise<Check> {
  const options = {
    env: { REVIEWER_DRAIN_TIMEOUT_MS: "2000", REVIEWER_STOP_LIMIT_SECONDS: "60" },
  };
  const once = await finishThenRestart("stop", dbUrl, 40, {
    options,
    makeRestartDue: async (reviewer) => {
      reviewer.signal("SIGTERM");
      await until("the Reviewer to notice the signal", 5_000, () =>
        logTail("stop-1").includes("shutdown_signal")
      );
    },
  });

  reset([51]);
  const reviewer = await startReviewer("stop-twice", dbUrl, { sweeper: false, ...options });
  const { stopLimitSeconds } = await health(reviewer);
  await sendWebhook(reviewer, 51);
  await until("a running review", START_TIMEOUT_MS, () => claudeStarts().length >= 1);
  reviewer.signal("SIGTERM");
  await Bun.sleep(4_000);
  const waitsAfterOne = reviewer.exitCode() === null;
  const secondAt = Date.now();
  reviewer.signal("SIGTERM");
  await until("the Reviewer to exit", 20_000, () => reviewer.exitCode() !== null);
  const exitedAfterSecondMs = Date.now() - secondAt;
  await until("its claude run to end", 5_000, () => !claudeStarts().some(isRunning));
  const leftoverRuns = claudeStarts().filter(isRunning).length;
  return {
    ...once,
    pass:
      once.pass &&
      stopLimitSeconds === 60 &&
      waitsAfterOne &&
      exitedAfterSecondMs < 5_000 &&
      reviewer.exitCode() === 1 &&
      leftoverRuns === 0,
    stopLimitSeconds,
    waitsAfterOne,
    exitedAfterSecondMs,
    exitCodeAfterTwo: reviewer.exitCode(),
    leftoverRuns,
  };
}

async function hold(dbUrl: string): Promise<Check> {
  let staysUp = false;
  const swapped = await finishThenRestart("hold", dbUrl, 60, {
    options: { env: { REVIEWER_STOP_LIMIT_SECONDS: "60" } },
    makeRestartDue: async (reviewer) => {
      reviewer.signal("SIGUSR2");
      await until("the hold", 5_000, async () => (await health(reviewer)).onHold === true);
    },
    whenReleased: async (reviewer) => {
      await until("the reviews to end", 10_000, async () => {
        return (await health(reviewer)).inflightCount === 0;
      });
      await Bun.sleep(3_000);
      staysUp = reviewer.exitCode() === null;
      reviewer.signal("SIGTERM");
    },
  });

  const forgotten = await startReviewer("hold-forgotten", dbUrl, {
    sweeper: false,
    env: { REVIEWER_STOP_LIMIT_SECONDS: "3" },
  });
  const heldAt = Date.now();
  forgotten.signal("SIGUSR2");
  await until("the forgotten Reviewer to exit", 15_000, () => forgotten.exitCode() !== null);
  const forgottenExitedAfterMs = Date.now() - heldAt;
  return {
    ...swapped,
    pass:
      swapped.pass &&
      staysUp &&
      forgotten.exitCode() === 0 &&
      forgottenExitedAfterMs >= 2_900 &&
      forgottenExitedAfterMs < 8_000,
    staysUp,
    forgottenExitedAfterMs,
    forgottenExitCode: forgotten.exitCode(),
  };
}

interface Health {
  inflightCount?: number;
  onHold?: boolean;
  stopLimitSeconds?: number;
}

/** What `/health` says; nothing when the Reviewer does not answer. */
async function health(reviewer: Reviewer): Promise<Health> {
  try {
    const response = await fetch(`${reviewer.url}/health`, { signal: AbortSignal.timeout(2_000) });
    return (await response.json()) as Health;
  } catch {
    // intentional-swallow: the caller waits for a value and reports the timeout
    return {};
  }
}

/**
 * Three reviews run when `makeRestartDue` happens, and three more are asked for after it: by a
 * push, at `/retrigger` and with a comment. The numbers of the pull requests start after `base`.
 */
async function finishThenRestart(
  name: string,
  dbUrl: string,
  base: number,
  steps: {
    options: ReviewerOptions;
    makeRestartDue: (reviewer: Reviewer) => Promise<void>;
    whenReleased?: (reviewer: Reviewer) => Promise<void>;
  }
): Promise<Check> {
  const options = { sweeper: false, ...steps.options };
  const running = [base + 1, base + 2, base + 3];
  const [pushed, retriggered, commented] = [base + 4, base + 5, base + 6];
  const requested = [pushed, retriggered, commented];
  reset([...running, ...requested]);
  // Reviewed an hour ago. Asking for it by name must still get it a new review.
  const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  posted = [{ pr: retriggered, commit: headOf(retriggered), at: anHourAgo }];
  const first = await startReviewer(`${name}-1`, dbUrl, options);
  await Promise.all(running.map((pr) => sendWebhook(first, pr)));
  await until("three running reviews", START_TIMEOUT_MS, () => claudeStarts().length >= 3);

  await steps.makeRestartDue(first);
  const refused: number[] = [];
  const request = async (pr: number, send: () => Promise<void>) => {
    try {
      await send();
    } catch (error) {
      refused.push(pr);
      console.error(`  request for ${pr} failed: ${getLoggableErrorSummary(error)}`);
    }
  };
  await request(pushed, () => sendWebhook(first, pushed));
  await request(retriggered, async () => {
    const response = await fetch(`${first.url}/retrigger`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ owner: OWNER, repo: REPO, pr: retriggered }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`/retrigger answered ${response.status}`);
  });
  const author = { login: "fixture-author" };
  await request(commented, () =>
    sendWebhook(first, commented, "issue_comment", {
      action: "created",
      issue: { number: commented, state: "open", pull_request: {}, user: author },
      comment: { body: "/review", author_association: "OWNER", user: author },
      repository: pullRequestEvent(commented, "created").repository,
    })
  );
  await Bun.sleep(5_000);
  const startedByOldCode = claudeStarts().slice(3);

  const releasedAt = Date.now();
  writeFileSync(releaseFile, "");
  await steps.whenReleased?.(first);
  await until("the Reviewer to exit", 30_000, () => first.exitCode() !== null);
  const exitedAfterMs = Date.now() - releasedAt;
  const finished = posted.slice(1).map((review) => review.pr);
  rmSync(releaseFile, { force: true });

  const second = await startReviewer(`${name}-2`, dbUrl, options);
  await until("the requested reviews", START_TIMEOUT_MS, () => claudeStarts().length >= 6);
  const next = claudeStarts().slice(3 + startedByOldCode.length);
  const reviewed = await finishReviews([...running, ...requested, retriggered]);
  await second.kill();
  return {
    name,
    pass:
      refused.length === 0 &&
      startedByOldCode.length === 0 &&
      first.exitCode() === 0 &&
      same(finished, running) &&
      same(
        next.map((s) => s.pr),
        requested
      ) &&
      spread(next) <= TOGETHER_MS &&
      same(reviewed, [...running, ...requested, retriggered]),
    refused,
    startedByOldCode: numbers(startedByOldCode.map((s) => s.pr)),
    finishedBeforeExit: numbers(finished),
    exitCode: first.exitCode(),
    exitedAfterMs,
    startedByNewCode: numbers(next.map((s) => s.pr)),
    postedReviews: numbers(reviewed),
  };
}

// ---------------------------------------------------------------------------

try {
  preflight();
} catch (error) {
  console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
  process.exit(0);
}

const handle = newHandle("reviewer-restart");
let failed = true;
try {
  const { port } = await startThrowawayPostgres(handle, "reviewer-restart", "postgres");
  const results: Check[] = [];
  const only = option("--check");
  const checks = [crash, records, overlap, merge, stop, hold].filter(
    (c) => !only || c.name === only
  );
  if (checks.length === 0) throw new Error(`no check is called ${only}`);
  for (const check of checks) {
    // Each check gets its own database, so a mark or a record cannot leak into the next.
    const admin = postgres(`postgresql://postgres@127.0.0.1:${port}/postgres`, { max: 1 });
    await admin.unsafe(`CREATE DATABASE "${check.name}"`);
    await admin.end();
    const result = await check(`postgresql://postgres@127.0.0.1:${port}/${check.name}`);
    results.push(result);
    console.log(`${result.pass ? "PASS" : "FAIL"} ${JSON.stringify(result)}`);
  }
  failed = results.some((result) => !result.pass);
} finally {
  // Releases any fake `claude` a killed Reviewer left behind, then gives it a moment to exit.
  writeFileSync(releaseFile, "");
  for (const child of servers) child.kill("SIGKILL");
  await Bun.sleep(500);
  removeThrowawayPostgres(handle);
  await github.stop(true);
  if (failed && process.argv.includes("--keep-logs")) console.log(`logs kept in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
