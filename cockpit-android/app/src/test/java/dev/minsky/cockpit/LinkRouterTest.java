package dev.minsky.cockpit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;

import org.junit.Test;

/** JVM tests for the intent-to-URL mapping (mt#5429). */
public class LinkRouterTest {
    private static final String ORIGIN = "https://cockpit.example.ts.net:9443";

    private static String view(String data) {
        return LinkRouter.launchUrl(ORIGIN, LinkRouter.VIEW, data);
    }

    /** The minsky:// link the Cockpit's /open route will receive. */
    private static String forwardedLink(String url) {
        String query = URI.create(url).getRawQuery();
        assertTrue("expected a uri= query, got " + url, query != null && query.startsWith("uri="));
        return URLDecoder.decode(query.substring("uri=".length()), StandardCharsets.UTF_8);
    }

    @Test
    public void launcherOpensTheCockpitHome() {
        assertEquals(ORIGIN + "/", LinkRouter.launchUrl(ORIGIN, "android.intent.action.MAIN", null));
    }

    @Test
    public void taskLinkIsForwardedVerbatimIncludingTheEncodedHash() {
        String url = view("minsky://task/mt%232865");
        assertEquals(ORIGIN + "/open?uri=minsky%3A%2F%2Ftask%2Fmt%25232865", url);
        assertEquals("minsky://task/mt%232865", forwardedLink(url));
    }

    @Test
    public void everyAcceptedTypeIsForwardedUnchanged() {
        String[] links = {
            "minsky://ask/38b1c0de-0000-4000-8000-000000000001",
            "minsky://session/2154425b-0000-4000-8000-000000000002",
            "minsky://memory/bd38be2c-0000-4000-8000-000000000003",
            "minsky://changeset/1234",
            "minsky://changeset/edobry%2Fminsky%231234",
            "minsky://conversation/afc3cea1-62ad-498d-9372-62f86c82cfac",
            "minsky://interceptor/block-git-gh-cli",
        };
        for (String link : links) {
            assertEquals(link, forwardedLink(view(link)));
        }
    }

    @Test
    public void noInputChangesTheOrigin() {
        String[] hostile = {
            "minsky://task/x@evil.example",
            "minsky://task/%2F%2Fevil.example",
            "minsky://task/x#@evil.example",
            "minsky://task/x?y=1&uri=https://evil.example",
            "minsky://task/a b",
            "minsky:////evil.example/",
        };
        for (String link : hostile) {
            URI opened = URI.create(view(link));
            assertEquals(link, "https", opened.getScheme());
            assertEquals(link, "cockpit.example.ts.net", opened.getHost());
            assertEquals(link, 9443, opened.getPort());
            assertEquals(link, "/open", opened.getPath());
            assertEquals(link, link, forwardedLink(opened.toString()));
        }
    }

    @Test
    public void nonMinskyViewDataOpensTheResolverWithNoLink() {
        assertEquals(ORIGIN + "/open", view("https://evil.example/"));
        assertEquals(ORIGIN + "/open", view("javascript:alert(1)"));
        assertEquals(ORIGIN + "/open", view(null));
    }
}
