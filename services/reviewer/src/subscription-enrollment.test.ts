import { EventEmitter } from "node:events";
import { requireGrant, recoverPending, publishEnrollment } from "./subscription-owner";
import {
  createFileTokenStore,
  createSubscriptionTokenSource,
  type SubscriptionTokenState,
} from "./openai-subscription-auth";
import {
  type EnrollmentFailure,
  SubscriptionAuthorizationError,
} from "./subscription-authorization";
import { expect, test } from "bun:test";
import {
  revokeStoredGrant,
  enrollmentHandler,
  stopEnrollmentServer,
  withEnrollmentSignals,
} from "./subscription-enrollment";

const origin = "http://127.0.0.1:1455";
const callback = "/auth/callback?state=pending&code=one";
const grant = {
  hostId: "fixture",
  clientId: "issued",
  refreshToken: "renew",
  accessToken: "use",
  scope: "chatgpt.tokens.use.direct",
  expiresAtMs: 100,
};
function fixture(fail?: "subject" | "exchange" | "write" | "revoke", signal?: AbortSignal) {
  const events: string[] = [];
  const reports: EnrollmentFailure[] = [];
  const handler = enrollmentHandler({
    signal,
    state: "pending",
    url: "https://auth.openai.com/example",
    exchange: async () => {
      events.push("exchange");
      if (fail === "subject")
        throw new SubscriptionAuthorizationError("id_token", "subject", "unconfirmed");
      if (fail === "exchange") throw Error("sensitive");
      return grant;
    },
    save: () => {
      events.push("save");
      if (fail) throw Error("sensitive");
    },
    revoke: async () => {
      events.push("revoke");
      if (fail === "revoke") throw Error("sensitive");
    },
    finish: (status, failure) => {
      events.push(status);
      if (failure) reports.push(failure);
    },
  });
  const send = (path: string) => handler(new Request(new URL(path, origin).href));
  return { events, send, reports };
}
test("invalid hosts and callback state leave the login attempt available", async () => {
  const { events, send } = fixture();
  for (const path of [
    "/auth/callback?state=wrong",
    `${callback}&state=pending`,
    "http://localhost:1455/login",
  ]) {
    expect((await send(path)).status).toBe(400);
  }
  expect(events).toEqual([]);
  const login = await send("/login");
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("https://auth.openai.com/example");
});
test("only one concurrent callback can spend a code and store the grant", async () => {
  const { events, send } = fixture();
  const first = send(callback);
  expect((await send(callback)).status).toBe(400);
  expect((await first).status).toBe(200);
  expect(events).toEqual(["exchange", "save", "enrolled"]);
});
for (const fail of ["exchange", "write", "revoke"] as const) {
  test(`fails safely on ${fail}`, async () => {
    const { events, send } = fixture(fail);
    const response = await send(callback);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("sensitive");
    expect(events).toEqual(
      fail === "exchange"
        ? ["exchange", "failed"]
        : ["exchange", "save", "revoke", fail === "write" ? "revoked" : "revocation-unconfirmed"]
    );
    expect((await send(callback)).status).toBe(400);
  });
}

for (const [failure, stage, cleanup] of [
  ["exchange", "unknown", "not_attempted"],
  ["subject", "subject", "unconfirmed"],
  ["write", "storage_publish", "confirmed"],
  ["revoke", "storage_publish", "unconfirmed"],
] as const) {
  test(`reports ${failure} only to the operator, once`, async () => {
    const { reports, send } = fixture(failure);
    const result = await send(callback);
    expect(result.status).toBe(400);
    expect(await result.text()).toBe("Invalid or expired sign-in");
    await send(callback);
    expect(reports).toEqual([{ stage, cleanup }]);
  });
}

test("closing enrollment denies new callbacks and lets an accepted exchange settle", async () => {
  const stop = new AbortController();
  const idle = fixture(undefined, stop.signal);
  const active = fixture(undefined, stop.signal);
  const pending = active.send(callback);
  stop.abort();
  expect((await idle.send(callback)).status).toBe(400);
  expect((await idle.send("/login")).status).toBe(400);
  expect(idle.events).toEqual(["failed"]);
  expect(idle.reports).toEqual([{ stage: "cancelled", cleanup: "not_attempted" }]);
  expect((await pending).status).toBe(200);
  expect(active.events).toEqual(["exchange", "save", "enrolled"]);
});

