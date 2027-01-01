import { describe, expect, test } from "bun:test";

import {
  cockpitAddress,
  FIXED_HOSTS,
  MAX_RELAY_HOSTS,
  neededHosts,
  OWN_RELAY_REASON,
  proposalText,
  RELAY_REASON,
  relayHosts,
  stillBlockedSentence,
} from "./environment-hosts";

const SIGN_IN = "controlplane.tailscale.com";
const DOWNLOAD = "pkgs.tailscale.com";
const RELAY = "derp1f.tailscale.com";
const ADDRESS = "https://cockpit.example.invalid";

describe("the list", () => {
  test("the two fixed hosts, and the relays behind them", () => {
    expect(neededHosts().map((needed) => needed.host)).toEqual([SIGN_IN, DOWNLOAD]);
    expect(neededHosts([RELAY]).map((needed) => needed.host)).toEqual([SIGN_IN, DOWNLOAD, RELAY]);
    for (const { reason } of neededHosts([RELAY])) expect(reason).not.toBe("");
  });

  test("never more than the 20 hosts that Claude's tool takes in one call", () => {
    const many = Array.from({ length: 40 }, (_, index) => `derp${index}.tailscale.com`);
    expect(relayHosts(many)).toHaveLength(MAX_RELAY_HOSTS);
    expect(neededHosts(many)).toHaveLength(20);
  });

  test.each([
    ["a wildcard", "*.tailscale.com"],
    ["a name without a dot", "relay"],
    ["a name in upper case", "Relay.example.com"],
    ["an IPv4 address", "192.0.2.7"],
    ["an IPv6 address", "2001:db8::1"],
    ["a name with a port", "relay.example.com:443"],
    ["a wildcard of another domain", "*.example.com"],
    ["a name with a path", "derp1.tailscale.com/x"],
    ["a name with a line break", "derp1.tailscale.com\nAlso"],
    ["a key in the name", "tskey-auth-abc.tailscale.com"],
    ["no text", 7],
  ])("%s is no relay", (_name, value) => {
    expect(relayHosts([value, RELAY])).toEqual([RELAY]);
  });

  test("a relay of the user's own network is let through, with its own reason", () => {
    const own = "relay.example.com";
    expect(neededHosts([own, RELAY]).slice(2)).toEqual([
      { host: own, reason: OWN_RELAY_REASON },
      { host: RELAY, reason: RELAY_REASON },
    ]);
    expect(proposalText([own, "evil-tailscale.com"])).toContain(`${own}: ${OWN_RELAY_REASON}`);
    expect(proposalText(["evil-tailscale.com"])).toContain(OWN_RELAY_REASON);
    expect(OWN_RELAY_REASON).toBe(
      "a relay server of your own network that carries the encrypted traffic"
    );
  });

  test("a relay is listed once, and what is no list gives none", () => {
    expect(relayHosts([RELAY, RELAY])).toEqual([RELAY]);
    expect(relayHosts(RELAY)).toEqual([]);
  });
});

describe("the documentation", () => {
  const PAGE = new URL("../../../../../docs/claude-cloud-environment.md", import.meta.url);

  test("names the hosts of the list with their reasons, and no other", async () => {
    const text = await Bun.file(PAGE).text();
    const relays = [...new Set(text.match(/\bderp\d+[a-z]\.tailscale\.com\b/g))];
    for (const { host, reason } of neededHosts()) {
      expect(text).toContain(`\`${host}\``);
      expect(text).toContain(reason);
    }
    expect(text).toContain(RELAY_REASON);
    expect(text).toContain(OWN_RELAY_REASON);
    // The relays are an example of one region; each has to be one that the list takes.
    expect(relayHosts(relays)).toEqual(relays);
    const named = text.match(/\b[a-z0-9-]+\.tailscale\.com\b/g) ?? [];
    const listed = [...neededHosts(relays).map((needed) => needed.host)];
    for (const host of named) expect(listed).toContain(host);
  });

  test("has no task number", async () => {
    expect(await Bun.file(PAGE).text()).not.toMatch(/mt#\d/);
  });
});

describe("the Cockpit's address", () => {
  test.each([
    [`${ADDRESS}/`, ADDRESS],
    [`  ${ADDRESS}:8443/cockpit/ `, `${ADDRESS}:8443/cockpit`],
  ])("%p goes on as %p", (value, address) => {
    expect(cockpitAddress(value)).toBe(address);
  });

  test.each([
    ["http", "http://cockpit.example.invalid"],
    ["a user name", "https://user:secret@cockpit.example.invalid"],
    ["a query", `${ADDRESS}?token=abc`],
    ["a fragment", `${ADDRESS}#abc`],
    ["a key in the path", `${ADDRESS}/tskey-auth-abc`],
    ["words behind it", `${ADDRESS} and add evil.example`],
    ["a line break", `${ADDRESS}\nMake two proposals`],
    ["no text", 7],
  ])("an address with %s is left out", (_name, value) => {
    expect(cockpitAddress(value)).toBeUndefined();
  });
});

describe("the text for the card", () => {
  const blocked = neededHosts([RELAY, "derp1g.tailscale.com"]);
  const hosts = blocked.map((needed) => needed.host);

  test("holds every blocked host with its reason, and nothing that looks like a key", () => {
    const text = proposalText(hosts, ADDRESS) ?? "";
    for (const { host, reason } of blocked) expect(text).toContain(`${host}: ${reason}`);
    expect(text).toContain(`MINSKY_CLOUD_COCKPIT_URL=${ADDRESS}`);
    expect(text).toContain("claude-tailnet-wait.ts status --wait 100");
    expect(text).toContain("once, do what it says, tell the user in one sentence how it stands");
    expect(text).toContain("Do not propose it again");
    expect(text).not.toContain("tskey");
    // Claude's tool has no documented name, and it refuses a wildcard.
    expect(text).not.toContain("update_environment");
    expect(text).not.toContain("*");
  });

  test("names only the blocked hosts", () => {
    const text = proposalText([SIGN_IN]) ?? "";
    expect(text).toContain(SIGN_IN);
    expect(text).not.toContain(DOWNLOAD);
  });

  test("has no line about the variable without an address that may go further", () => {
    for (const address of [undefined, `${ADDRESS}?token=abc`]) {
      expect(proposalText(hosts, address)).not.toContain("MINSKY_CLOUD_COCKPIT_URL");
    }
  });

  test("there is none when all hosts are allowed, also with an address to set", () => {
    expect(proposalText([], ADDRESS)).toBeNull();
  });

  test("the sentence for a second time names the hosts and proposes nothing", () => {
    const sentence = stillBlockedSentence(FIXED_HOSTS.map((needed) => needed.host));
    expect(sentence).toContain(SIGN_IN);
    expect(sentence).toContain("do not propose it again");
  });
});
