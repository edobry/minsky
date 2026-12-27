/**
 * The cluster itself refuses to delete the live database: the namespace, in it every
 * StatefulSet, volume claim and Secret, and every volume that belongs to a claim in it. A
 * volume here goes with its claim, so a deleted claim would delete its data. The API server
 * judges every deletion, whoever sends it. No program runs for this.
 */
import type { Step } from "./install-steps";
import type { Mac } from "./mac";

const NAME = "keep-live-data";
const API = "admissionregistration.k8s.io/v1";

/**
 * The two objects, with every default that the API server would add, so that what it gives back
 * can be compared as a whole.
 */
export function protection(namespace: string, wayAround: string) {
  const theirs = JSON.stringify(namespace);
  return [
    {
      apiVersion: API,
      kind: "ValidatingAdmissionPolicy",
      metadata: { name: NAME },
      spec: {
        failurePolicy: "Fail",
        matchConstraints: {
          matchPolicy: "Equivalent",
          namespaceSelector: {},
          objectSelector: {},
          resourceRules: [
            {
              apiGroups: ["", "apps"],
              apiVersions: ["v1"],
              operations: ["DELETE"],
              resources: [
                "namespaces",
                "persistentvolumeclaims",
                "persistentvolumes",
                "secrets",
                "statefulsets",
              ],
              scope: "*",
            },
          ],
        },
        validations: [
          {
            // True lets the deletion through. A namespace and a volume have no namespace of
            // their own: the one is told by its name, the other by the claim it belongs to.
            expression: [
              `request.resource.resource == "namespaces" ? oldObject.metadata.name != ${theirs}`,
              // `dyn`, because the server checks the types against all five kinds and warns.
              `: request.resource.resource == "persistentvolumes" ? !has(dyn(oldObject).spec.claimRef) || dyn(oldObject).spec.claimRef.namespace != ${theirs}`,
              `: request.namespace != ${theirs}`,
            ].join(" "),
            message: `Minsky keeps this, it holds the live database. To delete it on purpose, first run: ${wayAround} (afterwards rerun install with the original options and --execute to restore protection).`,
            // Without it the refusal begins "is invalid", which reads like a mistake in the request.
            reason: "Forbidden",
          },
        ],
      },
    },
    {
      apiVersion: API,
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name: NAME },
      spec: { policyName: NAME, validationActions: ["Deny"] },
    },
  ];
}

function shellWord(value: string): string {
  if (/^[\w./:+=-]+$/.test(value)) return value;
  // Kubernetes requires a single-line message. Octal escapes also keep terminal control
  // characters out of the denial while preserving every byte when the command is pasted.
  const escaped = value.replace(/['\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from(Buffer.from(character), (byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
  );
  return `$'${escaped}'`;
}

/** `kubectl` is the installer's own, which names its private kubeconfig and the context. */
export function keepLiveData(
  mac: Mac,
  kubectl: (...args: string[]) => string[],
  namespace: string
): Step {
  const wanted = protection(
    namespace,
    kubectl("delete", "validatingadmissionpolicybinding", NAME).map(shellWord).join(" ")
  );
  const asWanted = ({ kind, spec }: (typeof wanted)[number]) => {
    const text = mac.read(
      kubectl("get", kind.toLowerCase(), NAME, "--output=json", "--request-timeout=20s")
    );
    return text !== undefined && Bun.deepEquals((JSON.parse(text) as { spec: unknown }).spec, spec);
  };
  return {
    name: `The cluster refuses to delete the database, its volumes, Secrets and namespace ${namespace}`,
    done: () => wanted.every(asWanted),
    run: () => {
      const list = { apiVersion: "v1", kind: "List", items: wanted };
      mac.act(kubectl("apply", "--filename=-"), JSON.stringify(list));
    },
  };
}