test("a spent token's 200 cannot mask a rejected live rotation", async () => {
  let stored: SubscriptionTokenState = { ...grant };
  const store = {
    exclusivePlan: true,
    read: () => stored,
    write: (state: SubscriptionTokenState) => {
      stored = state;
    },
    quarantine: (state: SubscriptionTokenState) => {
      stored = state;
    },
  };
  const source = createSubscriptionTokenSource(
    store,
    async () =>
      Response.json({
        access_token: "downgraded",
        scope: "openid",
        refresh_token: "replacement",
        expires_in: 3600,
      }),
    () => 1000
  );
  await expect(source.getAccessToken()).rejects.toThrow(/renewal/);
  expect(stored.accessToken).toBeUndefined();
  await expect(source.forceRefresh()).rejects.toThrow();
  const calls: string[] = [];
  let removed = false;
  let live = true;
  const revoke = async (state: SubscriptionTokenState) => {
    calls.push(String(state.refreshToken));
    if (state.refreshToken === "replacement") live = false;
  };
  await expect(
    revokeStoredGrant(
      stored,
      async () => {
        throw Error("offline");
      },
      () => {
        removed = true;
      },
      store.quarantine
    )
  ).rejects.toThrow("offline");
  expect(removed).toBe(false);
  await revokeStoredGrant(
    stored,
    revoke,
    () => {
      removed = true;
    },
    store.quarantine
  );
  expect(live).toBe(false);
  expect(calls).toEqual(["replacement", "renew"]);
  expect(removed).toBe(true);
});

test("a scope downgrade without a replacement disables even a fresh cached grant across restart", async () => {
  let stored: SubscriptionTokenState = { ...grant, expiresAtMs: 900000 };
  const save = (state: SubscriptionTokenState) => {
    stored = state;
  };
  const store = { read: () => stored, write: save, quarantine: save, exclusivePlan: true };
  let calls = 0;
  const request = async () => {
    calls++;
    return Response.json({
      access_token: "other",
      expires_in: 3600,
      ...(calls === 1 ? { scope: "openid" } : {}),
    });
  };
  const first = createSubscriptionTokenSource(store, request, () => 1);
  await expect(first.forceRefresh()).rejects.toThrow(/renewal/);
  await expect(first.getAccessToken()).rejects.toThrow();
  const next = createSubscriptionTokenSource(store, request, () => 1_000_000);
  await expect(next.getAccessToken()).rejects.toThrow();
  await expect(next.forceRefresh()).rejects.toThrow();
  expect(calls).toBe(1);
  const retired: string[] = [];
  await revokeStoredGrant(
    stored,
    async (state) => {
      retired.push(String(state.refreshToken));
    },
    () => {
      retired.push("removed");
    },
    save
  );
  expect(retired).toEqual(["renew", "removed"]);
});

test("quarantine I/O failure latches the live source and leaves an offline recovery marker", async () => {
  let pending = false;
  let requests = 0;
  const store = {
    read: () => ({ ...grant, expiresAtMs: 900000 }),
    write: () => {
      throw Error("unexpected valid grant");
    },
    exclusivePlan: true,
    beginRenewal: () => {
      pending = true;
    },
    finishRenewal: () => {
      pending = false;
    },
    quarantine: () => {
      throw Error("disk full");
    },
  };
  const source = createSubscriptionTokenSource(
    store,
    async () => {
      requests++;
      return Response.json({ access_token: "downgraded", scope: "openid", expires_in: 3600 });
    },
    () => 1
  );
  await expect(source.forceRefresh()).rejects.toThrow();
  await expect(source.getAccessToken()).rejects.toThrow(/offline recovery/);
  await expect(source.forceRefresh()).rejects.toThrow(/offline recovery/);
  expect(requests).toBe(1);
  expect(pending).toBe(true);
});

test("failure to arm recovery prevents spending a refresh token", async () => {
  let spent = false;
  const source = createSubscriptionTokenSource(
    {
      read: () => grant,
      write: () => {
        throw Error("unexpected write");
      },
      exclusivePlan: true,
      beginRenewal: () => {
        throw Error("disk full");
      },
    },
    async () => {
      spent = true;
      return Response.json({});
    },
    () => 1000
  );
  await expect(source.getAccessToken()).rejects.toThrow();
  expect(spent).toBe(false);
});

