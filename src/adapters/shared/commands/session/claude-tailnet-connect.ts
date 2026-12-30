/**
 * Connect a Claude cloud session to the private Tailnet, with nobody typing a key.
 *
 * The Mac creates a one-time Tailnet key and sends it to the session as a message.
 * A hook of the repository on the cloud machine takes that message before the
 * model sees it and joins (`.minsky/hooks/cloud-join-message.ts`). A start and a
 * resume are the same, because a paused machine loses its place on the Tailnet.
 * The steps are described in `docs/claude-cloud-environment.md`.
 *
 * The key is in that message only, which goes to `claude` on standard input. It is
 * in no argument, result, note or progress text. Texts of other programs are not
 * repeated: a failure has fixed text, or the text of an error that is written to
 * be shown.
 */

import { claudeSessionUrl, isClaudeSessionId } from "@minsky/domain/session/cloud/claude-session";
import { writeJoinMessage } from "@minsky/domain/session/cloud/join-message";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import { type WorkerKey, WorkerKeyError } from "@minsky/domain/tailscale/worker-keys";
import { type ClaudeCloudDependencies, runClaudeCloudRequest } from "./claude-cloud";

/**
 * A new machine first runs its start hook, with up to 240 seconds for installs, and
 * then the join, up to 220 seconds. The key lives 15 minutes, so it outlasts the wait.
 * A test compares this with the key's life and with the join's own limits.
 */
export const JOIN_WAIT_MS = 10 * 60_000;
const JOIN_POLL_MS = 5_000;
const STATUS_LIMIT_MS = 10_000;
/** Three pings of at most five seconds each. */
const PING_LIMIT_MS = 20_000;

export { deviceSuffix };

export type ConnectStep = "session" | "device" | "key" | "send" | "join";

export interface ConnectRequest {
  sessionId: string;
  /** Where `claude` runs on this Mac; an absolute path. */
  directory: string;
  /** The Tailnet tag of cloud workers, with `tag:`. */
  workerTag: string;
}

export interface ConnectDeps {
  claude: ClaudeCloudDependencies;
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
  /** What became of a key that was not used. */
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

    this.step = "key";
    this.deps.onProgress?.("Creating a one-time Tailnet key.");
    const key = await this.createKey();
    let address: string;
    try {
      address = await this.handOver(key);
    } catch (error) {
      // The key's end comes first: it is still valid for some minutes.
      const deleted = await this.removeKey(key);
      // The device can have appeared while the key was being deleted.
      const joined = await this.lookAgain();
      if (joined !== null) return { address: joined, alreadyConnected: true };
      if (deleted) this.notes.push(`Key ${key.id} was deleted`);
      throw error;
    }
    // Another join of the machine may have brought it online, and then the key is unused.
    await this.removeKey(key);
    return { address, alreadyConnected: false };
  }

  /** The address of this session's device if it now answers, or null. */
  private async lookAgain(deadline = Infinity): Promise<string | null> {
    return this.answering((await this.onlineDevices(deadline)) ?? [], deadline);
  }

  /** A Tailscale call that may not run past `deadline`; null when that has passed. */
  private async ask(args: string[], limitMs: number, deadline: number) {
    const left = deadline - this.deps.now();
    return left > 0 ? this.deps.tailscale(args, Math.min(limitMs, left)) : null;
  }

  /**
   * The addresses of all devices with this name and tag that Tailscale calls
   * online, or null without a status. After a resume the old and the new device
   * have the same name.
   */
  private async onlineDevices(deadline = Infinity): Promise<string[] | null> {
    const status = await this.ask(["status", "--json"], STATUS_LIMIT_MS, deadline);
    if (status === null) return null;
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
  private async answering(addresses: string[], deadline = Infinity): Promise<string | null> {
    for (const address of addresses) {
      const ping = ["ping", "--until-direct=false", "--c", "3", address];
      const reply = await this.ask(ping, PING_LIMIT_MS, deadline);
      if (reply === null) break;
      if (/^pong from /m.test(reply.stdout)) return address;
    }
    return null;
  }

  /**
   * Send the key, once. False when it is not known whether the message arrived: it
   * may have, so the wait goes on, and nothing is sent again.
   */
  private async send(key: WorkerKey): Promise<boolean> {
    this.step = "send";
    const { sessionId, directory } = this.request;
    const brief = writeJoinMessage({ key: key.authKey, suffix: this.suffix });
    const result = await runClaudeCloudRequest(
      { kind: "follow-up", launchId: crypto.randomUUID(), directory, sessionId, brief },
      this.deps.claude
    );
    if (result.outcome === "accepted") return true;
    if (result.outcome === "unconfirmed") return false;
    throw new StepFailure(
      "send",
      `Claude did not take the message (${[result.outcome, ...result.issues].join(", ")}). ` +
        `Check the session at ${claudeSessionUrl(sessionId)} and that \`claude\` is signed in`
    );
  }

  /** The address of the device once it is online and answers, or null after the wait. */
  private async waitForDevice(): Promise<string | null> {
    const deadline = this.deps.now() + JOIN_WAIT_MS;
    for (;;) {
      const address = await this.lookAgain(deadline);
      if (address !== null) return address;
      const left = deadline - this.deps.now();
      if (left <= 0) return null;
      await this.deps.sleep(Math.min(JOIN_POLL_MS, left));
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

  /**
   * True when the key is gone, also when Tailscale had used it up or removed it. Else
   * false, with a note that says until when it is valid.
   */
  private async removeKey(key: WorkerKey): Promise<boolean> {
    const { id, expiresAt } = key;
    try {
      await this.deps.keys.remove({ id, expiresAt });
      return true;
    } catch (error) {
      this.notes.push(
        error instanceof WorkerKeyError
          ? error.message
          : `Key ${id} could not be deleted and expires ${expiresAt}. Revoke it in Tailscale's console`
      );
      return false;
    }
  }

  private async handOver(key: WorkerKey): Promise<string> {
    const confirmed = await this.send(key);
    this.step = "join";
    this.deps.onProgress?.(
      `${
        confirmed
          ? "Claude took the message with the key."
          : "It is not known whether the message with the key arrived."
      } Waiting for the device, at most 10 minutes.`
    );
    const address = await this.waitForDevice();
    if (address !== null) return address;
    throw new StepFailure(
      confirmed ? "join" : "send",
      `${confirmed ? "No" : "It is not known whether the message arrived, and no"} device ` +
        `${this.deviceName} with the tag ${this.request.workerTag} came online and answered a ` +
        "ping within 10 minutes. Likely causes: the session's checkout is older than the hook " +
        "that takes the message, its environment blocks Tailscale's hosts, or the machine did " +
        `not start. The machine's own answer is at ${claudeSessionUrl(this.request.sessionId)}`
    );
  }
}

/**
 * Bring the machine of a Claude session onto the Tailnet, after a start or a
 * resume. Success means that this Mac's Tailscale client sees the device online
 * and that it answers a ping. A call makes at most one key and sends at most one
 * message, and deletes the key before it returns, whether or not it was used. Send the assignment afterwards: a message that reaches a turn that is
 * still running may pass the hook by.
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
  try {
    return { status: "connected", ...(await connection.connect()), deviceName, notes };
  } catch (error) {
    // An unknown error may quote what it worked on, so only its step is reported.
    const known = error instanceof StepFailure;
    return {
      status: "failed",
      failedStep: known ? error.step : connection.step,
      message: known ? error.message : "The step broke off with an unexpected error",
      deviceName,
      notes,
    };
  }
}
