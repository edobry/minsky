import { describe, expect, test } from "bun:test";
import { Chart, Testing } from "cdk8s";
import { addHandoffPolicies } from "./egress";
const CNP = "CiliumNetworkPolicy";

const NAMESPACE = "handoff-test";
const DB_HOST = "db.example.com";
const DB_PORT = 5432;
const REVIEWER_HOSTS = [
  "auth.openai.com",
  "api.openai.com",
  "api.github.com",
  "api.anthropic.com",
  "downloads.claude.ai",
  "daily-cloudcode-pa.googleapis.com",
  "play.googleapis.com",
  "www.googleapis.com",
  "accounts.google.com",
  "oauth2.googleapis.com",
  "storage.googleapis.com",
  "auth.x.ai",
  "accounts.x.ai",
  "api.x.ai",
  "cli-chat-proxy.grok.com",
  "api.telegram.org",
];

type Manifest = Record<string, unknown> & {
  kind: string;
  metadata: { name: string; namespace: string };
};

function synth(dbHost = DB_HOST, dbPort = DB_PORT): Manifest[] {
  const app = Testing.app();
  const chart = new Chart(app, "handoff", { namespace: NAMESPACE });
  addHandoffPolicies(chart, dbHost, dbPort);
  return Testing.synth(chart) as Manifest[];
}

function find(manifests: Manifest[], kind: string, name: string): Manifest {
  const found = manifests.filter((m) => m.kind === kind && m.metadata.name === name);
  expect(found).toHaveLength(1);
  return found[0] as Manifest;
}

const dnsRule = (hosts: string[]) => ({
  toEndpoints: [
    {
      matchLabels: {
        "k8s:io.kubernetes.pod.namespace": "kube-system",
        "k8s:k8s-app": "kube-dns",
      },
    },
  ],
  toPorts: [
    {
      ports: [{ port: "53", protocol: "ANY" }],
      rules: { dns: hosts.map((matchName) => ({ matchName })) },
    },
  ],
});

const dbRule = (host: string, port: number) => ({
  toFQDNs: [{ matchName: host }],
  toPorts: [{ ports: [{ port: String(port), protocol: "TCP" }] }],
});

const httpsRule = (host: string) => ({
  toFQDNs: [{ matchName: host }],
  toPorts: [{ ports: [{ port: "443", protocol: "TCP" }], serverNames: [host] }],
});

describe("addHandoffPolicies", () => {
  test("synthesizes exactly three policies", () => {
    const manifests = synth();
    expect(manifests.map((m) => `${m.kind}/${m.metadata.name}`).sort()).toEqual([
      "CiliumNetworkPolicy/ops-egress",
      "CiliumNetworkPolicy/reviewer-egress",
      "NetworkPolicy/handoff-default-deny",
    ]);
  });

  test("default deny selects all pods with no rules", () => {
    const policy = find(synth(), "NetworkPolicy", "handoff-default-deny");
    expect(policy).toEqual({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "handoff-default-deny", namespace: NAMESPACE },
      spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
    });
  });

  test("reviewer policy allows only DB and approved HTTPS hosts", () => {
    const policy = find(synth(), CNP, "reviewer-egress");
    expect(policy).toEqual({
      apiVersion: "cilium.io/v2",
      kind: CNP,
      metadata: { name: "reviewer-egress", namespace: NAMESPACE },
      spec: {
        endpointSelector: { matchLabels: { app: "reviewer" } },
        egress: [
          dnsRule([DB_HOST, ...REVIEWER_HOSTS]),
          dbRule(DB_HOST, DB_PORT),
          ...REVIEWER_HOSTS.map(httpsRule),
        ],
      },
    });
  });

  test("ops policy allows only DB egress", () => {
    const policy = find(synth(), CNP, "ops-egress");
    expect(policy).toEqual({
      apiVersion: "cilium.io/v2",
      kind: CNP,
      metadata: { name: "ops-egress", namespace: NAMESPACE },
      spec: {
        endpointSelector: { matchLabels: { app: "ops" } },
        egress: [dnsRule([DB_HOST]), dbRule(DB_HOST, DB_PORT)],
      },
    });
  });

  test("uses supplied DB host and port, with no ingress, wildcards or CIDRs", () => {
    const manifests = synth("pg.internal.example.org", 6543);
    const serialized = JSON.stringify(manifests);
    expect(serialized).toContain('"matchName":"pg.internal.example.org"');
    expect(serialized).toContain('"port":"6543"');
    expect(serialized).not.toContain("5432");
    expect(serialized).not.toContain("matchPattern");
    expect(serialized).not.toContain("toCIDR");
    expect(serialized).not.toContain("ingress");
    expect(serialized).not.toContain("*");
    expect(serialized).not.toContain("Job");
  });
});