test("an accepted renewal disarms the recovery marker only after publication", async () => {
  const actions: string[] = [];
  const source = createSubscriptionTokenSource(
    {
      read: () => grant,
      write: () => {
        actions.push("publish");
      },
      exclusivePlan: true,
      beginRenewal: () => {
        actions.push("arm");
      },
      finishRenewal: () => {
        actions.push("disarm");
      },
    },
    async () => {
      actions.push("request");
      return Response.json({ access_token: "valid", expires_in: 3600 });
    },
    () => 1000
  );
  expect(await source.getAccessToken()).toBe("valid");
  expect(actions).toEqual(["arm", "request", "publish", "disarm"]);
});

test("an unreadable success keeps the owner fenced instead of revoking a possibly spent token", async () => {
  let armed = false;
  const actions: string[] = [];
  const source = createSubscriptionTokenSource(
    {
      read: () => grant,
      exclusivePlan: true,
      write: () => {
        actions.push("publish");
      },
      beginRenewal: () => {
        armed = true;
      },
      finishRenewal: () => {
        armed = false;
      },
      quarantine: () => {
        actions.push("revoke-old");
      },
    },
    async () => new Response('{"refresh_token":"cut-off'),
    () => 1000
  );
  await expect(source.forceRefresh()).rejects.toThrow(/renewal/);
  expect(armed).toBe(true);
  expect(actions).toEqual([]);
  await expect(source.getAccessToken()).rejects.toThrow(/offline recovery/);
});

test("successful remote revoke interrupted before unlink leaves a non-serving retry record", async () => {
  let file: SubscriptionTokenState | null = { ...grant };
  const calls: string[] = [];
  const stage = (next: SubscriptionTokenState) => {
    file = next;
  };
  const remote = async (next: SubscriptionTokenState) => {
    expect(() => requireGrant(file)).toThrow();
    expect(file?.accessToken).toBeUndefined();
    calls.push(String(next.refreshToken));
  };
  await expect(
    revokeStoredGrant(
      file,
      remote,
      () => {
        throw Error("interrupted");
      },
      stage
    )
  ).rejects.toThrow("interrupted");
  expect(() => requireGrant(file)).toThrow();
  await revokeStoredGrant(
    file,
    remote,
    () => {
      file = null;
    },
    stage
  );
  expect(calls).toEqual(["renew", "renew"]);
  expect(file).toBeNull();
});

test("failure to disable access blocks the first remote revoke", async () => {
  const calls: string[] = [];
  await expect(
    revokeStoredGrant(
      grant,
      async () => {
        calls.push("remote");
      },
      () => {
        calls.push("remove");
      },
      () => {
        throw Error("sync failed");
      }
    )
  ).rejects.toThrow("sync failed");
  expect(calls).toEqual([]);
});

test("failed enrollment cannot promote complete temp data after remote cleanup", async () => {
  const path = "/state/minsky/reviewer-siwc.json";
  const files = new Map<string, string>();
  let fenced = false;
  const store = createFileTokenStore(path, {
    mkdir: () => {},
    protect: () => {},
    write: (file, data) => {
      files.set(file, data);
    },
    publish: () => {
      throw Error("rename failed");
    },
  });
  const events: string[] = [];
  const handler = enrollmentHandler({
    state: "pending",
    url: origin,
    exchange: async () => grant,
    save: (state) =>
      publishEnrollment(state, {
        beginRenewal: () => {
          fenced = true;
        },
        write: store.write,
        commitEnrollment: () => {
          fenced = false;
        },
      }),
    revoke: async () => {
      events.push("remote");
    },
    finish: (result) => events.push(result),
  });
  expect((await handler(new Request(origin + callback))).status).toBe(400);
  expect(events).toEqual(["remote", "revoked"]);
  const pending = Array.from(files.keys());
  expect(pending).toHaveLength(1);
  const read = (file: string) => JSON.parse(files.get(file) ?? "null");
  expect(read(pending[0] ?? "")).toEqual(grant);
  expect(() =>
    recoverPending(
      pending,
      () => null,
      read,
      (file) => files.set(path, files.get(file) ?? ""),
      fenced
    )
  ).toThrow();
  expect(files.has(path)).toBe(false);
});

function shutdownFixture(graceful: Promise<void>) {
  const calls: string[] = [];
  const timers = new Map<number, () => void>();
  let next = 0;
  return {
    calls,
    timers,
    server: {
      stop: (force?: boolean) => {
        calls.push(`stop:${String(force)}`);
        return force ? Promise.resolve() : graceful;
      },
    },
    clock: (fn: () => void, ms: number) => {
      calls.push(`set:${ms}`);
      timers.set(++next, fn);
      const id = next;
      return () => {
        calls.push("clear");
        timers.delete(id);
      };
    },
  };
}

