#!/usr/bin/env bun
/**
 * The chart's Reviewer, from start to finish, in a disposable cluster with made-up data.
 *
 *   bun reviewer-rehearsal.ts --home <private folder with kubeconfig> --profile minsky-<name> \
 *     --reviewer-image <image>
 *
 * The cluster must exist, with Cilium. It was tried with 1.20.6, 4 CPUs and 2750 MB:
 *
 *   export MINIKUBE_HOME=$home/minikube KUBECONFIG=$home/kubeconfig
 *   curl -fsSLo $home/cilium.tgz https://helm.cilium.io/cilium-1.20.6.tgz
 *   helm template cilium $home/cilium.tgz --namespace=kube-system --include-crds \
 *     --kube-version=v1.35.0 --set=operator.replicas=1 --set=ipam.mode=kubernetes \
 *     --set=l7Proxy=true --set=envoy.enabled=true > $home/cilium.yaml
 *   minikube start --profile $profile --driver=docker --container-runtime=containerd \
 *     --cni=$home/cilium.yaml --kubernetes-version=v1.35.0 --cpus=4 --memory=2750mb \
 *     --listen-address=127.0.0.1 --disable-driver-mounts --keep-context
 *
 * Afterwards `minikube delete --profile $profile` and `docker rm -f $profile-standin`. GitHub,
 * ChatGPT, Claude and Telegram are one container beside it (reviewer-standin.ts), reached
 * under their real names through the chart's own network rules. Nothing leaves this Mac. Only
 * the claude program is real: the pod fetches it from Anthropic's address, as it always does.
 *
 * It also brings a new image in with deploy.ts, while a review is running.
 *
 * Changed from the chart: a test certificate authority in the image, and one replica. The
 * database holds only the Reviewer's own tables, which the Job of migration-job.ts creates, so
 * the jobs that need Minsky's tables report errors here. The full rehearsal of the move
 * covers them.
 */
import { generateKeyPairSync } from "node:crypto";
import { writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { migration } from "./migration";
import { migrationStep } from "./migration-job";
import { event, type State } from "./reviewer-standin";

const NAMESPACE = "local-minsky";
const DATABASE = `postgres.${NAMESPACE}.svc.cluster.local`;
const HOSTS = [
  "api.github.com",
  "api.openai.com",
  "auth.openai.com",
  "api.anthropic.com",
  "api.telegram.org",
];
const databaseUrl = new URL(`postgres://${DATABASE}:5432/minsky?sslmode=verify-full`);
databaseUrl.username = "postgres";
databaseUrl.password = "made-up";
const TOKEN = "made-up-claude-token-7f3a91";
const REVOKED = "made-up-revoked-token-c20b";
const WEBHOOK = "made-up-webhook-secret";

const { values } = parseArgs({
  options: {
    home: { type: "string" },
    profile: { type: "string" },
    "reviewer-image": { type: "string" },
  },
});
const { home, profile, "reviewer-image": base } = values;
if (!home || !base || !profile?.startsWith("minsky-")) throw Error("See the top of this file");
const standin = `${profile}-standin`;
const image = `${profile}-reviewer:rehearsal`;

function run(command: string[], input?: string): string {
  const child = Bun.spawnSync(command, {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    env: { ...process.env, KUBECONFIG: `${home}/kubeconfig`, MINIKUBE_HOME: `${home}/minikube` },
    timeout: 600_000,
  });
  if (child.exitCode !== 0) throw Error(`${command.slice(0, 5).join(" ")}: ${child.stderr}`);
  return child.stdout.toString();
}
const kubectl = (args: string[], input?: string) =>
  run(["kubectl", "--context", profile, "--namespace", NAMESPACE, ...args], input);
const apply = (...items: object[]) =>
  kubectl(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
const inPod = (...command: string[]) => kubectl(["exec", "deployment/reviewer", "--", ...command]);

/** At once, because the calls below block and would hold it back. */
const say = (line: string) => writeSync(1, `${line}\n`);
let failed = 0;
function check(what: string, passed: boolean, detail: unknown = "") {
  if (!passed) failed++;
  say(`${passed ? "ok    " : "FAILED"} ${what}${detail === "" ? "" : `: ${detail}`}`);
}

function world(change?: Partial<State>): State {
  const body = change ? `,{method:"POST",body:${JSON.stringify(JSON.stringify(change))}}` : "";
  const code = `console.log(await (await fetch("http://127.0.0.1:8080"${body})).text())`;
  return JSON.parse(run(["docker", "exec", standin, "bun", "-e", code]));
}

async function until<T>(what: string, look: () => T | undefined | false, seconds = 90): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(1000)) {
    const found = look();
    if (found) return found;
  }
  throw Error(
    `Waited ${seconds} s for ${what}\n${kubectl(["logs", "deployment/reviewer", "-c", "reviewer", "--tail=15"])}`
  );
}
const reviewOf = (pr: number) =>
  until(`the review of ${pr}`, () => world().reviews.find((review) => review.pr === pr));

