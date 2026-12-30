/**
 * The Mac's side of enrolment: answer the machines that ask for a Tailnet key.
 *
 * A machine publishes a request on a branch of the repository. A pass reads the
 * requests, creates a one-time key for each, encrypts it to the machine and
 * publishes it on the answer branch. The repository is public, so what the Mac
 * trusts is GitHub's record of who created the request branch. The formats are in
 * `key-handover.ts`, the whole exchange in `docs/claude-cloud-environment.md`.
 *
 * The pass does all the cleaning up: a machine's account may not delete a branch.
 * Requests are handled first and side by side, so that none waits for another.
 *
 * No key and no encrypted block is in a report. An error whose text could hold
 * one is reported in fixed words.
 */

import { getLoggableErrorSummary } from "../../errors/index";
import type { BranchDeletion, BranchListing } from "../../repository/github-branch-message";
import { classifyOctokitError } from "../../repository/github-error-handler";
import { type WorkerKey, WorkerKeyError } from "../../tailscale/worker-keys";
import {
  ANSWER_WAIT_MS,
  deviceSuffix,
  ENROLL_BRANCH_PREFIX,
  ENROLL_REQUEST_MAX_AGE_MS,
  type EnrollBranch,
  enrollBranch,
  type EnrollRequest,
  HandoverRefusedError,
  parseEnrollBranch,
  readEnrollAnswer,
  readEnrollRequest,
  sealSecret,
  writeEnrollAnswer,
} from "./key-handover";

/** How often the cockpit, and a watching run by hand, look for requests. */
export const ENROLL_SWEEP_MS = 10_000;
/** The longest each of the two Tailscale calls that make a key may take. */
export const ENROLL_KEY_CALL_LIMIT_MS = 5_000;
/** The longest the GitHub token request of a pass may take. */
export const ENROLL_TOKEN_LIMIT_MS = 5_000;
/**
 * The most requests, and then the most other exchanges, that one pass handles, all of
 * them at once. So a pass lasts no longer than its slowest ones, however many wait.
 */
export const ENROLL_PER_PASS = 30;
/** After this an answer is nobody's to read: the machine has stopped looking. */
const ANSWER_MAX_AGE_MS = ANSWER_WAIT_MS + 60_000;
/** How far the machine's clock and the Mac's may differ. */
const CLOCK_SKEW_MS = 60_000;
/** The window of the two ceilings. */
const CEILING_WINDOW_MS = 60 * 60_000;

export type ActorCheck = "enforce" | "log" | "off";

export interface EnrollmentSettings {
  /** The Tailnet tag of cloud workers, with `tag:`. */
  tag: string;
  actorCheck: ActorCheck;
  /** GitHub logins that may ask for a key. */
  allowedActors: string[];
  perDevicePerHour: number;
  totalPerHour: number;
  /** Look at this suffix's branches only. */
  only?: string;
  /** Say what a pass would do. Creates, publishes and deletes nothing. */
  dryRun?: boolean;
}

interface IssuedKey {
  suffix: string;
  at: number;
}

/** What one process remembers between its passes. */
export interface EnrollmentState {
  /** Set only while there is nothing to look at again, so that 304 can be trusted. */
  etag?: string;
  /** The keys made within the last hour. */
  issued: IssuedKey[];
  /** Exchanges that have their answer, so that a request left over gets no second key. */
  answered: { exchangeId: string; at: number }[];
  /** How many passes had a list of branches to work on. */
  passes: number;
  /** The listed exchanges: the pass that saw each first, and the last that looked at it, or 0. */
  known: Map<string, { since: number; looked: number }>;
}

export function createEnrollmentState(): EnrollmentState {
  return { issued: [], answered: [], passes: 0, known: new Map() };
}

