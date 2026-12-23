/**
 * OpenLinkPage — `/open?uri=minsky://<type>/<id>` (mt#5429).
 *
 * The entry point for a native shell that can only hand the cockpit a URL,
 * not run JavaScript in it: the Android Trusted Web Activity
 * (`cockpit-android/`) launches `<cockpit origin>/open?uri=<the minsky://
 * link it received>`. Resolution happens HERE, through the same
 * `minskyUriToPath` the desktop tray's `useDeepLinkHandler` and the
 * transcript linkifier use, so the phone cannot drift from the desktop on
 * which page a link opens.
 *
 * Only a same-origin PATH ever comes out of `minskyUriToPath`, so a link can
 * choose which cockpit page opens but never which site: the origin is fixed
 * by the app that launched this page.
 *
 * A link that does not resolve navigates NOWHERE and says so, naming the
 * link — the same reasoning as NotFoundPage: a silent bounce to `/` hides
 * which link was bad.
 */
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { minskyUriToPath } from "../lib/entity-codec";

/** Resolve the `uri` query parameter to a cockpit path, or null. Exported for tests. */
export function resolveOpenTarget(uri: string | null): string | null {
  if (!uri) return null;
  return minskyUriToPath(uri);
}

export function OpenLinkPage() {
  const [params] = useSearchParams();
  const uri = params.get("uri");
  const target = resolveOpenTarget(uri);

  if (target) {
    // `replace`: the /open hop must not sit in history, or Back from the
    // entity would land here and immediately re-forward.
    return <Navigate to={target} replace />;
  }

  return (
    <div className="p-4 max-w-5xl mx-auto w-full space-y-3" data-testid="open-link-unsupported">
      <h1 className="text-h1 font-semibold text-foreground">Can&apos;t open that link</h1>
      <p className="text-sm text-muted-foreground">
        {uri ? (
          <>
            <code
              className="rounded bg-muted/50 px-1 py-0.5 font-mono text-[0.85em] text-foreground break-all"
              data-testid="open-link-uri"
            >
              {uri}
            </code>{" "}
            is not a Minsky link this cockpit can open. It may be malformed, or name a type the
            cockpit has no page for.
          </>
        ) : (
          "No link was given."
        )}
      </p>
      <Link
        to="/"
        className="inline-block text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        Home →
      </Link>
    </div>
  );
}