/** The webhook that GitHub sends for a new pull request, signed inside the pod. */
function announce(...prs: number[]) {
  const code = `for (const event of ${JSON.stringify(prs.map(event))}) {
    const body = JSON.stringify(event);
    const key = process.env.MINSKY_REVIEWER_WEBHOOK_SECRET;
    const signature = new Bun.CryptoHasher("sha256", key).update(body).digest("hex");
    const sent = await fetch("http://127.0.0.1:3000/webhook", { method: "POST", body, headers: {
      "X-Hub-Signature-256": "sha256=" + signature, "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": crypto.randomUUID(), "Content-Type": "application/json" } });
    if (!sent.ok) throw Error("webhook " + sent.status);
  }`;
  inPod("bun", "-e", code);
}

const secret = (name: string, stringData: Record<string, string>) => ({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name },
  stringData,
});
const { privateKey: madeUpKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function signIn(token?: string) {
  apply(
    secret("reviewer-env", {
      MINSKY_PERSISTENCE_POSTGRES_URL: databaseUrl.href,
      MINSKY_REVIEWER_APP_ID: "1",
      MINSKY_REVIEWER_INSTALLATION_ID: "1",
      MINSKY_REVIEWER_PRIVATE_KEY: madeUpKey,
      MINSKY_REVIEWER_WEBHOOK_SECRET: WEBHOOK,
      REVIEWER_RETRIGGER_TOKEN: "made-up",
      TELEGRAM_BOT_TOKEN: "made-up",
      TELEGRAM_CHAT_ID: "1",
      ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
    })
  );
  // `apply` drops a key that is gone from the Secret, so a second run starts clean as well.
  kubectl(["rollout", "restart", "deployment/reviewer"]);
  kubectl(["rollout", "status", "deployment/reviewer", "--timeout=300s"]);
}

// Certificates: one test authority for the stand-in and the database.
const pki = `${home}/pki`;
run(["mkdir", "-p", pki]);
const openssl = (...args: string[]) => run(["openssl", ...args]);
openssl(
  ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=rehearsal"],
  ...["-keyout", `${pki}/ca.key`, "-out", `${pki}/ca.crt`]
);
for (const [name, hosts] of [
  ["standin", HOSTS],
  ["tls", [DATABASE, "postgres"]],
] as const) {
  const file = `${pki}/${name}`;
  openssl(
    ...["req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${hosts[0]}`],
    ...["-keyout", `${file}.key`, "-out", `${file}.csr`]
  );
  await Bun.write(`${file}.ext`, `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`);
  openssl(
    ...["x509", "-req", "-in", `${file}.csr`, "-CA", `${pki}/ca.crt`, "-CAkey", `${pki}/ca.key`],
    ...["-CAcreateserial", "-days", "2", "-extfile", `${file}.ext`, "-out", `${file}.crt`]
  );
}
const pem = (name: string) => Bun.file(`${pki}/${name}`).text();

// The image under test, plus the authority: claude reads the system's list, Bun its variable.
await Bun.write(
  `${pki}/Dockerfile`,
  `FROM ${base}\nCOPY ca.crt /etc/ssl/certs/ca-certificates.crt\nENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt\n`
);
run(["docker", "build", "--quiet", "--tag", image, "--file", `${pki}/Dockerfile`, pki]);
for (const name of [image, "postgres:17"])
  run(["minikube", "--profile", profile, "image", "load", name]);

Bun.spawnSync(["docker", "rm", "--force", standin]);
run([
  ...["docker", "run", "--detach", "--name", standin, "--network", profile],
  ...["--memory", "128m", "--cpus", "1", "--volume", `${pki}:/pki:ro`],
  ...["--volume", `${import.meta.dir}/reviewer-standin.ts:/standin.ts:ro`],
  ...["oven/bun:1.5.0-slim", "bun", "/standin.ts"],
]);
// One address for each service, as in reality, because Cilium keeps its rules by address.
const network = run([
  ...["docker", "inspect", standin, "--format"],
  `{{(index .NetworkSettings.Networks "${profile}").IPAddress}}`,
])
  .trim()
  .replace(/\d+$/, "");
const addresses = HOSTS.map((host, at) => ({ host, address: `${network}${201 + at}` }));
run([
  ...["docker", "run", "--rm", "--network", `container:${standin}`, "--cap-add", "NET_ADMIN"],
  ...["alpine:3", "sh", "-ec"],
  addresses.map(({ address }) => `ip address add ${address}/24 dev eth0`).join("; "),
]);

// The cluster resolves the five names to the stand-in.
const dns = (args: string[], input?: string) =>
  run(["kubectl", "--context", profile, "--namespace", "kube-system", ...args], input);
const corefile: string = JSON.parse(dns(["get", "configmap", "coredns", "-o", "json"])).data
  .Corefile;
const others = corefile
  .split("\n")
  .filter((line) => !HOSTS.some((host) => line.endsWith(` ${host}`)))
  .join("\n");
const entries = addresses.map(({ host, address }) => `\n       ${address} ${host}`).join("");
const Corefile = /^ *hosts \{/m.test(others)
  ? others.replace(/^ *hosts \{/m, (line) => line + entries)
  : others.replace(
      /^ *forward /m,
      (line) => `    hosts {${entries}\n       fallthrough\n    }\n${line}`
    );
dns(
  ["patch", "configmap", "coredns", "--type=merge", "--patch-file=/dev/stdin"],
  JSON.stringify({ data: { Corefile } })
);
dns(["rollout", "restart", "deployment/coredns"]);
dns(["rollout", "status", "deployment/coredns", "--timeout=120s"]);

// The chart's own objects for the Reviewer.
const args = {
  ...{ profile: NAMESPACE, namespace: NAMESPACE, mode: "prepare" },
  ...{ "db-image": "unused:db", "ops-image": "unused:ops", "reviewer-image": image },
};
const { items } = migration(Object.entries(args).flatMap(([key, value]) => [`--${key}`, value]));
const wanted = items.filter(
  ({ kind, metadata: { name } }) =>
    ["Namespace", "ServiceAccount"].includes(kind) ||
    /^(reviewer(-egress|-state|-claude)?|handoff-default-deny|db-in)$/.test(name) ||
    (kind === "Service" && name === "postgres")
);
const deployment = wanted.find((item) => item.kind === "Deployment");
if (!deployment) throw Error("The chart has no Reviewer");
deployment.spec.replicas = 0;

const tls = {
  "ca.crt": await pem("ca.crt"),
  "tls.crt": await pem("tls.crt"),
  "tls.key": await pem("tls.key"),
};
const pod = (name: string, spec: object) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name, labels: { app: name } },
  spec: { automountServiceAccountToken: false, ...spec },
});
const grant = JSON.stringify({
  ...{ clientId: "made-up", hostId: "made-up", accessToken: "made-up", refreshToken: "made-up" },
  ...{ scope: "openid chatgpt.tokens.use.direct", expiresAtMs: Date.now() + 86_400_000 },
});
// A run starts empty, but takes away only what an earlier run made.
const OWN = "minsky.dev/reviewer-rehearsal";
const existing = kubectl(["get", "namespace", NAMESPACE, "--ignore-not-found", "-o", "json"]);
if (existing) {
  if (!JSON.parse(existing).metadata.labels?.[OWN])
    throw Error(`${profile} already has a namespace ${NAMESPACE} that is not from a rehearsal`);
  kubectl(["delete", "namespace", NAMESPACE, "--wait=true", "--timeout=420s"]);
}
const namespace = wanted.find(({ kind }) => kind === "Namespace");
namespace.metadata.labels = { ...namespace.metadata.labels, [OWN]: "true" };
apply(
  ...wanted,
  secret("reviewer-db-tls", tls),
  secret("migrate-db-tls", tls),
  secret("migrate-env", { MINSKY_PERSISTENCE_POSTGRES_URL: databaseUrl.href }),
  secret("reviewer-env", {})
);
apply(
  pod("postgres", {
    securityContext: { runAsUser: 999, runAsGroup: 999, fsGroup: 999 },
    volumes: [
      { name: "data", emptyDir: {} },
      { name: "tls", secret: { secretName: "reviewer-db-tls", defaultMode: 0o440 } },
    ],
    containers: [
      {
        name: "postgres",
        image: "postgres:17",
        imagePullPolicy: "Never",
        args: ["ssl=on", "ssl_cert_file=/tls/tls.crt", "ssl_key_file=/tls/tls.key"].flatMap(
          (option) => ["-c", option]
        ),
        env: [
          { name: "POSTGRES_PASSWORD", value: "made-up" },
          { name: "POSTGRES_DB", value: "minsky" },
          { name: "PGDATA", value: "/data/pg" },
        ],
        volumeMounts: [
          { name: "data", mountPath: "/data" },
          { name: "tls", mountPath: "/tls" },
        ],
        readinessProbe: { exec: { command: ["pg_isready", "-h", "127.0.0.1"] } },
      },
    ],
  }),
  // ChatGPT's sign-in, which a person makes on the real claim.
  pod("grant", {
    restartPolicy: "Never",
    securityContext: { runAsUser: 10001, runAsGroup: 10001 },
    volumes: [{ name: "state", persistentVolumeClaim: { claimName: "reviewer-state" } }],
    containers: [
      {
        name: "grant",
        image,
        imagePullPolicy: "Never",
        command: [
          "sh",
          "-ec",
          'umask 077; mkdir -p /state/minsky; printf %s "$0" > /state/minsky/reviewer-siwc.json',
          grant,
        ],
        volumeMounts: [{ name: "state", mountPath: "/state" }],
      },
    ],
  })
);
kubectl(["wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/grant", "--timeout=180s"]);
kubectl(["wait", "--for=condition=Ready", "pod/postgres", "--timeout=180s"]);
apply(...migrationStep("reviewer", deployment).items);
kubectl(["wait", "--for=condition=Complete", "job", "--all", "--timeout=180s"]);
kubectl(["scale", "deployment/reviewer", "--replicas=1"]);

const logs = () => kubectl(["logs", "deployment/reviewer", "--tail=-1"]);
const seen: string[] = [];
const via = (head: string) => /via `(\w+)/.exec(head)?.[1];

// 1. Without Claude's token: ChatGPT reviews, and one message says what is missing.
world({ prs: { 1: "claude", 2: "chatgpt" }, chatgpt: "ok" });
signIn();
announce(1, 2);
for (const pr of [1, 2])
  check(`without a token, ChatGPT reviews ${pr}`, via((await reviewOf(pr)).head) === "openai");
const notice = logs()
  .split("\n")
  .filter((line) => line.includes("claude_sign_in"));
check("one message names the missing token", notice.length === 1, notice[0]?.slice(0, 400));
seen.push(logs());

// 2. With the token: the other plan's model reviews, and Claude steps in for a used-up plan.
world({ prs: { 3: "chatgpt" } });
signIn(TOKEN);
announce(3);
check("Claude reviews what ChatGPT wrote", via((await reviewOf(3)).head) === "anthropic");
world({ prs: { 4: "claude" }, chatgpt: "used up" });
announce(4);
const fallback = (await reviewOf(4)).head;
check(
  "a used-up ChatGPT plan: Claude reviews and says so",
  via(fallback) === "anthropic" && fallback.includes("the openai plan had no usage left"),
  fallback.split("\n").at(-1)
);
const calls = world().claude;
const model = "claude-opus-5-6";
check(
  `the reviews ran on ${model}, by the posted review and by what reached Claude`,
  [...world().reviews.filter(({ pr }) => pr === 3 || pr === 4)].every(({ head }) =>
    head.includes(`\`anthropic:${model}\``)
  ) && calls.every((call) => call.model === model),
  JSON.stringify([...new Set(calls.map((call) => call.model))])
);
check(
  "Claude was asked with the token and never with an API key",
  calls.length > 0 && calls.every(({ apiKey, signedIn }) => signedIn && !apiKey)
);

