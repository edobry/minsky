/**
 * Connect a Claude cloud session to the private Tailnet, with nobody typing a key.
 *
 * The Mac creates a one-time Tailnet key and sends it to the session as a message.
 * A hook of the repository on the cloud machine takes that message before the
 * model sees it and joins (`.minsky/hooks/cloud-join-message.ts`). A start and a
 * resume are the same, because a paused machine loses its place on the Tailnet.
 * The steps are described in `docs/claude-cloud-environment.md`.
 *
 * The environment of the machine may block a host that the join needs. The key
 * message carries the relay hosts and the Cockpit's address for that, and where the
 * device stays away, one more message without the key gives Claude a turn, in which
 * it can propose the hosts on a card. The Mac sees neither the card nor the reason.
 *
 * The key is in that message only, which goes to `claude` on standard input. It is
 * in no argument, result, note or progress text. Texts of other programs are not
 * repeated: a failure has fixed text, or the text of an error that is written to
 * be shown.
 */

import { claudeSessionUrl, isClaudeSessionId } from "@minsky/domain/session/cloud/claude-session";
import { writeJoinMessage, writeSettingsMessage } from "@minsky/domain/session/cloud/join-message";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import {
  type WorkerKey,
  WorkerKeyError,
  WORKER_KEY_SECONDS,
} from "@minsky/domain/tailscale/worker-keys";
import { type ClaudeCloudDependencies, runClaudeCloudRequest } from "./claude-cloud";

/**
 * A new machine first runs its start hook, with up to 240 seconds for installs, and
 * then the join, up to 220 seconds. The key lives 15 minutes, so it outlasts the wait.
 * A test compares this with the key's life and with the join's own limits.
 */
export const JOIN_WAIT_MS = 10 * 60_000;
/**
 * From when Claude took the key message. A start took 61 seconds and a resume 5 to 42, so
 * a machine that is only slow rarely gets the second message, and its hook then blocks it.
 */
export const CARD_AFTER_MS = 2 * 60_000;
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
  /** The relay hosts of this Mac's region, none when they cannot be read. Never throws. */
  relayHosts(): Promise<string[]>;
  /** The private Cockpit's address; the message leaves it out unless it is `https`. */
  cockpitUrl?: string;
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

/**
 * In what `tailscale status --json` says, the addresses of the devices with this
 * name and tag that are online, or null without a status.
 */
export function onlineAddresses(
  statusJson: string,
  deviceName: string,
  workerTag: string
): string[] | null {
  let peers: Peer[];
  try {
    const parsed = JSON.parse(statusJson) as {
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
    const tagged = Array.isArray(Tags) && Tags.includes(workerTag);
    const address = Array.isArray(TailscaleIPs) ? TailscaleIPs[0] : undefined;
    const matches = HostName === deviceName && Online === true && tagged;
    return matches && typeof address === "string" ? [address] : [];
  });
}

/** One call of `connectClaudeWorkspace`. */
class Connection {
  readonly deviceName: string;
  readonly notes: string[] = [];
  /** Where an unexpected error is counted. */
  step: ConnectStep = "device";
  /** When the key's time is over, by this Mac's clock. */
  private keyEndsAt = Infinity;
  private relays: string[] = [];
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
    // Read before the key is made, so that none of its 15 minutes goes into it.
    this.relays = await this.deps.relayHosts();
    if (this.relays.length === 0) {
      this.deps.onProgress?.(
        "The relays of this Mac's region could not be read, so the key goes without them. " +
          "The environment has to allow them, or no traffic passes."
      );
    }
    this.deps.onProgress?.("Creating a one-time Tailnet key.");
    // Counted from before the request, so never later than the key's real end.
    this.keyEndsAt = this.deps.now() + WORKER_KEY_SECONDS * 1000;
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
    return onlineAddresses(status.stdout, this.deviceName, this.request.workerTag);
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
    const brief = writeJoinMessage({
      key: key.authKey,
      suffix: this.suffix,
      relays: this.relays,
      cockpitUrl: this.deps.cockpitUrl,
      expires: key.expiresAt,
    });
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

  /** The address of the device once it is online and answers, or null at `deadline`. */
  private async waitForDevice(deadline: number): Promise<string | null> {
    for (;;) {
      const address = await this.lookAgain(deadline);
      if (address !== null) return address;
      const left = deadline - this.deps.now();
      if (left <= 0) return null;
      await this.deps.sleep(Math.min(JOIN_POLL_MS, left));
    }
  }

  /**
   * One message without the key, which gives Claude a turn where the hook of the
   * machine has blocked hosts on record. False when Claude did not take it; the
   * wait for the join goes on either way.
   */
  private async giveClaudeATurn(): Promise<boolean> {
    const { sessionId, directory } = this.request;
    const brief = writeSettingsMessage();
    try {
      const { outcome } = await runClaudeCloudRequest(
        { kind: "follow-up", launchId: crypto.randomUUID(), directory, sessionId, brief },
        this.deps.claude
      );
      return outcome === "accepted" || outcome === "unconfirmed";
    } catch {
      // intentional-swallow: said by the caller; the wait for the join matters more.
      return false;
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
    const takenAt = this.deps.now();
    this.step = "join";
    this.deps.onProgress?.(
      `${
        confirmed
          ? "Claude took the message with the key."
          : "It is not known whether the message with the key arrived."
      } Waiting for the device, at most 10 minutes.`
    );
    let waitEndsAt = takenAt + JOIN_WAIT_MS;
    let waited = "10 minutes";
    let cardMayWait = false;
    let address: string | null = null;
    // No second message after one that may not have arrived: without it nothing is on record.
    if (confirmed) address = await this.waitForDevice(takenAt + CARD_AFTER_MS);
    if (address === null && confirmed) {
      cardMayWait = await this.giveClaudeATurn();
      if (cardMayWait) {
        waitEndsAt = this.keyEndsAt;
        waited = "the 15 minutes of the key's life";
        this.deps.onProgress?.(
          "The machine is not online yet. If its environment does not allow Tailscale's " +
            `hosts, the session shows a card now; accept it here: ${claudeSessionUrl(this.request.sessionId)}`
        );
      } else {
        this.deps.onProgress?.(
          "Claude did not take the second message, so the session gets no turn to propose " +
            "hosts that its environment may lack."
        );
      }
    }
    address ??= await this.waitForDevice(waitEndsAt);
    if (address !== null) return address;
    const afterCard = cardMayWait
      ? '. After a later "Accept" one `resume` is enough; run it only after the card was answered.'
      : "";
    throw new StepFailure(
      confirmed ? "join" : "send",
      `${confirmed ? "No" : "It is not known whether the message arrived, and no"} device ` +
        `${this.deviceName} with the tag ${this.request.workerTag} came online and answered a ` +
        `ping within ${waited}. Likely causes: the session's checkout is older than the hook ` +
        "that takes the message, its environment blocks Tailscale's hosts, or the machine did " +
        `not start. The machine's own answer is at ${claudeSessionUrl(this.request.sessionId)}${afterCard}`
    );
  }
}

/**
 * Bring the machine of a Claude session onto the Tailnet, after a start or a
 * resume. Success means that this Mac's Tailscale client sees the device online
 * and that it answers a ping. A call makes at most one key and sends it in one
 * message, behind which at most one message without it goes, and deletes the key before it returns, whether or not it was used. Send the assignment afterwards: a message that reaches a turn that is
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
