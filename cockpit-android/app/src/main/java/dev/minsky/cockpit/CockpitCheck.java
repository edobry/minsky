package dev.minsky.cockpit;

import java.io.EOFException;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URL;
import java.util.Locale;

import javax.net.ssl.SSLException;

/**
 * Asks the Cockpit's address for one small answer before Chrome is opened
 * (mt#5898). Without this, an address that never answers leaves Chrome on the
 * launch logo with no message.
 *
 * <p>Pure Java with no Android types, so it is covered by plain JVM tests.
 */
public final class CockpitCheck {
    public enum Outcome {
        /** Something answered; open the Cockpit, whatever it has to say. */
        REACHABLE,
        /** The host answered, but the Cockpit behind it did not. */
        NOT_RUNNING,
        /** Connected, so the network is fine, but the Cockpit has not replied yet. */
        SLOW,
        /** The host answered, but the connection failed before the Cockpit could reply. */
        BAD_ANSWER,
        /** No answer: no route, no such name, refused, or silence. */
        UNREACHABLE
    }

    /** Served without sign-in, and small. A 404 (app not paired) is still an answer. */
    private static final String PATH = "/.well-known/assetlinks.json";

    private CockpitCheck() {}

    /**
     * Blocking; call it off the main thread. The timeouts cover each connection
     * attempt and each read, not name lookup or a host with several addresses,
     * so the caller also needs a deadline of its own.
     *
     * @param onConnected called on this thread once the host has accepted the
     *                    connection (over HTTPS, once the secure session is up)
     */
    public static Outcome run(
            String origin, int connectTimeoutMs, int answerTimeoutMs, Runnable onConnected) {
        HttpURLConnection c = null;
        boolean connected = false;
        try {
            c = (HttpURLConnection) new URL(origin + PATH).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(connectTimeoutMs);
            c.setReadTimeout(answerTimeoutMs);
            c.setUseCaches(false);
            c.connect();
            connected = true;
            onConnected.run();
            return forStatus(c.getResponseCode());
        } catch (SocketTimeoutException e) {
            return connected ? Outcome.SLOW : Outcome.UNREACHABLE;
        } catch (IOException e) {
            return connected || cameFromAnAnswer(e) ? Outcome.BAD_ANSWER : Outcome.UNREACHABLE;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /**
     * Whether a failure inside {@code connect()} shows that something accepted the
     * connection first. Over HTTPS {@code connect()} also sets up the secure session,
     * so it can fail after the host has answered. Only failures that show this count;
     * anything else, such as a refused connection, an unknown name or no network,
     * keeps the "no answer" message.
     */
    private static boolean cameFromAnAnswer(IOException e) {
        if (e instanceof SSLException || e instanceof EOFException) return true;
        // A reset has no exception type of its own; "Connection reset" is all there is.
        String message = e.getMessage();
        return e instanceof SocketException && message != null
                && message.contains("Connection reset");
    }

    /**
     * @param status an HTTP status, or -1 when the reply was not HTTP (Android's
     *               HttpURLConnection reference, {@code getResponseCode})
     */
    static Outcome forStatus(int status) {
        if (status < 0) return Outcome.BAD_ANSWER;
        // What a proxy such as `tailscale serve` says when nothing is behind it.
        if (status == 502 || status == 503 || status == 504) return Outcome.NOT_RUNNING;
        return Outcome.REACHABLE;
    }

    public static String host(String origin) {
        return URI.create(origin).getHost();
    }

    /** True for a Tailscale name, which only answers while the phone is on the tailnet. */
    public static boolean isTailnetHost(String host) {
        return host.toLowerCase(Locale.ROOT).endsWith(".ts.net");
    }
}