test("shutdown lets the response flush gracefully and clears its deadline", async () => {
  const f = shutdownFixture(Promise.resolve());
  await stopEnrollmentServer(f.server, f.clock);
  expect(f.calls).toEqual(["stop:false", "set:2000", "clear"]);
  expect(f.timers.size).toBe(0);
});

test("shutdown forces close only after a stalled graceful stop passes the deadline", async () => {
  const f = shutdownFixture(new Promise<void>(() => {}));
  const stopping = stopEnrollmentServer(f.server, f.clock);
  await Promise.resolve();
  expect(f.calls).toEqual(["stop:false", "set:2000"]);
  f.timers.get(1)?.();
  await stopping;
  expect(f.calls).toEqual(["stop:false", "set:2000", "clear", "stop:true"]);
});

test("an accepted exchange overlapping cancellation is not shut down until it settles", async () => {
  const stop = new AbortController();
  const release = Promise.withResolvers<SubscriptionTokenState>();
  const f = shutdownFixture(Promise.resolve());
  const events: string[] = [];
  const handler = enrollmentHandler({
    signal: stop.signal,
    state: "pending",
    url: origin,
    exchange: () => release.promise,
    save: () => {},
    revoke: async () => {},
    finish: (status) => {
      events.push(status);
      void stopEnrollmentServer(f.server, f.clock);
    },
  });
  const pending = handler(new Request(origin + callback));
  stop.abort();
  await Promise.resolve();
  expect(events).toEqual([]);
  expect(f.calls).toEqual([]);
  release.resolve(grant);
  expect((await pending).status).toBe(200);
  expect(events).toEqual(["enrolled"]);
  expect(f.calls[0]).toBe("stop:false");
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`keeps the first ${signal} handler until a failure response has drained`, async () => {
    const signals = new EventEmitter();
    const drain = Promise.withResolvers<void>();
    const f = shutdownFixture(drain.promise);
    const flushing = Promise.withResolvers<void>();
    const result = withEnrollmentSignals(signals, async (window) => {
      const failed = fixture("exchange", window.signal);
      expect((await failed.send(callback)).status).toBe(400);
      const stopping = stopEnrollmentServer(f.server, f.clock);
      flushing.resolve();
      await stopping;
      return failed.events;
    });
    await flushing.promise;
    expect(signals.emit(signal)).toBe(true);
    expect(f.calls).toEqual(["stop:false", "set:2000"]);
    drain.resolve();
    expect(await result).toEqual(["exchange", "failed"]);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });
}

import { createLinkApproval } from "./subscription-link";
const OPERATOR_EMAIL = "operator@example.test";
function linkTrial() {
  const abort = new AbortController();
  const published: string[] = [];
  const approval = createLinkApproval(
    abort.signal,
    () => "aabbccdd",
    () => "private-attempt",
    (code) => {
      published.push(code);
      return () => published.push("removed");
    }
  );
  const submit = (
    code = "aabbccdd",
    attempt = "private-attempt",
    workspace = "yes",
    from = origin,
    account = OPERATOR_EMAIL
  ) =>
    approval.submit(
      new Request(`${origin}/confirm`, {
        method: "POST",
        headers: { Origin: from },
        body: new URLSearchParams({ code, attempt, workspace, account }),
      })
    );
  return { approval, submit, abort, published };
}
test("link binds a single operator code to the verified browser attempt", async () => {
  const { approval, submit, published } = linkTrial();
  expect((await submit()).status).toBe(400);
  const done = approval.ask(OPERATOR_EMAIL);
  const page = await approval.page;
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  // no-referrer sends an opaque Origin for a browser form POST. Never forward
  // the callback path or query, and still reject opaque origins.
  expect(page.headers.get("Referrer-Policy")).toBe("origin");
  expect((await submit(undefined, undefined, undefined, "null")).status).toBe(400);
  const html = await page.text();
  expect(html).toContain('type="checkbox" name="workspace" value="yes" required');
  expect(html).not.toContain("aabbccdd");
  expect(html).toContain(OPERATOR_EMAIL);
  expect((await submit(undefined, "other")).status).toBe(400);
  expect((await submit(undefined, undefined, undefined, "https://other.invalid")).status).toBe(400);
  expect((await submit()).status).toBe(200);
  expect(await done).toBe(true);
  expect((await submit()).status).toBe(400);
  expect(published).toEqual(["aabbccdd", "removed"]);
});
test("confirmation page tells the operator which email, why a code, where it is and when to cancel", async () => {
  const { approval } = linkTrial();
  void approval.ask(OPERATOR_EMAIL);
  const html = await (await approval.page).text();
  expect(html).toContain("type the ChatGPT email you meant to use");
  expect(html).toContain("second local check");
  expect(html).toContain("private Terminal window");
  expect(html).toContain("Cancel</strong> if");
  expect(html).toContain('name="code" required');
  expect(html).not.toContain("aabbccdd");
});
for (const failure of ["wrong code", "wrong workspace", "cancelled"]) {
  test(`link denies ${failure} and retires the challenge`, async () => {
    const { approval, submit, abort, published } = linkTrial();
    const done = approval.ask(OPERATOR_EMAIL);
    if (failure === "cancelled") abort.abort();
    else
      await submit(
        failure === "wrong code" ? "stale" : "aabbccdd",
        undefined,
        failure === "wrong workspace" ? "no" : "yes"
      );
    expect(await done).toBe(false);
    expect((await submit()).status).toBe(400);
    expect(published).toEqual(["aabbccdd", "removed"]);
  });
}