// 3. Six reviews at once: what they need, and whether the token shows up anywhere.
world({
  prs: Object.fromEntries([11, 12, 13, 14, 15, 16].map((pr) => [pr, "claude"])),
  claudeMs: 15_000,
});
announce(11, 12, 13, 14, 15, 16);
const running = await until("six claude programs", () => {
  const list = inPod("ps", "-eo", "args");
  return list.split("\n").filter((line) => /(^|\/)claude -p/.test(line)).length >= 6 && list;
});
check("the token is in no process argument", !running.includes(TOKEN));
for (const pr of [11, 12, 13, 14, 15, 16]) await reviewOf(pr);
const peak = Number(inPod("cat", "/sys/fs/cgroup/memory.peak")) / 1024 ** 2;
const limit = kubectl([
  "get",
  "deployment/reviewer",
  "-o",
  "jsonpath={.spec.template.spec.containers[0].resources.limits.memory}",
]);
say(`       six reviews at once needed at most ${Math.round(peak)} MiB, the limit is ${limit}`);
const written = inPod(
  "sh",
  "-c",
  `grep -rlF '${TOKEN}' /tmp /state /app/services 2>/dev/null || true`
);
check("the token is in no file of the pod", written === "", written);
seen.push(logs());

// 4. A pull request whose message never came is found after a restart.
world({ prs: { 21: "claude" }, claudeMs: 0 });
kubectl(["delete", "pod", "--selector=app=reviewer", "--wait=true"]);
kubectl(["rollout", "status", "deployment/reviewer", "--timeout=300s"]);
check("a missed review is made up after a restart", Boolean(await reviewOf(21)));
seen.push(logs());

