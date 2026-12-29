/** Only the local drive POST is synthetic. Preserve unrelated requests and fetch's own properties. */
export function interceptDrivePosts() {
  const original = globalThis.fetch;
  const posts: unknown[] = [];
  globalThis.fetch = new Proxy(original, {
    apply(target, receiver, args: Parameters<typeof fetch>) {
      const [input, init] = args;
      if (input !== "/api/driven-session" || init?.method !== "POST") {
        return Reflect.apply(target, receiver, args);
      }
      posts.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json({ sessionId: "demo", cwd: "/workspace" }));
    },
  });
  return {
    posts,
    [Symbol.dispose]() {
      globalThis.fetch = original;
    },
  };
}