test("only the admitted callback sees the confirmation page, publication waits for approval", async () => {
  const { approval, submit } = linkTrial();
  const events: string[] = [];
  const completed = Promise.withResolvers<void>();
  const handler = enrollmentHandler({
    state: "pending",
    url: origin,
    approval,
    exchange: async () => {
      if (!(await approval.ask(OPERATOR_EMAIL))) throw Error("denied");
      return grant;
    },
    save: () => events.push("saved"),
    revoke: async () => {},
    finish: (status) => {
      events.push(status);
      completed.resolve();
    },
  });
  const request = () => new Request(origin + callback);
  expect(await (await handler(request())).text()).toContain("Confirm account and workspace");
  expect((await handler(request())).status).toBe(400);
  expect(events).toEqual([]);
  expect((await submit()).status).toBe(200);
  await completed.promise;
  expect(events).toEqual(["saved", "enrolled"]);
});

test("a private challenge cannot approve another account even with the right code", async () => {
  const { approval, submit, published } = linkTrial();
  const done = approval.ask("another@example.test");
  expect((await submit()).status).toBe(400);
  expect(await done).toBe(false);
  expect(published).toEqual(["aabbccdd", "removed"]);
});

test("aborting while a verified first link finishes prevents publication and revokes", async () => {
  const { approval, submit, abort } = linkTrial();
  const events: string[] = [];
  const completed = Promise.withResolvers<void>();
  const handler = enrollmentHandler({
    signal: abort.signal,
    state: "pending",
    url: origin,
    approval,
    exchange: async () => {
      if (!(await approval.ask(OPERATOR_EMAIL))) throw Error("denied");
      abort.abort();
      return grant;
    },
    save: () => events.push("saved"),
    revoke: async () => {
      events.push("revoke");
    },
    finish: (status) => {
      events.push(status);
      completed.resolve();
    },
  });
  await handler(new Request(origin + callback));
  await submit();
  await completed.promise;
  expect(events).toEqual(["revoke", "revoked"]);
});

test("a matching account and code still require explicit workspace confirmation", async () => {
  const { approval } = linkTrial();
  const done = approval.ask(OPERATOR_EMAIL);
  const reply = await approval.submit(
    new Request(`${origin}/confirm`, {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams({
        attempt: "private-attempt",
        account: OPERATOR_EMAIL,
        code: "aabbccdd",
      }),
    })
  );
  expect(reply.status).toBe(400);
  expect(await done).toBe(false);
});

test("approves verified apostrophes and ampersands without interpreting HTML entities", async () => {
  const { approval, submit } = linkTrial();
  const email = "o'brien&copy@example.test";
  const done = approval.ask(email);
  const page = await Promise.race([approval.page, done]);
  if (typeof page === "boolean") throw Error("expected approval form");
  const html = await page.text();
  expect(html).toContain("o&#x27;brien&amp;copy@example.test");
  expect((await submit(undefined, undefined, undefined, undefined, email)).status).toBe(200);
  expect(await done).toBe(true);
});