// 5. A new version comes in while Claude is reviewing. The same image under a second name.
const next = image.replace(/:.*/, ":next");
const inNode = ["minikube", "--profile", profile, "ssh", "--", "sudo", "ctr", "--namespace=k8s.io"];
const named = (tag: string) => `docker.io/library/${tag}`;
run([...inNode, "images", "tag", "--force", named(image), named(next)]);
const asked = world({ prs: { 41: "claude" }, claudeMs: 45_000 }).claude.length;
announce(41);
await until("the review of 41 to start", () => world().claude.length > asked);
const deployed = run([
  ...["bun", `${import.meta.dir}/deploy.ts`, "--home", home, "--profile", profile],
  ...["--service", "reviewer", "--image", named(next), "--execute"],
]);
say(deployed.trim().replace(/^/gm, "       "));
const after = world().reviews.filter(({ pr }) => pr === 41);
check(
  "a deploy lets the running Claude review finish, once",
  after.length === 1 && via(after[0]?.head ?? "") === "anthropic",
  `${after.length} posted`
);
const runs = kubectl([
  ...["get", "deployment/reviewer", "-o"],
  "jsonpath={.spec.template.spec.containers[0].image} {.status.readyReplicas}",
]);
check("the new version runs", runs === `${named(next)} 1`, runs);
world({ claudeMs: 0 });
seen.push(logs());

