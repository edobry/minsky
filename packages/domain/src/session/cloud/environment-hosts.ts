/**
 * The host names that a Claude cloud environment has to allow before a machine in
 * it can join the user's private Tailnet, and the text that asks Claude in that
 * session to propose them on a card.
 *
 * The list stands here and nowhere else: the check of what is missing
 * (`scripts/cloud-workspace/claude-tailnet.ts`), the text for the card and
 * `docs/claude-cloud-environment.md` are made from it, and a test holds the
 * documentation to it.
 *
 * No import, because hooks load this on machines without installed packages.
 */

export interface NeededHost {
  host: string;
  /** In words that the user can check on the card. */
  reason: string;
}

/** Needed by every user, whatever their region. */
export const FIXED_HOSTS: readonly NeededHost[] = [
  {
    host: "controlplane.tailscale.com",
    reason: "Tailscale's sign-in, so that this machine can join your private network",
  },
  { host: "pkgs.tailscale.com", reason: "the download of the Tailscale program" },
];

/** The relays of the user's region, which the list above cannot name. */
export const RELAY_REASON = "a Tailscale server near you that carries the encrypted traffic";
/** For a relay that the user runs, which the card must not call Tailscale's. */
export const OWN_RELAY_REASON =
  "a relay server of your own network that carries the encrypted traffic";

/** Claude's tool refuses more than 20 hosts in one call, and two are fixed. */
export const MAX_RELAY_HOSTS = 18;

/**
 * An exact host name: lower case with at least one dot, a last part that begins with a
 * letter (so no IP address), no port and no wildcard, which Claude's tool refuses. The
 * relays are those that the user's own Tailscale client names, also a self-run one.
 */
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;

export const isRelayHost = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_HOST_LENGTH &&
  !value.includes("tskey") &&
  HOST_NAME.test(value) &&
  !FIXED_HOSTS.some((fixed) => fixed.host === value);

/** The relay names in `values` that may go further, each once, at most `MAX_RELAY_HOSTS`. */
export function relayHosts(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isRelayHost))].slice(0, MAX_RELAY_HOSTS);
}

/**
 * The private Cockpit's address as it may go further: `https`, a host, a port and a
 * path of plain characters. Nothing with a user name, a query or a fragment, where
 * a secret could ride along.
 */
const COCKPIT_ADDRESS = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/;
const MAX_ADDRESS_LENGTH = 200;

export function cockpitAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const address = value.trim().replace(/\/+$/, "");
  return address.length <= MAX_ADDRESS_LENGTH &&
    !address.includes("tskey") &&
    COCKPIT_ADDRESS.test(address)
    ? address
    : undefined;
}

const reasonFor = (host: string): string =>
  FIXED_HOSTS.find((fixed) => fixed.host === host)?.reason ??
  (host.endsWith(".tailscale.com") ? RELAY_REASON : OWN_RELAY_REASON);

/** Every host that a machine needs, with the relays of the user's region behind the fixed ones. */
export function neededHosts(relays: readonly string[] = []): NeededHost[] {
  return [...FIXED_HOSTS, ...relayHosts(relays).map((host) => ({ host, reason: reasonFor(host) }))];
}

/** The command that says how the program which keeps the key stands. */
export const STATUS_COMMAND =
  "bun scripts/cloud-workspace/claude-tailnet-wait.ts status --wait 100";

/**
 * What Claude is told to propose, or null when nothing is blocked. `cockpitUrl` is
 * given only where the environment lacks the variable; alone it makes no card.
 */
export function proposalText(blocked: readonly string[], cockpitUrl?: string): string | null {
  if (blocked.length === 0) return null;
  const address = cockpitAddress(cockpitUrl);
  return [
    "This cloud environment does not allow some host names that this machine needs to reach " +
      "the user's own Minsky. Propose the change now with your tool for changing this " +
      "environment's settings, which shows the user a card. Propose exactly this and nothing else:",
    "Allowed domains to add:",
    ...blocked.map((host) => `${host}: ${reasonFor(host)}`),
    ...(address === undefined
      ? []
      : [
          `Environment variable to set: MINSKY_CLOUD_COCKPIT_URL=${address} (the address of ` +
            "the user's Minsky inside that network)",
        ]),
    "Make it one proposal. Change neither the network level nor the setup script, and add no " +
      "key, token or password; none is needed. Tell the user in one sentence what the card is for.",
    `When the user has accepted, run \`${STATUS_COMMAND}\` once, do what it says, tell the ` +
      "user in one sentence how it stands, and go on with what you were asked.",
    "If the user declines, or your tool refuses, or you have no such tool: say in one sentence " +
      "which hosts are missing and that they can be added in the environment's settings on " +
      "claude.ai. Do not propose it again and look for no other way.",
  ].join("\n");
}

/** For the hosts that were proposed before: one sentence in place of the text. */
export function stillBlockedSentence(blocked: readonly string[]): string {
  return (
    `This cloud environment still blocks ${blocked.join(", ")}, so live Minsky is not available; ` +
    "the user was asked to allow them, so do not propose it again."
  );
}
