/**
 * Hands Ops and the Reviewer to the cluster, one at a time, and takes them back. Neither may
 * ever run on both sides: Ops would run its job twice, and only one Reviewer may renew the
 * sign-in to ChatGPT.
 */
import { DATABASE_HOST, NAMESPACE, toolbox, type Plan, type Settings } from "./install-steps";
import type { Mac } from "./mac";
import { migration } from "./migration";
import { admit } from "./preflight";

export const SERVICES = ["ops", "reviewer"] as const;
export type Service = (typeof SERVICES)[number];

const JOB = "package-lifecycle";
/** Where the cluster keeps the claims, seen from inside its node. */
const CLAIMS = `/var/hostpath-provisioner/${NAMESPACE}`;
const STATE = {
  ops: { folder: `${CLAIMS}/ops-state/ops`, file: "loops.json" },
  reviewer: {
    folder: `${CLAIMS}/reviewer-state/minsky`,
    file: "reviewer-siwc.json",
  },
} as const;
const HEALTH = {
  ops: { name: "minsky-ops", mac: 48767, title: "Ops" },
  reviewer: { name: "minsky-reviewer", mac: 3000, title: "The Reviewer" },
} as const;
/** A Reviewer finishes its running reviews first. The chart gives it up to 35 minutes. */
const STOP_SECONDS = { ops: 180, reviewer: 2400 } as const;
const START_SECONDS = 300;

interface Job {
  lastStartedAt: string;
  lastRunAt: string | null;
  lastErrorAt?: string | null;
}
type Jobs = Record<string, Job | undefined>;

const parsed = <T>(text: string | undefined): T | undefined => {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as T);
  } catch {
    // intentional-swallow: damaged state counts as none, and every caller refuses then
    return undefined;
  }
};

/** What came out of the cluster. A job that failed is over too, and the Mac tries it again. */
export function finishedRecord(text: string | undefined): string | undefined {
  const job = parsed<Jobs>(text)?.[JOB];
  const end = Math.max(...[job?.lastRunAt, job?.lastErrorAt].map((t) => Date.parse(t ?? "") || 0));
  return job && end >= Date.parse(job.lastStartedAt) ? JSON.stringify({ [JOB]: job }) : undefined;
}

/** Only this job moves. The other jobs in the Mac's file belong to the Mac. */
export function settledRecord(text: string | undefined): string | undefined {
  const job = parsed<Jobs>(text)?.[JOB];
  const only = { [JOB]: job };
  // The check also wants an address. Only the record matters here, so any login will do.
  const url = new URL(`postgres://${DATABASE_HOST}:5432/minsky?sslmode=verify-full`);
  url.username = url.password = "any";
  const settled = job && admit("ops", DATABASE_HOST, 5432, url.href, only);
  return settled ? JSON.stringify(only) : undefined;
}

function shared(mac: Mac, settings: Settings, service: Service) {
  const { home, profile } = settings;
  const { ours, inside } = toolbox(mac, settings);
  const { folder, file } = STATE[service];
  const found = ours() ? [] : [`${profile} is not a cluster of ${home}.`];
  return {
    found,
    inside,
    /** The state in the cluster. Undefined when there is none. */
    state: () => mac.read(["docker", "exec", profile, "cat", `${folder}/${file}`]),
    pods: () => {
      const pods = [`--selector=app=${service}`, "--output=name", "--request-timeout=20s"];
      const names = mac.read(inside("get", "pods", ...pods));
      if (names === undefined) throw Error("The cluster does not answer.");
      return names.split("\n").filter(Boolean);
    },
    ready: () =>
      mac.read(
        inside(
          "get",
          "deployment",
          service,
          "--output=jsonpath={.spec.replicas}/{.status.readyReplicas}"
        )
      ) === "1/1",
  };
}

/** What a service on this Mac says about itself. Undefined when nothing answers. */
const onThisMac = (mac: Mac, port: number) =>
  parsed<{ service?: string; loops?: { name: string; enabled: boolean }[] }>(
    mac.read(["curl", "--silent", "--max-time", "5", `http://127.0.0.1:${port}/health`])
  );

