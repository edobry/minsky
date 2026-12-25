/**
 * Hands Ops and the Reviewer to the cluster, one at a time, and takes them back. Neither may
 * ever run on both sides: Ops would run its job twice, and only one Reviewer may renew the
 * sign-in to ChatGPT.
 */
import {
  ownershipRecord,
  type Owner,
  type Ownership,
} from "../../packages/shared/src/local-service-ownership";
import {
  DATABASE_HOST,
  NAMESPACE,
  toolbox,
  untilOver,
  type Plan,
  type Settings,
  type Step,
} from "./install-steps";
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
/** A Reviewer without the Claude program downloads it first, for up to 5 minutes. */
const START_SECONDS = { ops: 300, reviewer: 600 } as const;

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

const isOwner = (value: unknown): value is Owner => value === "native" || value === "external";

/** What came out of the cluster. A job that failed is over too, and the Mac tries it again. */
export function finishedRecord(text: string | undefined): string | undefined {
  const job = parsed<Jobs>(text)?.[JOB];
  const end = Math.max(...[job?.lastRunAt, job?.lastErrorAt].map((t) => Date.parse(t ?? "") || 0));
  return job && end >= Date.parse(job.lastStartedAt) ? JSON.stringify({ [JOB]: job }) : undefined;
}

const damaged = (text: string | undefined) =>
  !Number.isFinite(Date.parse(parsed<Jobs>(text)?.[JOB]?.lastStartedAt ?? ""));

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

/** Says "none" when the file is not there. No answer at all means that nobody knows. */
const LOOK = 'if [ -e "$0" ]; then echo there; cat "$0"; else echo none; fi';

