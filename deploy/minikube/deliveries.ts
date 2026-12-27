/**
 * Finds the webhooks GitHub could not hand over while the Reviewer moved, and asks GitHub to
 * send them again. GitHub records every attempt, and never repeats a failed one by itself.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = "https://api.github.com";
const REQUEST_MS = 15_000;
/** GitHub waits 10 seconds for an answer. */
const TIMED_OUT_SECONDS = 9;
/** No connection, nobody behind the address, and a Reviewer that takes nothing new. */
const NOT_TAKEN = [0, 502, 503];
const CHECK_AGAIN_MS = 5000;
const CHECKS = 24;

/** One attempt. All attempts at the same webhook share the `guid`. */
export interface Delivery {
  id: number;
  guid: string;
  delivered_at: string;
  duration: number;
  status: string;
  status_code: number;
  event: string;
  action: string | null;
}
export interface GitHub {
  attempts(since: Date): Promise<Delivery[]>;
  sendAgain(id: number): Promise<void>;
}

const arrived = ({ status_code }: Delivery) => status_code >= 200 && status_code < 300;

/** The latest attempt at each webhook that no attempt has delivered, oldest first. */
export function undelivered(attempts: Delivery[]): Delivery[] {
  const latest = new Map<string, Delivery>();
  const done = new Set(attempts.filter(arrived).map(({ guid }) => guid));
  for (const attempt of attempts) {
    const known = latest.get(attempt.guid);
    if (!known || Date.parse(known.delivered_at) < Date.parse(attempt.delivered_at))
      latest.set(attempt.guid, attempt);
  }
  return [...latest.values()]
    .filter(({ guid }) => !done.has(guid))
    .sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at));
}

/**
 * A Reviewer may have taken it although GitHub got no success. Sending it again could review
 * twice. A Reviewer that dies while it answers also shows as 502. That is rare and accepted.
 */
const mayHaveArrived = ({ status_code, duration }: Delivery) =>
  duration >= TIMED_OUT_SECONDS || !NOT_TAKEN.includes(status_code);

const line = ({ delivered_at, event, action, status, status_code, guid }: Delivery) =>
  `${delivered_at}  ${event}${action ? `.${action}` : ""}  ${status_code} ${status}  ${guid}`;

/** Returns whether every webhook since then has arrived. */
export async function recover(
  github: GitHub,
  since: Date,
  execute: boolean,
  say: (line: string) => void,
  sleep: (ms: number) => Promise<void> = Bun.sleep
): Promise<boolean> {
  const attempts = await github.attempts(since);
  const open = undelivered(attempts);
  if (!open.length) {
    say(`No webhook is missing since ${since.toISOString()}.`);
    return true;
  }
  // One uncertain attempt is enough, also when somebody repeated it by hand afterwards.
  const uncertain = new Set(attempts.filter(mayHaveArrived).map(({ guid }) => guid));
  const unsure = open.filter(({ guid }) => uncertain.has(guid));
  const missed = open.filter(({ guid }) => !uncertain.has(guid));
  for (const attempt of missed) say(`  missed         ${line(attempt)}`);
  for (const attempt of unsure) say(`  may have come  ${line(attempt)}`);
  if (unsure.length)
    say("Look at the pull requests of those that may have come. They are not sent again.");
  if (!execute || !missed.length) return false;

  for (const { id } of missed) await github.sendAgain(id);
  const wanted = new Set(missed.map(({ guid }) => guid));
  let left = missed;
  for (let check = 0; left.length && check < CHECKS; check++) {
    await sleep(CHECK_AGAIN_MS);
    left = undelivered(await github.attempts(since)).filter(({ guid }) => wanted.has(guid));
  }
  say(`Sent again: ${missed.length}. Arrived: ${missed.length - left.length}.`);
  for (const attempt of left) say(`  still missing  ${line(attempt)}`);
  return !left.length && !unsure.length;
}

export interface App {
  id: string;
  key: string;
}

/** The Reviewer's GitHub App, from the environment or from the files the Mac Reviewer uses. */
export function reviewerApp(env: Record<string, string | undefined>, home: string): App {
  const folder = `${env.XDG_CONFIG_HOME || `${home}/.config`}/minsky`;
  const id =
    env.MINSKY_REVIEWER_APP_ID ||
    JSON.parse(readFileSync(`${folder}/minsky-reviewer.json`, "utf8")).appId;
  const file = env.MINSKY_REVIEWER_PRIVATE_KEY_FILE || `${folder}/minsky-reviewer.pem`;
  return { id: String(id), key: readFileSync(file, "utf8") };
}

function token({ id, key }: App): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const text = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: id })}`;
  return `${text}.${createSign("RSA-SHA256").update(text).sign(key).toString("base64url")}`;
}

export function gitHub(app: () => App, api = API): GitHub {
  const ask = async (method: "GET" | "POST", url: string) => {
    // The token goes to the API only, never to an address that a response names.
    if (new URL(url).origin !== new URL(api).origin) throw Error("GitHub named another server.");
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token(app())}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) throw Error(`GitHub answered ${response.status} to ${method} ${url}`);
    return response;
  };
  const deliveries = `${api}/app/hook/deliveries`;
  return {
    async attempts(since) {
      const found: Delivery[] = [];
      let next: string | undefined = `${deliveries}?per_page=100`;
      while (next) {
        const response = await ask("GET", next);
        const page = (await response.json()) as Delivery[];
        const recent = page.filter(({ delivered_at }) => Date.parse(delivered_at) >= +since);
        found.push(...recent);
        // Newest first, so the first older one ends the search.
        next =
          recent.length === page.length
            ? response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
            : undefined;
      }
      return found;
    },
    async sendAgain(id) {
      await ask("POST", `${deliveries}/${id}/attempts`);
    },
  };
}