export function startPlan(
  mac: Mac,
  settings: Settings,
  service: Service,
  options: { record?: string; macPort?: number }
): Plan {
  const { profile } = settings;
  const { found, inside, state, ready, pods } = shared(mac, settings, service);
  const { name, title, mac: usual } = HEALTH[service];
  const here = onThisMac(mac, options.macPort ?? usual);
  const busy =
    here?.service === name &&
    (service === "reviewer" || here.loops?.some((loop) => loop.name === JOB && loop.enabled));
  if (busy && !ready())
    found.push(
      service === "ops"
        ? `Ops on this Mac still runs ${JOB}. Set "packageLifecycle": "external" in the tray's local-service-ownership.json and restart the tray first.`
        : "The Reviewer on this Mac still runs. Stop it first."
    );
  const database = inside("get", "pod", "postgres-0", "--output=jsonpath={.status.phase}");
  if (!found.length && mac.read(database) !== "Running")
    found.push("The database in the cluster is not running.");

  const record = settledRecord(options.record ? mac.file(options.record) : undefined);
  const known = () => parsed<Jobs>(state())?.[JOB];
  if (service === "ops" && !known() && !record)
    found.push(
      options.record
        ? `${options.record} has no finished ${JOB}. Wait until its job is done, then stop Ops.`
        : "Ops needs --record with the Mac's ops-loops.json, or it would start its job at once."
    );
  if (service === "reviewer" && !found.length) {
    if (state() === undefined) found.push("The Reviewer in the cluster is not signed in yet.");
    if (mac.read(inside("get", "secret", "reviewer-env", "--output=name")) === undefined)
      found.push("The Reviewer has no secrets yet. Run install with --reviewer-secrets.");
  }

  const wanted = record ? parsed<Jobs>(record)?.[JOB] : undefined;
  const { folder, file } = STATE.ops;
  // Never back in time: a newer record in the cluster stays.
  const current = () =>
    Date.parse(known()?.lastStartedAt ?? "") >= Date.parse(wanted?.lastStartedAt ?? "");
  if (wanted && !found.length && !current() && pods().length)
    found.push(
      "Ops already runs in the cluster, but this record is newer. Both sides ran the job."
    );
  return {
    obstacles: found,
    steps: [
      ...(service === "ops" && wanted
        ? [
            {
              name: `Ops in the cluster goes on with the schedule from ${options.record}`,
              done: current,
              run: () => {
                mac.act(
                  [
                    ...["docker", "exec", "--interactive", profile, "sh", "-euc"],
                    // A fresh folder: a receipt of an earlier stay would refuse the new record.
                    'umask 077; rm -rf "${0:?}"; mkdir -p "$0"; cat > "$0/$1"; chown -R 10001:10001 "$0"; sync',
                    ...[folder, file],
                  ],
                  record
                );
              },
            },
          ]
        : []),
      {
        name: `Start ${title.replace("The", "the")} in the cluster`,
        done: ready,
        run: () => {
          mac.act(inside("scale", `deployment/${service}`, "--replicas=1"));
          mac.act(
            inside("rollout", "status", `deployment/${service}`, `--timeout=${START_SECONDS}s`)
          );
        },
      },
    ],
  };
}

const SIGN_IN = "subscription-link";
/** The pod accepts a sign-in for eight minutes. */
const SIGN_IN_SECONDS = 540;

/**
 * One sign-in to ChatGPT by a person in the browser of this Mac. It makes a new grant that
 * only the Reviewer in the cluster uses, so the one on the Mac is not affected.
 */
