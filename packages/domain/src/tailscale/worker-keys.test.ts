import { describe, expect, test } from "bun:test";

import { redact } from "../../../../src/utils/redaction";
import {
  createWorkerKey,
  deleteWorkerKey,
  type FetchLike,
  storedClientSecret,
  WorkerKeyError,
} from "./worker-keys";

const CLIENT_SECRET = "tskey-client-kClientCNTRL-InventedClientSecret";
const ACCESS_TOKEN = "tskey-api-kAccessCNTRL-InventedAccessToken";
const AUTH_KEY = "tskey-auth-kWorkerCNTRL-InventedWorkerKey";
const SECRETS = [CLIENT_SECRET, ACCESS_TOKEN, AUTH_KEY];
const TAG = "tag:made-up-worker";
const KEY_ID = "kWorkerCNTRL";
const EXPIRES = "2026-01-01T00:15:00.000Z";
const TOKEN_CALL = "POST https://api.tailscale.com/api/v2/oauth/token";
const CREATE_CALL = "POST https://api.tailscale.com/api/v2/tailnet/-/keys";
const DELETE_CALL = `DELETE https://api.tailscale.com/api/v2/tailnet/-/keys/${KEY_ID}`;

const RIGHTS = { reusable: false, ephemeral: true, preauthorized: true, tags: [TAG] };

function keyReply(change: { rights?: Record<string, unknown>; [field: string]: unknown } = {}) {
  const { rights, ...fields } = change;
  return {
    id: KEY_ID,
    key: AUTH_KEY,
    created: "2026-01-01T00:00:00Z",
    expires: "2026-01-01T00:15:00Z",
    capabilities: { devices: { create: { ...RIGHTS, ...rights } } },
    ...fields,
  };
}

/** Tailscale's API in memory. A reply may throw, as the network does. */
function tailscale(replies: Record<string, () => Response> = {}) {
  const requests: { call: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = `${init.method} ${url}`;
    requests.push({ call, init });
    const defaults: Record<string, () => Response> = {
      [TOKEN_CALL]: () => Response.json({ access_token: ACCESS_TOKEN, scope: "auth_keys" }),
      [CREATE_CALL]: () => Response.json(keyReply()),
      [DELETE_CALL]: () => new Response(null, { status: 200 }),
    };
    const reply = replies[call] ?? defaults[call];
    if (!reply) throw new Error(`unexpected call ${call}`);
    return reply();
  };
  return { fetch, requests, calls: () => requests.map(({ call }) => call) };
}

/** The error of a call that must fail, after checking that it holds no secret anywhere. */
async function failure(action: Promise<unknown>): Promise<WorkerKeyError> {
  const error = await action.then(
    () => null,
    (reason: unknown) => reason
  );
  if (!(error instanceof WorkerKeyError)) throw new Error("expected a WorkerKeyError");
  const text = `${error.message} ${error.stack} ${String(error.cause)} ${JSON.stringify(error)}`;
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return error;
}

const input = { clientSecret: CLIENT_SECRET, tag: TAG };
const status = (code: number) => () => new Response(SECRETS.join(" "), { status: code });
const broken = () => {
  throw new Error(`could not send ${SECRETS.join(" ")}`);
};

describe("createWorkerKey", () => {
  test("orders a single-use, ephemeral, pre-approved key with the tag and 15 minutes", async () => {
    const api = tailscale();

    const key = await createWorkerKey(input, api.fetch);

    expect(key).toEqual({ id: KEY_ID, authKey: AUTH_KEY, expiresAt: EXPIRES });
    expect(api.calls()).toEqual([TOKEN_CALL, CREATE_CALL]);
    const ordered = JSON.parse(String(api.requests[1]?.init.body));
    expect(ordered.capabilities.devices.create).toEqual(RIGHTS);
    expect(ordered.expirySeconds).toBe(900);
  });

  test("sends the client secret only for the token, and follows no redirect", async () => {
    const api = tailscale();

    await createWorkerKey(input, api.fetch);

    const [token, create] = api.requests;
    expect(new URLSearchParams(String(token?.init.body)).get("client_secret")).toBe(CLIENT_SECRET);
    expect(JSON.stringify(create?.init)).not.toContain(CLIENT_SECRET);
    expect(api.requests.map(({ init }) => init.redirect)).toEqual(["error", "error"]);
    expect(api.calls().join(" ")).not.toContain("tskey");
  });

  test("the returned key is hidden by redact", async () => {
    const key = await createWorkerKey(input, tailscale().fetch);

    expect(JSON.stringify(redact(key))).not.toContain(AUTH_KEY);
  });

  test("accepts a reply that leaves out the flag that is off", async () => {
    const reply = () => Response.json(keyReply({ rights: { reusable: undefined } }));

    expect((await createWorkerKey(input, tailscale({ [CREATE_CALL]: reply }).fetch)).id).toBe(
      KEY_ID
    );
  });

  test.each([
    ["a longer expiry", { expires: "2026-01-01T00:16:00Z" }],
    ["no expiry", { expires: undefined }],
    ["no time of creation", { created: undefined }],
    ["an expiry before its creation", { expires: "2025-12-31T00:00:00Z" }],
    ["more than one use", { rights: { reusable: true } }],
    ["no ephemeral flag", { rights: { ephemeral: undefined } }],
    ["no pre-approved flag", { rights: { preauthorized: undefined } }],
    ["another tag", { rights: { tags: ["tag:other"] } }],
    ["a second tag", { rights: { tags: [TAG, "tag:other"] } }],
    ["no tag", { rights: { tags: undefined } }],
    ["no capabilities", { capabilities: undefined }],
    ["another kind of key", { key: ACCESS_TOKEN }],
  ])("a key with %s is refused and deleted", async (_name, change) => {
    const api = tailscale({ [CREATE_CALL]: () => Response.json(keyReply(change)) });

    const error = await failure(createWorkerKey(input, api.fetch));

    expect(error.step).toBe("check");
    expect(error.leftover).toBeUndefined();
    expect(api.calls()).toEqual([TOKEN_CALL, CREATE_CALL, DELETE_CALL]);
  });

  test("a refused key that cannot be deleted is reported with its id and expiry", async () => {
    const api = tailscale({
      [CREATE_CALL]: () => Response.json(keyReply({ rights: { reusable: true } })),
      [DELETE_CALL]: status(500),
    });

    const error = await failure(createWorkerKey(input, api.fetch));

    expect(error.leftover).toEqual({ id: KEY_ID, expiresAt: EXPIRES });
    expect(error.message).toContain(KEY_ID);
    expect(error.message).toContain(EXPIRES);
  });

  test("a reply that names the key itself as its id is refused without repeating it", async () => {
    const api = tailscale({ [CREATE_CALL]: () => Response.json(keyReply({ id: AUTH_KEY })) });

    expect((await failure(createWorkerKey(input, api.fetch))).step).toBe("check");
  });

  test.each([
    ["token", TOKEN_CALL, "a refusal", status(401)],
    ["token", TOKEN_CALL, "a network error", broken],
    ["token", TOKEN_CALL, "a reply without a token", () => Response.json({ error: CLIENT_SECRET })],
    ["create", CREATE_CALL, "a refusal", status(403)],
    ["create", CREATE_CALL, "a network error", broken],
    ["create", CREATE_CALL, "a reply that is no JSON", status(200)],
  ])("step %s (%s) names itself after %s", async (step, call, _name, reply) => {
    const api = tailscale({ [call]: reply });

    expect((await failure(createWorkerKey(input, api.fetch))).step).toBe(step as never);
    expect(api.calls().at(-1)).toBe(call);
  });
});

