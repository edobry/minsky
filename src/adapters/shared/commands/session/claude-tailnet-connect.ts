/**
 * Connect a Claude cloud session to the private Tailnet, with nobody typing a key.
 *
 * The machine makes a key pair and publishes the public part on a throwaway
 * branch. The Mac creates a one-time Tailnet key, encrypts it to that machine and
 * sends it as a message. A start and a resume are the same, because a paused
 * machine loses its place on the Tailnet. The other side is
 * `scripts/cloud-workspace/claude-tailnet-exchange.ts`; the steps are described in
 * `docs/claude-cloud-environment.md`.
 *
 * The key is in no message, argument, result or note, only encrypted. Texts of
 * other programs are not repeated: a failure has fixed text, or the text of an
 * error that is written to be shown.
 */

import type { BranchDeletion } from "@minsky/domain/repository/github-branch-message";
import { claudeSessionUrl, isClaudeSessionId } from "@minsky/domain/session/cloud/claude-session";
import {
  createExchangeId,
  createOneTimeCode,
  deviceSuffix,
  type ExchangeSecret,
  groupHex,
  HandoverRefusedError,
  type HandoverResult,
  readRequest,
  readResult,
  type SealedBlock,
  sealSecret,
} from "@minsky/domain/session/cloud/key-handover";
import { type WorkerKey, WorkerKeyError } from "@minsky/domain/tailscale/worker-keys";
import { type ClaudeCloudDependencies, runClaudeCloudRequest } from "./claude-cloud";

/** Longer than the start hook may take (519 seconds), because its turn comes first. */
export const REQUEST_WAIT_MS = 15 * 60_000;
/** Above the sum of `joinTailnet`'s limits, and below the life of the key. A test compares them. */
export const JOIN_WAIT_MS = 10 * 60_000;
const REQUEST_POLL_MS = 10_000;
const JOIN_POLL_MS = 5_000;
const STATUS_LIMIT_MS = 10_000;
/** Three pings of at most five seconds each. */
const PING_LIMIT_MS = 20_000;

const WORKER_SCRIPT = "bun scripts/cloud-workspace/claude-tailnet-exchange.ts";

/** The first message of a new session. The assignment follows once the machine is connected. */
export const WAITING_BRIEF =
  "Minsky is preparing this machine. Do not run commands and do not change files yet. " +
  "Reply READY and end your turn. Minsky's next messages connect the machine to the private " +
  "Tailnet; the assignment comes after that.";

export { deviceSuffix };

function branchPrefix(suffix: string): string {
  return `claude/tailnet-${suffix}-`;
}

export function exchangeBranch(
  suffix: string,
  kind: "request" | "result",
  exchangeId: string
): string {
  return `${branchPrefix(suffix)}${kind}-${exchangeId}`;
}

export type ConnectStep = "session" | "device" | "ask" | "request" | "key" | "send" | "join";

export interface ConnectRequest {
  sessionId: string;
  /** Where `claude` runs on this Mac; an absolute path. */
  directory: string;
  /** The Tailnet tag of cloud workers, with `tag:`. */
  workerTag: string;
}

export interface ConnectDeps {
  claude: ClaudeCloudDependencies;
  branches: {
    /** Null when there is no such branch. */
    read(branch: string): Promise<string | null>;
    list(prefix: string): Promise<string[]>;
    remove(branch: string): Promise<BranchDeletion>;
  };
  keys: {
    create(tag: string): Promise<WorkerKey>;
    remove(key: { id: string; expiresAt: string }): Promise<void>;
  };
  /** This Mac's own Tailscale client. Never throws: a missing program is a failed result. */
  tailscale(args: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Told what is being waited for. */
  onProgress?(text: string): void;
}

export type ConnectResult = {
  deviceName: string;
  /** What was deleted, and what could not be. */
  notes: string[];
} & (
  | { status: "connected"; address: string; alreadyConnected: boolean }
  | { status: "failed"; failedStep: ConnectStep; message: string }
);

/** A failure whose text is safe to show. */
class StepFailure extends Error {
  constructor(
    readonly step: ConnectStep,
    message: string
  ) {
    super(message);
  }
}

interface Peer {
  HostName?: unknown;
  Online?: unknown;
  Tags?: unknown;
  TailscaleIPs?: unknown;
}

/** One call of `connectClaudeWorkspace`. */
class Connection {
  readonly deviceName: string;
  readonly notes: string[] = [];
  /** Where an unexpected error is counted. */
  step: ConnectStep = "device";
  private readonly suffix: string;
  private readonly exchange: ExchangeSecret = {
    exchangeId: createExchangeId(),
    code: createOneTimeCode(),
  };

