import { expect, test } from "bun:test";
import { enrollment } from "./enrollment";
const target = "minsky-handoff";
const image = "reviewer:fixture";
const args = (operation: string) => [
  "--profile",
  target,
  "--namespace",
  target,
  "--egress",
  "cilium",
  "--reviewer-image",
  image,
  "--operation",
  operation,
];
const subjectKey = "REVIEWER_EXPECTED_SUBJECT";
const auth = "auth.openai.com";
for (const operation of ["link", "reconnect", "enroll", "verify", "revoke"]) {
  test(`${operation} has a private, inert one-shot template and only the necessary provider routes`, () => {
    const { items } = enrollment(args(operation));
    expect(items.map((i) => i.kind)).toEqual(["CiliumNetworkPolicy", "PodTemplate"]);
    const [policy, template] = items;
    const { metadata, spec } = template.template;
    expect([template.metadata.namespace, policy.metadata.namespace]).toEqual([target, target]);
    expect(metadata.labels).toEqual({ app: `subscription-${operation}` });
    expect(policy.spec.endpointSelector.matchLabels).toEqual(metadata.labels);
    const hosts = operation === "verify" ? [auth, "api.openai.com"] : [auth];
    const [dns, ...https] = policy.spec.egress;
    expect(dns.toPorts[0].rules.dns).toEqual(hosts.map((matchName) => ({ matchName })));
    expect(https).toEqual(
      hosts.map((host) => ({
        toFQDNs: [{ matchName: host }],
        toPorts: [{ ports: [{ port: "443", protocol: "TCP" }], serverNames: [host] }],
      }))
    );
    expect(spec.dnsConfig).toEqual({ options: [{ name: "ndots", value: "1" }] });
    expect(spec.restartPolicy).toBe("Never");
    expect(spec.securityContext.runAsUser).toBe(10001);
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.volumes).toEqual([
      { name: "state", persistentVolumeClaim: { claimName: "reviewer-state" } },
      { name: "tmp", emptyDir: {} },
    ]);
    expect(spec.containers).toHaveLength(1);
    const [c] = spec.containers;
    expect(c.command).toEqual([
      "bun",
      "run",
      "services/reviewer/src/subscription-enrollment.ts",
      operation,
    ]);
    expect(c.image).toBe(image);
    // The node may have dropped the image while the Reviewer was off.
    expect(c.imagePullPolicy).toBe("IfNotPresent");
    expect(c.volumeMounts).toContainEqual({ name: "state", mountPath: "/state" });
    const references = c.env.filter((entry: { valueFrom?: unknown }) => entry.valueFrom);
    expect(references).toEqual(
      operation === "enroll"
        ? [
            {
              name: subjectKey,
              valueFrom: {
                configMapKeyRef: { name: "reviewer-enrollment", key: subjectKey },
              },
            },
          ]
        : []
    );
    expect(c.env).toHaveLength(operation === "enroll" ? 7 : 6);
    expect(
      Object.fromEntries(
        c.env
          .filter((entry: { value?: string }) => entry.value !== undefined)
          .map((v: { name: string; value: string }) => [v.name, v.value])
      )
    ).toEqual({
      HOME: "/tmp",
      XDG_CONFIG_HOME: "/state",
      REVIEWER_PROVIDER: "openai",
      REVIEWER_OPENAI_AUTH: "subscription",
      REVIEWER_ROUTE_BY_AUTHOR: "false",
      REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
    });
    expect(JSON.stringify(items)).not.toMatch(
      /secret|github|PERSISTENCE|hostPath|hostPort|envFrom|API_KEY/i
    );
  });
}
test("unknown commands, grant material, unsafe targets and image aliases fail closed", () => {
  const base = args("enroll");
  for (const bad of [
    args("start"),
    base.with(1, "minsky-lab"),
    base.with(3, "default"),
    base.with(5, "calico"),
    base.with(7, "reviewer:latest"),
    [...base, "--grant", "bad"],
    base.slice(2),
  ])
    expect(() => enrollment(bad)).toThrow();
});
for (const operation of ["link", "reconnect"]) {
  test(`${operation} never supplies the strict subject or any extra environment`, () => {
    const [policy, template] = enrollment(args(operation)).items;
    const { spec, metadata } = template.template;
    const names = spec.containers[0].env.map((entry: { name: string }) => entry.name);
    expect(spec.containers[0].command.at(-1)).toBe(operation);
    expect(names).not.toContain(subjectKey);
    expect(names.sort()).toEqual(
      [
        "HOME",
        "XDG_CONFIG_HOME",
        "REVIEWER_PROVIDER",
        "REVIEWER_OPENAI_AUTH",
        "REVIEWER_ROUTE_BY_AUTHOR",
        "REVIEWER_EXCLUSIVE_SUBSCRIPTION",
      ].sort()
    );
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(metadata.labels).toEqual({ app: `subscription-${operation}` });
    expect(policy.spec.endpointSelector.matchLabels).toEqual(metadata.labels);
    expect(policy.spec.egress).toHaveLength(2);
    expect(policy.spec.egress[0].toPorts[0].rules.dns).toEqual([{ matchName: auth }]);
    expect(policy.spec.egress[1].toPorts[0].serverNames).toEqual([auth]);
  });
}
