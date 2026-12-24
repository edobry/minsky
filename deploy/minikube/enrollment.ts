#!/usr/bin/env bun
import { ApiObject, App, Chart } from "cdk8s";
import { addEnrollmentPolicy, type SubscriptionOperation } from "./egress";
import { HANDOFF_TARGET, validImage } from "./inputs";

// A PodTemplate has no controller. Only the runtime owner may turn it into
// a single-use Pod after checking policy, storage and writer quiescence.
export function enrollment(args: readonly string[]) {
  const prefix = [
    "--profile",
    HANDOFF_TARGET,
    "--namespace",
    HANDOFF_TARGET,
    "--egress",
    "cilium",
    "--reviewer-image",
  ];
  const [image, flag, operation] = args.slice(prefix.length);
  if (
    args.length !== prefix.length + 3 ||
    prefix.some((value, i) => value !== args[i]) ||
    !validImage(image) ||
    flag !== "--operation" ||
    !(
      operation === "link" ||
      operation === "reconnect" ||
      operation === "enroll" ||
      operation === "verify" ||
      operation === "revoke"
    )
  )
    throw new Error("Invalid enrollment configuration");
  return subscriptionTemplate(HANDOFF_TARGET, image, operation);
}

export function subscriptionTemplate(
  namespace: typeof HANDOFF_TARGET | "local-minsky",
  image: string,
  operation: SubscriptionOperation
) {
  const subject = "REVIEWER_EXPECTED_SUBJECT";
  const chart = new Chart(new App(), "subscription", { namespace });
  const label = addEnrollmentPolicy(chart, operation);
  const env = {
    HOME: "/tmp",
    XDG_CONFIG_HOME: "/state",
    REVIEWER_PROVIDER: "openai",
    REVIEWER_OPENAI_AUTH: "subscription",
    REVIEWER_ROUTE_BY_AUTHOR: "false",
    REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
  };
  new ApiObject(chart, "template", {
    apiVersion: "v1",
    kind: "PodTemplate",
    metadata: { name: label },
    template: {
      metadata: { labels: { app: label } },
      spec: {
        restartPolicy: "Never",
        serviceAccountName: "handoff",
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        dnsConfig: { options: [{ name: "ndots", value: "1" }] },
        securityContext: {
          runAsUser: 10001,
          runAsGroup: 10001,
          runAsNonRoot: true,
          seccompProfile: { type: "RuntimeDefault" },
        },
        volumes: [
          { name: "state", persistentVolumeClaim: { claimName: "reviewer-state" } },
          { name: "tmp", emptyDir: {} },
        ],
        containers: [
          {
            name: "subscription",
            image,
            // The Reviewer is often off when this runs, and the node drops unused images.
            imagePullPolicy: "IfNotPresent",
            workingDir: "/app",
            command: ["bun", "run", "services/reviewer/src/subscription-enrollment.ts", operation],
            env: [
              ...Object.entries(env).map(([name, value]) => ({ name, value })),
              ...(operation === "enroll"
                ? [
                    {
                      name: subject,
                      valueFrom: { configMapKeyRef: { name: "reviewer-enrollment", key: subject } },
                    },
                  ]
                : []),
            ],
            volumeMounts: [
              { name: "state", mountPath: "/state" },
              { name: "tmp", mountPath: "/tmp" },
            ],
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ["ALL"] },
            },
          },
        ],
      },
    },
  });
  return { apiVersion: "v1", kind: "List", items: chart.toJson() };
}
if (import.meta.main)
  await Bun.write(Bun.stdout, `${JSON.stringify(enrollment(Bun.argv.slice(2)), null, 2)}\n`);