export interface EnrollmentDeps {
  branches: {
    list(prefix: string, etag: string | undefined): Promise<BranchListing>;
    /** Null when there is no such branch. */
    read(branch: string): Promise<{ message: string; treeSha: string; sha: string } | null>;
    /** Who created the branch and at which commit; null while GitHub lists no creation. */
    creator(branch: string): Promise<{ login: string; sha: string } | null>;
    publish(to: {
      branch: string;
      treeSha: string;
      message: string;
    }): Promise<"created" | "exists">;
    remove(branch: string): Promise<BranchDeletion>;
  };
  keys: {
    create(tag: string): Promise<WorkerKey>;
    remove(key: { id: string; expiresAt: string }): Promise<void>;
  };
  now(): number;
}

export interface EnrollmentEntry {
  branch: string;
  detail: string;
}

const REPORT_LISTS = [
  "answered",
  "planned",
  "waiting",
  "overLimit",
  "refused",
  "stale",
  "cleaned",
  "noted",
] as const;

export type EnrollmentReport = {
  /** True when GitHub said that the list of branches is as it was. */
  unchanged: boolean;
  failed: { branch?: string; step: string; message: string }[];
} & Record<(typeof REPORT_LISTS)[number], EnrollmentEntry[]>;

function emptyReport(): EnrollmentReport {
  return {
    unchanged: false,
    failed: [],
    answered: [],
    planned: [],
    waiting: [],
    overLimit: [],
    refused: [],
    stale: [],
    cleaned: [],
    noted: [],
  };
}

const LINE_LABELS: Record<(typeof REPORT_LISTS)[number], string> = {
  answered: "answered",
  planned: "would",
  waiting: "waiting",
  overLimit: "over the limit",
  refused: "refused",
  stale: "stale",
  cleaned: "cleaned up",
  noted: "note",
};

/** The report as lines of text, none when there is nothing to tell. */
export function reportLines(report: EnrollmentReport): string[] {
  const lines = REPORT_LISTS.flatMap((list) =>
    report[list].map(({ branch, detail }) => `${LINE_LABELS[list]}: ${branch}: ${detail}`)
  );
  for (const { branch, step, message } of report.failed) {
    lines.push(`failed at the step ${step}: ${branch ? `${branch}: ` : ""}${message}`);
  }
  return lines;
}

/** One exchange's branches. */
interface Exchange {
  suffix: string;
  exchangeId: string;
  request?: string;
  answer?: string;
}

function exchangesOf(branches: string[]): Exchange[] {
  const byId = new Map<string, Exchange>();
  for (const name of branches) {
    const parsed: EnrollBranch | null = parseEnrollBranch(name);
    // A name that the machines do not make is not ours to delete.
    if (!parsed) continue;
    const { suffix, exchangeId, kind } = parsed;
    const key = `${suffix}-${exchangeId}`;
    const exchange = byId.get(key) ?? { suffix, exchangeId };
    exchange[kind] = name;
    byId.set(key, exchange);
  }
  return [...byId.values()];
}

/** Whether `sealSecret` accepts the key: RSA of exactly the size it works with. */
function canBeSealedTo(publicKey: string, exchangeId: string): boolean {
  try {
    sealSecret("check", publicKey, exchangeId);
    return true;
  } catch (error) {
    if (!(error instanceof HandoverRefusedError)) throw error;
    return false;
  }
}

/** For a write whose error could repeat what was sent: the HTTP status and nothing else. */
function statusOf(error: unknown): string {
  const status = (error as { classification?: { status?: number } } | null)?.classification?.status;
  const found = status ?? classifyOctokitError(error).status;
  return found ? ` (HTTP ${found})` : "";
}

/** One pass of `sweepEnrollments`. */
class Pass {
  readonly report = emptyReport();

  constructor(
    private readonly deps: EnrollmentDeps,
    private readonly settings: EnrollmentSettings,
    private readonly state: EnrollmentState
  ) {}