// 6. A refused token.
world({ prs: { 31: "chatgpt" }, chatgpt: "ok" });
signIn(REVOKED);
announce(31);
const refused = (await reviewOf(31)).head;
check(
  "a refused token: ChatGPT reviews and says so",
  via(refused) === "openai" && refused.includes("the anthropic sign-in was not accepted"),
  refused.split("\n").at(-1)
);
check("the log says how to sign in again", logs().includes("claude setup-token"));
seen.push(logs());
check("no token is in any log", !seen.some((log) => log.includes(TOKEN) || log.includes(REVOKED)));

// 7. The network rules and the image.
const reach = `const go = (url, options) => fetch(url, { signal: AbortSignal.timeout(5000), ...options })
  .then((r) => "answered " + r.status, () => "refused");
  console.log(JSON.stringify([await go("https://api.anthropic.com/"),
    await go("https://${addresses[0]?.address}/", { headers: { host: "example.com" }, tls: { serverName: "example.com" } }),
    await go("https://example.com/")]));`;
const [allowed, ...denied]: string[] = JSON.parse(inPod("bun", "-e", reach));
check(
  "only the named hosts can be reached",
  allowed !== "refused" && denied.every((r) => r === "refused"),
  [allowed, ...denied]
);
const layers = run(["docker", "history", "--no-trunc", "--format={{.CreatedBy}}", image]);
const config = run(["docker", "inspect", "--format={{json .Config}}", image]);
check("the image carries no sign-in", !/OAUTH_TOKEN|made-up/.test(layers + config));

// 8. An API key beside the sign-ins: the Reviewer does not start.
const withKey = Bun.spawnSync([
  ...["docker", "run", "--rm", "--network=none", "--memory=512m"],
  ...Object.entries({
    REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
    XDG_CONFIG_HOME: "/state",
    REVIEWER_PROVIDER: "openai",
    REVIEWER_OPENAI_AUTH: "subscription",
    REVIEWER_ROUTE_BY_AUTHOR: "true",
    REVIEWER_ANTHROPIC_AUTH: "subscription",
    ANTHROPIC_API_KEY: "made-up",
  }).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
  image,
]);
check(
  "with an API key the Reviewer does not start",
  withKey.exitCode !== 0 && withKey.stderr.includes("Invalid exclusive Reviewer subscription"),
  `exit ${withKey.exitCode}`
);

say(failed ? `${failed} failed` : "All passed");
process.exit(failed ? 1 : 0);