  constructor(
    private readonly request: ConnectRequest,
    private readonly deps: ConnectDeps
  ) {
    this.suffix = deviceSuffix(request.sessionId);
    this.deviceName = `claude-cloud-${this.suffix}`;
  }

  async connect(): Promise<{ address: string; alreadyConnected: boolean }> {
    const devices = await this.onlineDevices();
    if (devices === null) {
      throw new StepFailure(
        "device",
        "This Mac's Tailscale client gave no status, so a connection could not be confirmed. " +
          "Start Tailscale and try again; nothing was sent"
      );
    }
    const present = await this.answering(devices);
    if (present !== null) return { address: present, alreadyConnected: true };

    const publicKey = await this.askForPublicKey();
    // The machine can have joined by itself while it was asked, and then needs no key.
    const meanwhile = await this.lookAgain();
    if (meanwhile !== null) return { address: meanwhile, alreadyConnected: true };
    this.step = "key";
    this.deps.onProgress?.("The machine sent its public key. Creating a one-time Tailnet key.");
    const key = await this.createKey();
    try {
      return { address: await this.handOver(key, publicKey), alreadyConnected: false };
    } catch (error) {
      // The key's end comes first: it is still valid for some minutes.
      await this.removeKey(key);
      // A handover can fail because the machine joined by itself.
      const joined = await this.lookAgain();
      if (joined !== null) return { address: joined, alreadyConnected: true };
      throw error;
    }
  }

  /** The address of this session's device if it now answers, or null. */
  private async lookAgain(): Promise<string | null> {
    return this.answering((await this.onlineDevices()) ?? []);
  }

  /** Delete this session's leftover branches. Those of other sessions may be in use. */
  async clearBranches(): Promise<string[]> {
    let branches: string[];
    try {
      branches = await this.deps.branches.list(branchPrefix(this.suffix));
    } catch {
      // intentional-swallow: the returned text says what is left to do.
      return [`GitHub did not list the branches ${branchPrefix(this.suffix)}*; some may be left`];
    }
    const problems: string[] = [];
    for (const branch of branches) {
      if (!(await this.removeBranch(branch))) {
        problems.push(`Branch ${branch} could not be deleted; delete it on GitHub`);
      }
    }
    return problems;
  }

  private async removeBranch(branch: string): Promise<boolean> {
    try {
      const deletion = await this.deps.branches.remove(branch);
      if (deletion !== "already-gone") {
        this.notes.push(`Branch ${branch} was deleted with the ${deletion} token`);
      }
      return true;
    } catch {
      // intentional-swallow: `clearBranches` reports it, after it has tried once more at the end.
      return false;
    }
  }

  /**
   * The addresses of all devices with this name and tag that Tailscale calls
   * online, or null without a status. After a resume the old and the new device
   * have the same name.
   */
  private async onlineDevices(): Promise<string[] | null> {
    const status = await this.deps.tailscale(["status", "--json"], STATUS_LIMIT_MS);
    let peers: Peer[];
    try {
      const parsed = JSON.parse(status.stdout) as {
        BackendState?: unknown;
        Peer?: Record<string, Peer> | null;
      };
      if (parsed.BackendState !== "Running") return null;
      peers = Object.values(parsed.Peer ?? {});
    } catch {
      // intentional-swallow: null is the answer for a client that gives no status.
      return null;
    }
    return peers.flatMap(({ HostName, Online, Tags, TailscaleIPs }) => {
      const tagged = Array.isArray(Tags) && Tags.includes(this.request.workerTag);
      const address = Array.isArray(TailscaleIPs) ? TailscaleIPs[0] : undefined;
      const matches = HostName === this.deviceName && Online === true && tagged;
      return matches && typeof address === "string" ? [address] : [];
    });
  }

