// A fresh code goes only to the private operator channel. The independent
// browser challenge is issued only to the accepted, verified callback.
export const LINK_ORIGIN = "http://127.0.0.1:1455";
const headers = {
  "Cache-Control": "no-store",
  // Send only the origin. A no-referrer policy makes a form POST's Origin
  // opaque, and a full referrer would expose the callback query.
  "Referrer-Policy": "origin",
  "Content-Security-Policy":
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Content-Type": "text/html; charset=utf-8",
};
const invalid = () => new Response("Invalid or expired confirmation", { status: 400, headers });

export function createLinkApproval(
  signal: AbortSignal,
  newCode: () => string,
  newAttempt: () => string,
  publish: (code: string) => () => void
) {
  const page = Promise.withResolvers<Response>();
  let started = false;
  let pending:
    | { attempt: string; code: string; email: string; settle: (ok: boolean) => void }
    | undefined;
  async function ask(email: string) {
    if (started || signal.aborted || !email || /[^!-~]/.test(email)) return false;
    started = true;
    const code = newCode();
    const attempt = newAttempt();
    const decision = Promise.withResolvers<boolean>();
    const remove = publish(code);
    function settle(ok: boolean) {
      if (!pending) return;
      pending = undefined;
      decision.resolve(ok);
    }
    const cancel = () => settle(false);
    pending = { attempt, code, email, settle };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      page.resolve(
        new Response(
          `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirm Reviewer</title><main><h1>Connect Reviewer</h1>
<p>Signed in as <strong>${Bun.escapeHTML(email)}</strong>.</p>
<p>Reviewer will use this ChatGPT account. Confirm only if you personally selected the intended ChatGPT workspace in this sign-in. If unsure, cancel.</p>
<ol><li><strong>Email:</strong> type the ChatGPT email you meant to use. Do not copy it from this page. The match shows you chose this account yourself.</li>
<li><strong>Code:</strong> a second local check, so a stray or automated sign-in cannot finish alone. Find the code in the private Terminal window opened by the Mac launcher. If you started this by hand, read it from the private terminal as described in the Reviewer README, never from chat or logs.</li>
<li><strong>Cancel</strong> if the email shown is not yours, you cannot see a private terminal, you are unsure of the workspace, or you did not start this sign-in.</li></ol>
<form method="post" action="/confirm" autocomplete="off">
<input type="hidden" name="attempt" value="${attempt}">
<p><label>Type the intended account email <input type="email" name="account" required></label></p>
<label>Enter the one-time code from your private terminal <input type="password" name="code" required></label>
<p><label><input type="checkbox" name="workspace" value="yes" required>
I selected the intended ChatGPT workspace in this sign-in.</label></p>
<p><button>Confirm account and workspace</button>
<button formnovalidate name="workspace" value="no">Cancel</button></p></form></main></html>`,
          { headers }
        )
      );
      return (await decision.promise) && !signal.aborted;
    } finally {
      signal.removeEventListener("abort", cancel);
      remove();
    }
  }
  async function submit(req: Request) {
    const active = pending;
    if (
      !active ||
      req.url !== `${LINK_ORIGIN}/confirm` ||
      req.method !== "POST" ||
      req.headers.get("origin") !== LINK_ORIGIN ||
      req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
    )
      return invalid();
    const body = new URLSearchParams(await req.text());
    if (
      active !== pending ||
      body.getAll("attempt").length !== 1 ||
      body.get("attempt") !== active.attempt
    )
      return invalid();
    const ok =
      body.getAll("account").length === 1 &&
      body.get("account") === active.email &&
      body.getAll("workspace").length === 1 &&
      body.get("workspace") === "yes" &&
      body.getAll("code").length === 1 &&
      body.get("code") === active.code;
    active.settle(ok);
    return ok
      ? new Response("Confirmation received. Check Reviewer for the final result.", { headers })
      : invalid();
  }
  return { ask, submit, page: page.promise };
}
