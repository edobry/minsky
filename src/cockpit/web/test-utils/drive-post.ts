import type { Window as TestWindow } from "happy-dom";

/** Claim only the same-origin drive POST at happy-dom's HTTP boundary. */
export function interceptDrivePosts(firstFailure?: string) {
  if (!("happyDOM" in window) || !window.happyDOM) {
    throw new Error("Drive POST fixtures require the happy-dom component harness.");
  }
  const happyDOM = window.happyDOM as TestWindow["happyDOM"];
  const settings = happyDOM.settings.fetch;
  const original = settings.interceptor;
  const originalURL = window.location.origin === "null" ? window.location.href : undefined;
  // Resolve relative request URLs even when the test starts on about:blank.
  if (originalURL) happyDOM.setURL("http://127.0.0.1:0/");
  const endpoint = new URL("/api/driven-session", window.location.href).href;
  const posts: unknown[] = [];
  settings.interceptor = {
    ...original,
    async beforeAsyncRequest(context) {
      const { request } = context;
      if (request.url !== endpoint || request.method !== "POST") {
        return original?.beforeAsyncRequest?.(context);
      }
      posts.push(await request.json());
      if (firstFailure && posts.length === 1) {
        return context.window.Response.json({ error: firstFailure }, { status: 503 });
      }
      return context.window.Response.json({ sessionId: "demo", cwd: "/workspace" });
    },
  };
  return {
    posts,
    [Symbol.dispose]() {
      settings.interceptor = original;
      if (originalURL) happyDOM.setURL(originalURL);
    },
  };
}