  /**
   * The first address that answers a ping: a paused machine can still be listed as
   * online. Over a relay the exit code is 1 although a pong came, so the text counts.
   */
  private async answering(addresses: string[]): Promise<string | null> {
    for (const address of addresses) {
      const ping = ["ping", "--until-direct=false", "--c", "3", address];
      const { stdout } = await this.deps.tailscale(ping, PING_LIMIT_MS);
      if (/^pong from /m.test(stdout)) return address;
    }
    return null;
  }

  /**
   * Send one message, once. False when it is not known whether it arrived: it may
   * have, so the wait goes on, and nothing is sent again.
   */
  private async send(step: "ask" | "send", brief: string): Promise<boolean> {
    this.step = step;
    const { sessionId, directory } = this.request;
    const launchId = `${this.exchange.exchangeId}-${step}`;
    const result = await runClaudeCloudRequest(
      { kind: "follow-up", launchId, directory, sessionId, brief },
      this.deps.claude
    );
    if (result.outcome === "accepted") return true;
    if (result.outcome === "unconfirmed") return false;
    throw new StepFailure(
      step,
      `Claude did not take the message (${[result.outcome, ...result.issues].join(", ")}). ` +
        `Check the session at ${claudeSessionUrl(sessionId)} and that \`claude\` is signed in`
    );
  }

  private async poll<T>(
    waitMs: number,
    everyMs: number,
    attempt: () => Promise<T | null>
  ): Promise<T | null> {
    const deadline = this.deps.now() + waitMs;
    for (;;) {
      const found = await attempt();
      if (found !== null) return found;
      if (this.deps.now() >= deadline) return null;
      await this.deps.sleep(everyMs);
    }
  }

  private async askForPublicKey(): Promise<string> {
    const { exchangeId, code } = this.exchange;
    const confirmed = await this.send("ask", requestMessage(this.suffix, this.exchange));
    const branch = exchangeBranch(this.suffix, "request", exchangeId);
    this.deps.onProgress?.("Waiting for the machine's public key, at most 15 minutes.");
    let readable = true;
    const text = await this.poll(REQUEST_WAIT_MS, REQUEST_POLL_MS, async () => {
      try {
        const message = await this.deps.branches.read(branch);
        readable = true;
        return message;
      } catch {
        // intentional-swallow: read again until the limit, and told in the failure.
        readable = false;
        return null;
      }
    });
    if (text === null) {
      const cause = readable
        ? "The machine may be busy, gone, or on a checkout without the command"
        : "GitHub could not be read at the last try";
      throw new StepFailure(
        confirmed ? "request" : "ask",
        `${confirmed ? "No" : "It is not known whether the message arrived, and no"} request ` +
          `arrived within 15 minutes. ${cause}. No key was created. ` +
          `Look at ${claudeSessionUrl(this.request.sessionId)}, then connect again`
      );
    }
    this.step = "request";
    await this.removeBranch(branch);
    try {
      return readRequest(text, { exchangeId, code });
    } catch (error) {
      if (!(error instanceof HandoverRefusedError)) throw error;
      throw new StepFailure("request", `${error.message} No key was created`);
    }
  }

  private async createKey(): Promise<WorkerKey> {
    try {
      return await this.deps.keys.create(this.request.workerTag);
    } catch (error) {
      if (!(error instanceof WorkerKeyError)) throw error;
      throw new StepFailure("key", error.message);
    }
  }

  private async removeKey(key: WorkerKey): Promise<void> {
    const { id, expiresAt } = key;
    try {
      await this.deps.keys.remove({ id, expiresAt });
      this.notes.push(`Key ${id} was deleted`);
    } catch (error) {
      this.notes.push(
        error instanceof WorkerKeyError
          ? error.message
          : `Key ${id} could not be deleted and expires ${expiresAt}. Revoke it in Tailscale's console`
      );
    }
  }