  async run(): Promise<EnrollmentReport> {
    const { dryRun, only } = this.settings;
    const prefix = only ? `${ENROLL_BRANCH_PREFIX}${only}-` : ENROLL_BRANCH_PREFIX;
    let listing: BranchListing;
    try {
      listing = await this.deps.branches.list(prefix, dryRun ? undefined : this.state.etag);
    } catch (error) {
      this.fail("list", getLoggableErrorSummary(error));
      return this.report;
    }
    if (listing.unchanged) {
      this.report.unchanged = true;
      return this.report;
    }
    this.forgetOld();
    const exchanges = exchangesOf(listing.branches);
    // A branch that is left needs another look, although the list stays the same.
    if (!dryRun) this.state.etag = exchanges.length === 0 ? listing.etag : undefined;
    this.remember(exchanges);
    const asking = (exchange: Exchange) =>
      exchange.answer === undefined &&
      !this.state.answered.some((done) => done.exchangeId === exchange.exchangeId);
    const requests = this.pick(exchanges.filter(asking));
    const leftOver = this.pick(exchanges.filter((exchange) => !asking(exchange)));
    await Promise.all(requests.map((exchange) => this.look(exchange)));
    await Promise.all(leftOver.map((exchange) => this.look(exchange)));
    return this.report;
  }

  private remember(exchanges: Exchange[]): void {
    const { known } = this.state;
    this.state.passes += 1;
    const since = this.state.passes;
    this.state.known = new Map(
      exchanges.map(({ exchangeId }) => [exchangeId, known.get(exchangeId) ?? { since, looked: 0 }])
    );
  }

  /**
   * What this pass handles. First what no pass has looked at, and of that the latest
   * arrivals, so that a new request never waits behind older ones. Then what was looked
   * at longest ago, so that those that keep waiting take turns.
   */
  private pick(exchanges: Exchange[]): Exchange[] {
    if (this.settings.dryRun) return exchanges;
    const ranked = exchanges.map((exchange) => ({
      exchange,
      entry: this.state.known.get(exchange.exchangeId) ?? { since: 0, looked: 0 },
    }));
    ranked.sort((a, b) => a.entry.looked - b.entry.looked || b.entry.since - a.entry.since);
    const picked = ranked.slice(0, ENROLL_PER_PASS);
    for (const { entry } of picked) entry.looked = this.state.passes;
    return picked.map(({ exchange }) => exchange);
  }

  private forgetOld(): void {
    const since = this.deps.now() - CEILING_WINDOW_MS;
    this.state.issued = this.state.issued.filter(({ at }) => at > since);
    this.state.answered = this.state.answered.filter(({ at }) => at > since);
  }

  private fail(step: string, message: string, branch?: string): void {
    this.report.failed.push({ branch, step, message });
  }

  private note(list: (typeof REPORT_LISTS)[number], branch: string, detail: string): void {
    this.report[list].push({ branch, detail });
  }

  private async look({ request, answer, exchangeId, suffix }: Exchange): Promise<void> {
    try {
      if (answer !== undefined) {
        if (request !== undefined) await this.clean(request, "its answer is there");
        await this.lookAtAnswer(answer, exchangeId);
      } else if (request !== undefined) {
        if (this.state.answered.some((done) => done.exchangeId === exchangeId)) {
          await this.clean(request, "it was answered before");
        } else {
          await this.lookAtRequest(request, suffix, exchangeId);
        }
      }
    } catch (error) {
      // A read or a lookup that failed; the next pass looks again.
      this.fail("read", getLoggableErrorSummary(error), request ?? answer);
    }
  }

  /** Delete a branch and say why, under `list`. */
  private async clean(
    branch: string,
    detail: string,
    list: "cleaned" | "refused" | "stale" = "cleaned"
  ): Promise<void> {
    if (this.settings.dryRun) {
      this.note("planned", branch, `be deleted: ${detail}`);
      return;
    }
    this.note(list, branch, detail);
    try {
      await this.deps.branches.remove(branch);
    } catch (error) {
      this.fail("cleanup", getLoggableErrorSummary(error), branch);
    }
  }