function shared(mac: Mac, settings: Settings, service: Service) {
  const { home, profile } = settings;
  const { ours, inside } = toolbox(mac, settings);
  const { folder, file } = STATE[service];
  const found = ours() ? [] : [`${profile} is not a cluster of ${home}.`];
  return {
    found,
    inside,
    /** The state in the cluster. Undefined when there is none, and an error when that is unknown. */
    state: () => {
      const answer = mac.read(["docker", "exec", profile, "sh", "-c", LOOK, `${folder}/${file}`]);
      if (answer === "none") return undefined;
      if (!answer?.startsWith("there"))
        throw Error(`Whether ${service} has a state in the cluster cannot be read. Try again.`);
      return answer.slice("there".length).trimStart();
    },
    /**
     * The node drops an image that no pod has used for a day. Fetched apart from the pod's start,
     * because the limits for that do not cover a download, and a failed one ends the command at
     * once with its reason. A version from the registry needs no login.
     */
    image: (needed = () => true): Step => {
      const name = () => {
        const path = "--output=jsonpath={.spec.template.spec.containers[0].image}";
        const image = mac.read(inside("get", "deployment", service, path));
        if (!image) throw Error(`The image of ${service} in the cluster cannot be read.`);
        return image;
      };
      const crictl = ["docker", "exec", profile, "crictl"];
      return {
        name: `The image of ${HEALTH[service].title.replace("The", "the")} is in the cluster. If not, it is fetched, about 300 MB`,
        done: () => !needed() || mac.read([...crictl, "inspecti", "--quiet", name()]) !== undefined,
        run: () => {
          mac.act([...crictl, "pull", name()]);
        },
      };
    },
    /** Whether the cluster has this object. */
    has: (kind: string, name: string) => {
      const found = mac.read(inside("get", kind, name, "--ignore-not-found", "--output=name"));
      if (found === undefined) throw Error("The cluster does not answer.");
      return found !== "";
    },
    pods: () => {
      const pods = [`--selector=app=${service}`, "--output=name", "--request-timeout=20s"];
      const names = mac.read(inside("get", "pods", ...pods));
      if (names === undefined) throw Error("The cluster does not answer.");
      return names.split("\n").filter(Boolean);
    },
    replicas: () =>
      mac.read(inside("get", "deployment", service, "--output=jsonpath={.spec.replicas}")),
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

/** curl's exit code 7: nobody listens. Any other failure may be a service that is slow. */
const NOBODY = "nobody listens";
const ASK = `curl --silent --max-time 5 "$0" || { [ $? = 7 ] && echo "${NOBODY}"; }`;

/** Undefined when this service surely does not do its work on this Mac. */
function busyHere(mac: Mac, service: Service, port: number): string | undefined {
  const answer = mac.read(["sh", "-c", ASK, `http://127.0.0.1:${port}/health`]);
  if (answer === NOBODY) return undefined;
  const { name, title } = HEALTH[service];
  const here = parsed<{ service?: string; loops?: { name: string; enabled: boolean }[] }>(answer);
  if (here?.service !== name)
    return `Something uses port ${port} on this Mac, and it may be ${title.replace("The", "the")}. Stop it first.`;
  if (service === "reviewer") return "The Reviewer on this Mac still runs. Stop it first.";
  const loop = here.loops?.find((known) => known.name === JOB);
  return loop && !loop.enabled
    ? undefined
    : `Ops on this Mac still runs ${JOB}. Quit the menu bar app first.`;
}

/**
 * Who runs the job, in the record that the menu bar app reads when it starts. `address.ts`
 * keeps the Reviewer's half of the same file.
 */
function ownership(mac: Mac, folder: string) {
  const path = `${folder}/local-service-ownership.json`;
  const read = (): Ownership | undefined => {
    const text = mac.file(path);
    if (text === undefined) return { reviewer: "native", packageLifecycle: "native" };
    // As strict as the app itself and `address.ts`: version 1, and nothing else in it.
    const record = parsed<Partial<Ownership> & { version?: number }>(text) ?? {};
    const { version, reviewer, packageLifecycle, ...more } = record;
    const known = version === 1 && Object.keys(more).length === 0;
    return known && isOwner(reviewer) && isOwner(packageLifecycle)
      ? { reviewer, packageLifecycle }
      : undefined;
  };
  return {
    broken: read() ? [] : [`${path} cannot be read.`],
    give: (packageLifecycle: Owner): Step => ({
      name: `Write down that ${JOB} runs ${packageLifecycle === "external" ? "in the cluster" : "on this Mac"}, in ${path}`,
      done: () => read()?.packageLifecycle === packageLifecycle,
      run: () =>
        mac.write(path, ownershipRecord({ reviewer: "native", ...read(), packageLifecycle })),
    }),
  };
}

/**
 * Puts a schedule on the volume, whole or not at all: half of one would count as damaged and stop
 * every repeat. When the command on the Mac is cut off, the input just ends here and this goes on,
 * so it compares the length first. In a fresh folder, because a receipt of an earlier stay would
 * refuse the schedule.
 */
export const WRITE = [
  'umask 077; rm -rf "${0:?}"; mkdir -p "$0"; cat > "$0/$1.new"',
  '[ "$(wc -c < "$0/$1.new")" -eq "$2" ]',
  'chown -R 10001:10001 "$0"; sync; mv "$0/$1.new" "$0/$1"; sync',
].join("; ");

export function startPlan(
  mac: Mac,
  settings: Settings,
  service: Service,
  options: { record?: string; macPort?: number; state: string }
): Plan {
  const { profile } = settings;
  const { found, inside, state, has, ready, pods, image } = shared(mac, settings, service);
  const { title, mac: usual } = HEALTH[service];
  const owner = ownership(mac, options.state);
  if (service === "ops") found.push(...owner.broken);
  const busy = busyHere(mac, service, options.macPort ?? usual);
  if (busy) found.push(busy);
  const database = inside("get", "pod", "postgres-0", "--output=jsonpath={.status.phase}");
  if (!found.length && mac.read(database) !== "Running")
    found.push("The database in the cluster is not running.");

  const record = settledRecord(options.record ? mac.file(options.record) : undefined);
  const known = () => {
    const text = state();
    const job = parsed<Jobs>(text)?.[JOB];
    if (text !== undefined && damaged(text))
      throw Error("The schedule of Ops in the cluster is damaged. Look at it before you go on.");
    return job;
  };
  if (service === "ops" && !found.length && !known() && !record)
    found.push(
      options.record
        ? `${options.record} has no finished ${JOB}. Wait until its job is done, then stop Ops.`
        : "Ops needs --record with the Mac's ops-loops.json, or it would start its job at once."
    );
  if (service === "reviewer" && !found.length) {
    if (state() === undefined) found.push("The Reviewer in the cluster is not signed in yet.");
    // A running one has the marker for a moment at every renewal.
    else if (!pods().length) found.push(...halfSaved(mac, profile));
    if (!has("secret", "reviewer-env"))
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
      // Before anything is handed over.
      image(() => !ready()),
      ...(service === "ops" && wanted
        ? [
            {
              name: `Ops in the cluster goes on with the schedule from ${options.record}`,
              done: current,
              run: () => {
                mac.act(
                  [
                    ...["docker", "exec", "--interactive", profile, "sh", "-euc"],
                    WRITE,
                    ...[folder, file, String(Buffer.byteLength(record ?? ""))],
                  ],
                  record
                );
              },
            },
          ]
        : []),
      ...(service === "ops" ? [owner.give("external")] : []),
      {
        name: `Start ${title.replace("The", "the")} in the cluster`,
        done: ready,
        run: () => {
          mac.act(inside("scale", `deployment/${service}`, "--replicas=1"));
          mac.act(
            inside(
              "rollout",
              "status",
              `deployment/${service}`,
              `--timeout=${START_SECONDS[service]}s`
            )
          );
        },
      },
    ],
  };
}

const SIGN_IN = "subscription-link";
/** The pod accepts a sign-in for eight minutes. */
const SIGN_IN_MS = 540_000;
/**
 * What a sign-in leaves on the volume when it breaks off after the browser came back. The next
 * one refuses to start beside it (`subscription-owner.ts`), so that nobody uses half a sign-in.
 */
const isLeftover = (name: string) =>
  /^(reviewer-siwc\.json\.(renewing|\d+\.tmp)|reviewer-registration\.json)$/.test(name);

const LISTED =
  "ChatGPT may still list that try as a connection. You can remove it there, in the settings";

function left(mac: Mac, profile: string): string[] {
  const look = 'if [ -d "$0" ]; then ls -A "$0"; fi';
  const { folder } = STATE.reviewer;
  const names = mac.read(["docker", "exec", profile, "sh", "-c", look, folder]);
  if (names === undefined) throw Error("The Reviewer's folder in the cluster cannot be read.");
  return names.split("\n").filter(isLeftover);
}

/**
 * A sign-in with the marker still beside it was cut off while it was saved or renewed. The Reviewer
 * refuses to start with it. Whether it is still good cannot be seen from here.
 */
function halfSaved(mac: Mac, profile: string): string[] {
  const { folder, file } = STATE.reviewer;
  const names = left(mac, profile);
  if (!names.includes(`${file}.renewing`)) return [];
  const files = [file, ...names].map((name) => `${folder}/${name}`).join(" ");
  return [
    `The Reviewer's sign-in was cut off while it was saved, so the Reviewer cannot use it. Delete it, then sign in again: docker exec ${profile} rm -f ${files}\n${LISTED}.`,
  ];
}

const NOT_SIGNED_IN = "The Reviewer is not signed in. Run the same command again for a new page.";
const NOT_CHECKED =
  "Whether the Reviewer is signed in could not be checked. Run the same command again: it looks first.";

/** What the person at the page has to know when it did not work. */
function broken(log: string, verdict: string, reason: string): string {
  const why = reason && `${reason.trim()}\n`;
  const again = `${why}${verdict}`;
  return log.includes('"cleanup":"unconfirmed"') ? `${again} ${LISTED}.` : again;
}

/**
 * One sign-in to ChatGPT by a person in the browser of this Mac. It makes a new grant that
 * only the Reviewer in the cluster uses, so the one on the Mac is not affected.
 */
export function signInPlan(mac: Mac, settings: Settings): Plan {
  const { profile } = settings;
  const { found, inside, state, has, pods, image } = shared(mac, settings, "reviewer");
  const { place, kubectl } = toolbox(mac, settings);
  const { folder } = STATE.reviewer;
  const leftovers = () => left(mac, profile);
  if (!found.length && pods().length)
    found.push("The Reviewer in the cluster runs. Stop it first.");
  const signedIn = !found.length && state() !== undefined;
  if (signedIn) found.push(...halfSaved(mac, profile));
  const old = !found.length && !signedIn && leftovers().length > 0;
  const clear = () => {
    const names = [`pod/${SIGN_IN}`, `ciliumnetworkpolicy/${SIGN_IN}`];
    mac.act(inside("delete", ...names, "--ignore-not-found", "--wait=true"));
  };
  return {
    obstacles: found,
    steps: [
      image(() => state() === undefined),
      {
        name: `Clear what a sign-in left behind that broke off${old ? `. ${LISTED}` : ""}`,
        // Never beside a finished sign-in: there the same names belong to the Reviewer's own work.
        done: () => state() !== undefined || (leftovers().length === 0 && !has("pod", SIGN_IN)),
        run: () => {
          // First the pod of a command that was cut off: its page could still be open. It may even
          // finish now, and then these files belong to a good sign-in.
          clear();
          if (state() !== undefined) return;
          const paths = leftovers().map((name) => `${folder}/${name}`);
          if (paths.length) mac.act(["docker", "exec", profile, "rm", "-f", ...paths]);
        },
      },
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
          let reason = "";
          try {
            mac.act(inside("create", "--filename=-"), JSON.stringify(list));
            mac.act(inside("wait", "--for=condition=Ready", `pod/${SIGN_IN}`, "--timeout=120s"));
            const uid = mac.read(
              inside("get", `pod/${SIGN_IN}`, "--output=jsonpath={.metadata.uid}")
            );
            // The page's helper asks for it, and Minikube left it empty (--keep-context).
            mac.act(kubectl("config", "use-context", profile));
            mac.act([
              ...["bun", `${import.meta.dir}/reviewer-link.ts`, "--kubeconfig", place.kubeconfig],
              ...["--context", profile, "--namespace", NAMESPACE],
              ...["--pod", SIGN_IN, "--uid", uid ?? "", "--execute"],
            ]);
            if (untilOver(mac, inside, SIGN_IN, SIGN_IN_MS)) return;
          } catch (error) {
            // Whatever it was, the person needs the reason and what to do.
            reason = error instanceof Error ? error.message : String(error);
          }
          // Before the pod goes. It may say more than the reason does.
          const log = mac.read(inside("logs", SIGN_IN, "--tail=20")) ?? "";
          try {
            clear();
          } catch {
            // intentional-swallow: the person needs the first reason. The next try clears first.
          }
          // The pod may have saved the sign-in while the page broke off or while it was removed.
          let saved: boolean | undefined;
          let half: string | undefined;
          try {
            saved = state() !== undefined;
            if (saved) [half] = halfSaved(mac, profile);
          } catch {
            // intentional-swallow: the person needs the first reason, and that nobody knows.
            saved = undefined;
          }
          if (!saved)
            throw Error(broken(log, saved === false ? NOT_SIGNED_IN : NOT_CHECKED, reason));
          if (half) throw Error(half);
        },
      },
      {
        name: "Remove the pod that took the sign-in",
        done: () => !has("pod", SIGN_IN),
        run: clear,
      },
    ],
  };
}

