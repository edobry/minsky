import type { Result } from "./deploy";
import type { ServiceName } from "./service";

const resources = {
  Job: ["apis/batch/v1", "jobs"],
  Pod: ["api/v1", "pods"],
  NetworkPolicy: ["apis/networking.k8s.io/v1", "networkpolicies"],
} as const;
type Kind = keyof typeof resources;
export interface Receipt {
  metadata?: { uid?: string; name?: string; deletionTimestamp?: string };
}
type Send = (args: string[], input: string) => Promise<Result>;
const ATTEMPT = "minsky.dev/attempt";

/** Only manual releases get attempt names. Printed manifests must stay deterministic. */
export class ReleaseAttempt {
  readonly name: string;
  readonly labels: Record<string, string>;
  private readonly created: { kind: Kind; name: string; uid: string }[] = [];

  constructor(
    service: ServiceName,
    phase: "trial" | "migrate",
    id: string,
    private readonly namespace: string,
    private readonly send: Send,
    private readonly warn: (message: string) => void
  ) {
    this.name = `${service}-${phase}-${id}`;
    this.labels = { [ATTEMPT]: this.name };
  }

  get selector() {
    return `${ATTEMPT}=${this.name}`;
  }

  /** Remember only an acknowledged create. A timeout can also mean the object exists. */
  async create<T extends { kind: string; metadata: { name: string } }>(object: T) {
    const {
      kind,
      metadata: { name },
    } = object;
    if (kind !== "Pod" && kind !== "Job" && kind !== "NetworkPolicy")
      throw new Error("Unexpected release resource");
    if (![this.name, `${this.name}-database`].includes(name) || !/^[a-z0-9-]+$/.test(name))
      throw new Error("Unexpected release name");
    try {
      const { code, out } = await this.send(
        ["create", "-f", "-", "-o", "json"],
        JSON.stringify(object)
      );
      if (code !== 0) throw new Error("create refused");
      const made = JSON.parse(out) as Receipt & { kind?: string };
      const uid = made.metadata?.uid;
      if (made.kind !== kind || made.metadata?.name !== name || typeof uid !== "string" || !uid)
        throw new Error("Missing create receipt");
      this.created.push({ kind, name, uid });
      return ({ metadata }: Receipt) =>
        metadata?.uid === uid && metadata.name === name && metadata.deletionTimestamp == null;
    } catch {
      this.warn(`Unconfirmed create of ${kind} ${name}. Check it before retrying.`);
      throw new Error(`Cannot confirm create of ${kind} ${name}`);
    }
  }

  /** The API checks the UID at deletion, even if this request arrives after a retry. */
  async cleanup(): Promise<void> {
    for (const { name, uid, kind } of this.created.splice(0).reverse()) {
      const [api, resource] = resources[kind];
      const path = `/${api}/namespaces/${this.namespace}/${resource}/${name}`;
      const body = {
        apiVersion: "v1",
        kind: "DeleteOptions",
        preconditions: { uid },
        propagationPolicy: "Foreground",
      };
      try {
        const result = await this.send(["delete", "--raw", path, "-f", "-"], JSON.stringify(body));
        if (result.code === 0) {
          const gone = await this.send(["wait", "--for=delete", `${resource}/${name}`], "");
          if (gone.code === 0) continue;
        }
      } catch {
        // intentional-swallow: report the affected object below without exposing server output.
      }
      this.warn(`Cleanup unconfirmed for ${kind} ${name}. Check its UID ${uid}.`);
    }
  }
}