describe("the advice fits the cause", () => {
  const SECRET_ADVICE = "credentials recheck";
  const RIGHTS_ADVICE = "auth_keys scope";
  const LATER = "try again later";

  async function failed(call: string, reply: () => Response) {
    const api = tailscale({ [call]: reply });
    return { error: await failure(createWorkerKey(input, api.fetch)), calls: api.calls() };
  }

  test.each([
    ["HTTP 500", status(500)],
    ["HTTP 503", status(503)],
    ["HTTP 408", status(408)],
    ["a network error", broken],
    ["an unreadable reply", status(200)],
  ])("after %s a key may exist: it says where to look and does not retry", async (_name, reply) => {
    const { error, calls } = await failed(CREATE_CALL, reply);

    expect(error.step).toBe("create");
    expect(error.keyMayExist).toBe(true);
    expect(error.message).toContain("may exist");
    expect(error.message).toContain('"Minsky cloud worker"');
    expect(error.message).not.toContain(RIGHTS_ADVICE);
    expect(calls).toEqual([TOKEN_CALL, CREATE_CALL]);
  });

  test.each([
    [400, RIGHTS_ADVICE],
    [403, RIGHTS_ADVICE],
    [429, LATER],
  ])("a creation refused with HTTP %d made no key", async (code, advice) => {
    const { error } = await failed(CREATE_CALL, status(code));

    expect(error.keyMayExist).toBe(false);
    expect(error.message).toContain(advice);
  });

  test.each([
    ["HTTP 401", status(401), SECRET_ADVICE, LATER],
    ["HTTP 429", status(429), LATER, SECRET_ADVICE],
    ["HTTP 500", status(500), LATER, SECRET_ADVICE],
    ["a network error", broken, LATER, SECRET_ADVICE],
  ])("no access token after %s", async (_name, reply, advice, wrongAdvice) => {
    const { error } = await failed(TOKEN_CALL, reply);

    expect(error.message).toContain(advice);
    expect(error.message).not.toContain(wrongAdvice);
    expect(error.keyMayExist).toBe(false);
  });

  test("a created key without a usable id may still exist", async () => {
    const { error } = await failed(CREATE_CALL, () => Response.json(keyReply({ id: undefined })));

    expect(error.keyMayExist).toBe(true);
  });
});

describe("deleteWorkerKey", () => {
  const unused = { clientSecret: CLIENT_SECRET, key: { id: KEY_ID, expiresAt: EXPIRES } };

  test.each([200, 404])("status %d means that the key is gone", async (code) => {
    const api = tailscale({ [DELETE_CALL]: status(code) });

    await deleteWorkerKey(unused, api.fetch);

    expect(api.calls()).toEqual([TOKEN_CALL, DELETE_CALL]);
  });

  test.each([
    ["the deletion is refused", { [DELETE_CALL]: status(500) }, "HTTP 500"],
    ["the network fails", { [DELETE_CALL]: broken }, "the request failed"],
    ["there is no access token", { [TOKEN_CALL]: status(401) }, "HTTP 401"],
  ])("reports the id, expiry and cause when %s", async (_name, replies, cause) => {
    const error = await failure(deleteWorkerKey(unused, tailscale(replies).fetch));

    expect(error.step).toBe("delete");
    expect(error.leftover).toEqual(unused.key);
    expect(error.message).toContain(cause);
    expect(error.message).toContain(KEY_ID);
    expect(error.message).toContain(EXPIRES);
  });
});

describe("storedClientSecret", () => {
  test("reads the setting, and names the step when there is none", () => {
    const tailscaleConfig = { oauthClientSecret: CLIENT_SECRET };

    expect(storedClientSecret({ tailscale: tailscaleConfig })).toBe(CLIENT_SECRET);
    expect(() => storedClientSecret({})).toThrow(WorkerKeyError);
  });
});