export function stopPlan(
  mac: Mac,
  settings: Settings,
  service: Service,
  options: { record?: string; state: string }
): Plan {
  const { found, inside, state, pods, replicas } = shared(mac, settings, service);
  const { title } = HEALTH[service];
  const { record } = options;
  const owner = ownership(mac, options.state);
  // Without a state Ops never ran here, and the Mac's own schedule is still the latest.
  const ran = service === "ops" && !found.length && state() !== undefined;
  if (service === "ops") found.push(...owner.broken);
  if (ran && !record) found.push("Ops needs --record FILE, where its schedule goes for the Mac.");
  // It could be the Mac's own file, which also holds the other jobs.
  const existing = record && mac.file(record);
  if (ran && existing !== undefined && existing !== finishedRecord(state()))
    found.push(`${record} exists already. Name a new file.`);
  const minutes = Math.round(STOP_SECONDS[service] / 60);
  return {
    obstacles: found,
    steps: [
      {
        name: `Stop ${title.replace("The", "the")} in the cluster. What it is doing may finish, for up to ${minutes} minutes`,
        // A pod may be missing for a moment, or not be there yet.
        done: () => replicas() === "0" && pods().length === 0,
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
      ...(service === "ops" ? [owner.give("native")] : []),
      ...(ran && record
        ? [
            {
              name: `Write its schedule to ${record}`,
              done: () =>
                mac.file(record) !== undefined && mac.file(record) === finishedRecord(state()),
              run: () => {
                const text = finishedRecord(state());
                if (!text)
                  throw Error(
                    damaged(state())
                      ? "Ops is stopped, but its schedule in the cluster is damaged, so none was written. The Mac goes on with its own."
                      : `Ops was stopped in the middle of ${JOB}. Look at its log first.`
                  );
                mac.write(record, text);
              },
            },
          ]
        : []),
    ],
  };
}
