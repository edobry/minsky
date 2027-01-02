import { ApiObject, type Chart } from "cdk8s";

const DEFAULT_DENY_NAME = "handoff-default-deny";
const REVIEWER_POLICY_NAME = "reviewer-egress";
const OPS_POLICY_NAME = "ops-egress";
const REVIEWER_APP = "reviewer";
const OPS_APP = "ops";
const HTTPS_PORT = "443";
const DNS_PORT = "53";
export const REVIEWER_HOSTS = [
  "auth.openai.com",
  "api.openai.com",
  "api.github.com",
  // Reviews on the Claude plan, and the program for them, which may not be in a public image.
  "api.anthropic.com",
  "downloads.claude.ai",
  // Gemini on the signed-in agy CLI, and the Linux program for it.
  // Live probes 2027-01-02: signed-in print reached daily-cloudcode-pa, play, and www;
  // Linux login printed accounts.google.com; unsigned print reached play.googleapis.com.
  "daily-cloudcode-pa.googleapis.com",
  "play.googleapis.com",
  "www.googleapis.com",
  "accounts.google.com",
  "oauth2.googleapis.com",
  "storage.googleapis.com",
  // Grok on the signed-in grok CLI. Linux 1.0.122 device-auth reached auth.x.ai and
  // printed accounts.x.ai. api.x.ai and cli-chat-proxy.grok.com are the chat hosts in
  // that binary; a signed-in print was not captured because pod sign-in is after merge.
  "auth.x.ai",
  "accounts.x.ai",
  "api.x.ai",
  "cli-chat-proxy.grok.com",
  // Incidents only the principal can solve, sent to their phone.
  "api.telegram.org",
] as const;

const dnsRule = (hosts: readonly string[]) => ({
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
      ports: [{ port: DNS_PORT, protocol: "ANY" }],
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
  toPorts: [{ ports: [{ port: HTTPS_PORT, protocol: "TCP" }], serverNames: [host] }],
});

function ciliumPolicy(chart: Chart, name: string, app: string, egress: object[]): void {
  new ApiObject(chart, name, {
    apiVersion: "cilium.io/v2",
    kind: "CiliumNetworkPolicy",
    metadata: { name, namespace: chart.namespace },
    spec: { endpointSelector: { matchLabels: { app } }, egress },
  });
}

export function addHandoffPolicies(
  chart: Chart,
  dbHost: string,
  dbPort: number,
  local?: "postgres"
): void {
  const database = local
    ? {
        toEndpoints: [{ matchLabels: { app: local } }],
        toPorts: [{ ports: [{ port: String(dbPort), protocol: "TCP" }] }],
      }
    : dbRule(dbHost, dbPort);
  new ApiObject(chart, DEFAULT_DENY_NAME, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: DEFAULT_DENY_NAME, namespace: chart.namespace },
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
  });

  ciliumPolicy(chart, REVIEWER_POLICY_NAME, REVIEWER_APP, [
    dnsRule([dbHost, ...REVIEWER_HOSTS]),
    database,
    ...REVIEWER_HOSTS.map(httpsRule),
  ]);

  ciliumPolicy(chart, OPS_POLICY_NAME, OPS_APP, [dnsRule([dbHost]), database]);
}

export type SubscriptionOperation = "link" | "reconnect" | "enroll" | "verify" | "revoke";
export function addEnrollmentPolicy(chart: Chart, operation: SubscriptionOperation) {
  const label = `subscription-${operation}`;
  const [auth, api] = REVIEWER_HOSTS;
  const hosts = operation === "verify" ? [auth, api] : [auth];
  ciliumPolicy(chart, label, label, [dnsRule(hosts), ...hosts.map(httpsRule)]);
  return label;
}