  private async lookAtAnswer(branch: string, exchangeId: string): Promise<void> {
    const head = await this.deps.branches.read(branch);
    if (head === null) return;
    let createdAt: string;
    try {
      ({ createdAt } = readEnrollAnswer(head.message, exchangeId));
    } catch (error) {
      if (!(error instanceof HandoverRefusedError)) throw error;
      await this.clean(branch, "it holds no answer that can be read");
      return;
    }
    if (this.deps.now() - Date.parse(createdAt) > ANSWER_MAX_AGE_MS) {
      await this.clean(branch, "the machine has stopped looking for it");
    }
  }

  private async lookAtRequest(branch: string, suffix: string, exchangeId: string): Promise<void> {
    const head = await this.deps.branches.read(branch);
    if (head === null) return;
    let request: EnrollRequest;
    try {
      request = readEnrollRequest(head.message, exchangeId);
    } catch (error) {
      if (!(error instanceof HandoverRefusedError)) throw error;
      await this.clean(branch, error.message, "refused");
      return;
    }
    const fault = this.faultOf(request, suffix);
    if (fault !== null) {
      await this.clean(branch, fault, "refused");
      return;
    }
    const age = this.deps.now() - Date.parse(request.createdAt);
    if (age > ENROLL_REQUEST_MAX_AGE_MS + CLOCK_SKEW_MS || age < -CLOCK_SKEW_MS) {
      const detail =
        age < 0 ? "it is dated in the future" : "the machine has stopped waiting for it";
      await this.clean(branch, detail, "stale");
      return;
    }
    if (!(await this.mayAsk(branch, head.sha))) return;
    const over = this.overLimit(suffix);
    if (over !== null) {
      this.note("overLimit", branch, over);
      return;
    }
    if (this.settings.dryRun) {
      this.note("planned", branch, `get a key with the tag ${this.settings.tag}`);
      return;
    }
    // The key's place under the ceilings is taken before anything else can run.
    const place = this.countKey(suffix);
    await this.answer(branch, { exchangeId, place }, request.publicKey, head.treeSha);
  }

  private faultOf(request: EnrollRequest, suffix: string): string | null {
    if (request.suffix !== suffix) return "its name and its body tell different machines";
    if (request.sessionId !== undefined && deviceSuffix(request.sessionId) !== suffix) {
      return "its session id does not belong to its name";
    }
    if (!canBeSealedTo(request.publicKey, request.exchangeId)) {
      return "its public key is no RSA key of the expected size";
    }
    return null;
  }

  /**
   * Who pushed the request. GitHub's record says who created the branch, so the
   * request counts only while the branch is at the commit it was created at.
   * False: no key in this pass, and the report says why.
   */
  private async mayAsk(branch: string, headSha: string): Promise<boolean> {
    const { actorCheck, allowedActors } = this.settings;
    if (actorCheck === "off") return true;
    let creator: { login: string; sha: string } | null;
    try {
      creator = await this.deps.branches.creator(branch);
    } catch (error) {
      this.fail("creator", getLoggableErrorSummary(error), branch);
      return actorCheck === "log";
    }
    if (actorCheck === "log") {
      const changed =
        creator !== null && creator.sha !== headSha ? ", and changed after it was created" : "";
      const by = creator?.login ?? "nobody that GitHub lists yet";
      this.note("noted", branch, `created by ${by}${changed}`);
      return true;
    }
    if (creator === null) {
      this.note("waiting", branch, "GitHub does not list yet who created it");
      return false;
    }
    const login = creator.login.toLowerCase();
    const allowed = allowedActors.some((actor) => actor.toLowerCase() === login);
    if (allowed && creator.sha === headSha) return true;
    const why = allowed
      ? "it was changed after it was created"
      : `created by ${creator.login}, who may not ask for a key`;
    await this.clean(branch, why, "refused");
    return false;
  }