  private async handOver(key: WorkerKey, publicKey: string): Promise<string> {
    const { exchangeId } = this.exchange;
    this.step = "send";
    const sealed = sealSecret(key.authKey, publicKey, exchangeId);
    const confirmed = await this.send("send", acceptMessage(this.suffix, exchangeId, sealed));
    this.step = "join";
    this.deps.onProgress?.(
      confirmed
        ? "Claude took the message with the encrypted key. Waiting for the device, at most 10 minutes."
        : "It is not known whether the message with the encrypted key arrived. Waiting for the device, at most 10 minutes."
    );
    const found = await this.poll<string | HandoverResult>(
      JOIN_WAIT_MS,
      JOIN_POLL_MS,
      async () =>
        (await this.answering((await this.onlineDevices()) ?? [])) ?? (await this.readFailure())
    );
    if (typeof found === "string") return found;
    if (found) {
      const { failedStep, message } = found;
      throw new StepFailure(
        "join",
        `The machine did not join (step ${failedStep ?? "unknown"}): ${message}`
      );
    }
    throw new StepFailure(
      confirmed ? "join" : "send",
      `${confirmed ? "No" : "It is not known whether the message arrived, and no"} device ` +
        `${this.deviceName} with the tag ${this.request.workerTag} came online and answered a ` +
        `ping within 10 minutes. The machine's own message is at ` +
        `${claudeSessionUrl(this.request.sessionId)}. If it says that it was already connected, ` +
        "its environment holds a TS_AUTHKEY, which gives it another name"
    );
  }

  /** What the machine reports when it did not join, or null. */
  private async readFailure(): Promise<HandoverResult | null> {
    const { exchangeId } = this.exchange;
    try {
      const text = await this.deps.branches.read(exchangeBranch(this.suffix, "result", exchangeId));
      return text === null ? null : readResult(text, this.exchange);
    } catch {
      // intentional-swallow: the report only names the step. Without a genuine one, the device
      // decides.
      return null;
    }
  }
}

function requestMessage(suffix: string, { exchangeId, code }: ExchangeSecret): string {
  return `Minsky connects this machine to the private Tailnet, as described in docs/claude-cloud-environment.md. Run this command once, from the repository's root, with a time limit of 10 minutes:

${WORKER_SCRIPT} request ${exchangeId} ${suffix} <<'CODE'
${code}
CODE

It makes a key pair for this machine and pushes the public part to a throwaway branch. It changes neither your checkout nor your branch. If it fails or breaks off, run the same command once more. Do not open its files. Then end your turn; Minsky sends the next step.`;
}

function acceptMessage(suffix: string, exchangeId: string, { block, sha256 }: SealedBlock): string {
  return `Minsky sends this machine its one-time Tailnet key, encrypted so that only this machine can open it. Run this command once, from the repository's root, with a time limit of 10 minutes:

${WORKER_SCRIPT} accept ${exchangeId} ${suffix} ${sha256} <<'BLOCK'
${groupHex(block)}
BLOCK

It joins the machine to the Tailnet and prints the result. Do not repeat it, also not after a failure. Report the printed message in one sentence and end your turn; Minsky checks the connection itself.`;
}

/**
 * Bring the machine of a Claude session onto the Tailnet, after a start or a
 * resume. Success means that this Mac's Tailscale client sees the device online
 * and that it answers a ping. There is at most one exchange in a call. Send the
 * assignment afterwards. A message can reach a turn that is still running, so the
 * order of messages is no order of work: the key is sent only once the request is here.
 */
export async function connectClaudeWorkspace(
  request: ConnectRequest,
  deps: ConnectDeps
): Promise<ConnectResult> {
  const connection = new Connection(request, deps);
  const { deviceName, notes } = connection;
  if (!isClaudeSessionId(request.sessionId)) {
    const message = "A Claude session id has the form session_...; nothing was sent";
    return { status: "failed", failedStep: "session", message, deviceName, notes };
  }
  // What fails here is tried again at the end, and reported there.
  await connection.clearBranches();
  let outcome:
    | { status: "connected"; address: string; alreadyConnected: boolean }
    | { status: "failed"; failedStep: ConnectStep; message: string };
  try {
    outcome = { status: "connected", ...(await connection.connect()) };
  } catch (error) {
    // An unknown error may quote what it worked on, so only its step is reported.
    const known = error instanceof StepFailure;
    outcome = {
      status: "failed",
      failedStep: known ? error.step : connection.step,
      message: known ? error.message : "The step broke off with an unexpected error",
    };
  }
  notes.push(...(await connection.clearBranches()));
  return { ...outcome, deviceName, notes };
}
