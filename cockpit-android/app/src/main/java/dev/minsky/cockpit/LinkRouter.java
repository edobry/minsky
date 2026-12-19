package dev.minsky.cockpit;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.Locale;

/**
 * Maps an incoming intent to the Cockpit URL the TWA opens (mt#5429).
 *
 * <p>This class does NOT decide which entity a link names. It hands the raw
 * {@code minsky://} link to the Cockpit's {@code /open?uri=} route, which
 * resolves it with the same {@code minskyUriToPath} codec the desktop tray
 * uses ({@code src/cockpit/web/lib/entity-codec.ts}). One resolver means the
 * phone cannot drift from the desktop.
 *
 * <p>What it DOES guarantee: the origin. Every URL returned starts with the
 * build-time origin, and the link travels only as a percent-encoded query
 * value, so no input can change the host, port or scheme that opens.
 *
 * <p>Pure Java with no Android types, so it is covered by plain JVM tests.
 */
public final class LinkRouter {
    static final String VIEW = "android.intent.action.VIEW";
    private static final String SCHEME_PREFIX = "minsky:";

    private LinkRouter() {}

    /**
     * @param origin build-time Cockpit origin, {@code https://host[:port]}, no trailing slash
     * @param action the intent action, or null
     * @param data   the intent's data URI as a string, or null
     * @return the URL to open in the TWA
     */
    public static String launchUrl(String origin, String action, String data) {
        if (!VIEW.equals(action)) {
            // Launcher icon (MAIN) or anything else: the Cockpit home.
            return origin + "/";
        }
        if (data == null || !data.toLowerCase(Locale.ROOT).startsWith(SCHEME_PREFIX)) {
            // Unreachable through the manifest's intent filter (it only admits
            // minsky:), but an explicit intent can name this activity directly.
            // Open the resolver with no link so it says "No link was given"
            // rather than guessing a destination.
            return origin + "/open";
        }
        return origin + "/open?uri=" + encodeQueryValue(data);
    }

    /**
     * RFC 3986 percent-encoding for a query value (URLEncoder writes spaces as '+').
     *
     * <p>Uses the charset-NAME overload on purpose: {@code encode(String, Charset)}
     * exists on Android only from API 33, and minSdk is 24 (Android lint NewApi).
     */
    static String encodeQueryValue(String value) {
        try {
            return URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (UnsupportedEncodingException e) {
            // UTF-8 support is mandatory on every Java platform and Android version.
            throw new AssertionError("UTF-8 unsupported", e);
        }
    }
}