  private overLimit(suffix: string): string | null {
    const { perDevicePerHour, totalPerHour } = this.settings;
    const { issued } = this.state;
    if (issued.length >= totalPerHour) return `${totalPerHour} keys in all within an hour`;
    if (issued.filter((key) => key.suffix === suffix).length >= perDevicePerHour) {
      return `${perDevicePerHour} keys for this machine within an hour`;
    }
    return null;
  }

  private async answer(
    request: string,
    { exchangeId, place }: { exchangeId: string; place: IssuedKey },
    publicKey: string,
    treeSha: string
  ): Promise<void> {
    let key: WorkerKey;
    try {
      key = await this.deps.keys.create(this.settings.tag);
    } catch (error) {
      const known = error instanceof WorkerKeyError;
      // The place is given back only if surely no key was made.
      if (known && !error.keyMayExist) {
        this.state.issued = this.state.issued.filter((issued) => issued !== place);
      }
      // Any other error may quote a credential.
      this.fail("key", known ? error.message : "The key could not be created", request);
      return;
    }

    const branch = enrollBranch({ suffix: place.suffix, exchangeId, kind: "answer" });
    let message: string;
    try {
      const sealed = sealSecret(key.authKey, publicKey, exchangeId);
      const createdAt = new Date(this.deps.now()).toISOString();
      message = writeEnrollAnswer({ exchangeId, ...sealed, createdAt });
    } catch {
      // intentional-swallow: fixed words, because the error worked on the key.
      this.fail("seal", "The key could not be sealed", request);
      await this.removeKey(key, request);
      return;
    }
    const outcome = await this.publish({ branch, treeSha, message }, request);
    if (outcome !== "created") await this.removeKey(key, request);
    if (outcome === "failed") return;

    this.state.answered.push({ exchangeId, at: this.deps.now() });
    const detail =
      outcome === "created"
        ? `a key was published, expiring ${key.expiresAt}`
        : "somebody else had answered it, so the key made here was deleted";
    this.note("answered", request, detail);
    try {
      await this.deps.branches.remove(request);
    } catch (error) {
      this.fail("cleanup", getLoggableErrorSummary(error), request);
    }
  }

  private countKey(suffix: string): IssuedKey {
    const issued = { suffix, at: this.deps.now() };
    this.state.issued.push(issued);
    return issued;
  }

  /** "exists": another answer is on the branch. "failed": ours is not there. */
  private async publish(
    to: { branch: string; treeSha: string; message: string },
    request: string
  ): Promise<"created" | "exists" | "failed"> {
    let problem: string;
    try {
      const outcome = await this.deps.branches.publish(to);
      if (outcome === "created") return "created";
      problem = "";
    } catch (error) {
      problem = `The answer branch could not be created${statusOf(error)}`;
    }
    // The reply can be lost although the branch was made, so the branch decides.
    try {
      const head = await this.deps.branches.read(to.branch);
      if (head?.message === to.message) return "created";
      if (head !== null) return "exists";
    } catch (error) {
      this.fail("read", getLoggableErrorSummary(error), to.branch);
    }
    if (problem === "") return "exists";
    this.fail("publish", problem, request);
    return "failed";
  }

  private async removeKey(key: WorkerKey, request: string): Promise<void> {
    const { id, expiresAt } = key;
    try {
      await this.deps.keys.remove({ id, expiresAt });
    } catch (error) {
      const message =
        error instanceof WorkerKeyError
          ? error.message
          : `Key ${id} could not be deleted and expires ${expiresAt}`;
      this.fail("key-removal", message, request);
    }
  }
}

/**
 * One pass over the requests. Never throws for a failure of GitHub or
 * Tailscale: the report names it and its step.
 */
export async function sweepEnrollments(
  deps: EnrollmentDeps,
  settings: EnrollmentSettings,
  state: EnrollmentState
): Promise<EnrollmentReport> {
  return new Pass(deps, settings, state).run();
}