export function signInPlan(mac: Mac, settings: Settings): Plan {
  const { profile } = settings;
  const { found, inside, state, pods } = shared(mac, settings, "reviewer");
  const { place } = toolbox(mac, settings);
  if (!found.length && pods().length)
    found.push("The Reviewer in the cluster runs. Stop it first.");
  const clear = () => {
    const names = [`pod/${SIGN_IN}`, `ciliumnetworkpolicy/${SIGN_IN}`];
    mac.act(inside("delete", ...names, "--ignore-not-found", "--wait=true"));
  };
  return {
    obstacles: found,
    steps: [
      {
        name: "Open the page on this Mac where you sign the Reviewer in to ChatGPT, within eight minutes",
        done: () => state() !== undefined,
        run: () => {
          const image = mac.read(
            inside(
              ...["get", "deployment", "reviewer"],
              "--output=jsonpath={.spec.template.spec.containers[0].image}"
            )
          );
          const scope = [
            "--profile",
            NAMESPACE,
            "--namespace",
            NAMESPACE,
            "--mode",
            "subscription",
          ];
          const options = ["--operation", "link", "--reviewer-image", image ?? ""];
          const [policy, template] = migration([...scope, ...options]).items;
          const pod = {
            ...{ apiVersion: "v1", kind: "Pod", spec: template.template.spec },
            metadata: { name: SIGN_IN, labels: template.template.metadata.labels },
          };
          clear();
          const list = { apiVersion: "v1", kind: "List", items: [policy, pod] };
          mac.act(inside("create", "--filename=-"), JSON.stringify(list));
          mac.act(inside("wait", "--for=condition=Ready", `pod/${SIGN_IN}`, "--timeout=120s"));
          const uid = mac.read(
            inside("get", `pod/${SIGN_IN}`, "--output=jsonpath={.metadata.uid}")
          );
          mac.act([
            ...["bun", `${import.meta.dir}/reviewer-link.ts`, "--kubeconfig", place.kubeconfig],
            ...["--context", profile, "--namespace", NAMESPACE],
            ...["--pod", SIGN_IN, "--uid", uid ?? "", "--execute"],
          ]);
          mac.act(
            inside(
              ...["wait", "--for=jsonpath={.status.phase}=Succeeded", `pod/${SIGN_IN}`],
              `--timeout=${SIGN_IN_SECONDS}s`
            )
          );
        },
      },
      {
        name: "Remove the pod that took the sign-in",
        done: () => mac.read(inside("get", `pod/${SIGN_IN}`, "--output=name")) === undefined,
        run: clear,
      },
    ],
  };
}

/** What the tray and the command line read. They name files with secrets and hold none. */
export function printed({ home, port }: Settings, name: string): string | undefined {
  const client = (login: string) => `${home}/clients/${login}`;
  const service = (role: string) => ({
    role,
    dsnFile: `${client(role)}/dsn`,
    tlsDir: client(role),
  });
  const login = (role: string) => ({ tlsDir: client(role), passwordFile: `${client(role)}/pass` });
  const files: Record<string, object> = {
    "local-service-ownership.json": {
      ...{ version: 1, reviewer: "external", packageLifecycle: "external" },
    },
    "local-service-database.json": {
      version: 1,
      services: {
        cockpit: service("minsky_cockpit"),
        mcp: service("minsky_mcp"),
        ops: service("minsky_native_ops"),
      },
    },
    "local-cli.json": {
      ...{ version: 1, mode: "cli", port, database: "minsky", ...login("minsky_cli") },
      migrate: login("minsky_migrate"),
    },
  };
  return files[name] && `${JSON.stringify(files[name], null, 2)}\n`;
}

export function stopPlan(
  mac: Mac,
  settings: Settings,
  service: Service,
  options: { record?: string }
): Plan {
  const { found, inside, state, pods } = shared(mac, settings, service);
  const { title } = HEALTH[service];
  const { record } = options;
  if (service === "ops" && !record)
    found.push("Ops needs --record FILE, where its schedule goes for the Mac.");
  else if (service === "ops" && record && mac.file(record) !== undefined && pods().length)
    found.push(`${record} exists already. Name a new file.`);
  const minutes = Math.round(STOP_SECONDS[service] / 60);
  return {
    obstacles: found,
    steps: [
      {
        name: `Stop ${title.replace("The", "the")} in the cluster. What it is doing may finish, for up to ${minutes} minutes`,
        done: () => pods().length === 0,
        run: () => {
          mac.act(inside("scale", `deployment/${service}`, "--replicas=0"));
          mac.act(
            inside(
              ...["wait", "--for=delete", "pod", `--selector=app=${service}`],
              `--timeout=${STOP_SECONDS[service]}s`
            )
          );
        },
      },
      ...(service === "ops" && record
        ? [
            {
              name: `Write its schedule to ${record}`,
              done: () =>
                mac.file(record) !== undefined && mac.file(record) === finishedRecord(state()),
              run: () => {
                const text = finishedRecord(state());
                if (!text)
                  throw Error(`Ops was stopped in the middle of ${JOB}. Look at its log first.`);
                mac.write(record, text);
              },
            },
          ]
        : []),
    ],
  };
}
