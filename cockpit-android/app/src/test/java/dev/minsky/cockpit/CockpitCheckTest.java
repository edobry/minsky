package dev.minsky.cockpit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import dev.minsky.cockpit.CockpitCheck.Outcome;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import org.junit.Test;

/** JVM tests for the check made before the Cockpit opens (mt#5898). */
public class CockpitCheckTest {
    private static final int TIMEOUT_MS = 2_000;

    /** What the stand-in server does with each connection it accepts. */
    private interface Behaviour {
        void serve(Socket s) throws IOException;
    }

    /** Runs the check, over {@code scheme}, against a local server that behaves as given. */
    private static Outcome against(String scheme, int timeoutMs, Behaviour behaviour)
            throws Exception {
        try (ServerSocket server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))) {
            List<Socket> accepted = new ArrayList<>(); // held so none is closed early
            Thread t = new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket s = server.accept();
                        accepted.add(s);
                        behaviour.serve(s);
                    } catch (IOException e) {
                        // The server socket was closed at the end of the test, or the
                        // client gave up; either way there is nothing left to serve.
                    }
                }
            });
            t.setDaemon(true);
            t.start();
            return CockpitCheck.run(scheme + "://127.0.0.1:" + server.getLocalPort(),
                    timeoutMs, timeoutMs, () -> { });
        }
    }

    /** Reads the request, sends {@code reply}, and closes. */
    private static Behaviour replying(String reply) {
        return s -> {
            s.getInputStream().read(new byte[4096]);
            s.getOutputStream().write(reply.getBytes(StandardCharsets.US_ASCII));
            s.close();
        };
    }

    /** Waits for the client's first bytes, then closes; with {@code reset}, abortively. */
    private static Behaviour dropping(boolean reset) {
        return s -> {
            s.getInputStream().read(new byte[4096]);
            if (reset) s.setSoLinger(true, 0);
            s.close();
        };
    }

    private static final Behaviour SILENT = s -> { };

    private static Outcome check(int port, int timeoutMs, Runnable onConnected) {
        return CockpitCheck.run("http://127.0.0.1:" + port, timeoutMs, timeoutMs, onConnected);
    }

    private static String http(String statusLine) {
        return "HTTP/1.1 " + statusLine + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    }

    @Test
    public void anyOrdinaryAnswerMeansReachable() throws Exception {
        String[] answers = {
            "200 OK", "302 Found\r\nLocation: http://127.0.0.1:1/", "401 Unauthorized",
            "404 Not Found", "500 Internal Server Error",
        };
        for (String answer : answers) {
            assertEquals(answer, Outcome.REACHABLE, against("http", TIMEOUT_MS, replying(http(answer))));
        }
    }

    @Test
    public void aProxyWithNothingBehindItMeansNotRunning() throws Exception {
        String[] answers = {"502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout"};
        for (String answer : answers) {
            assertEquals(answer, Outcome.NOT_RUNNING, against("http", TIMEOUT_MS, replying(http(answer))));
        }
    }

    @Test
    public void aConnectionWithNoReplyMeansSlow() throws Exception {
        assertEquals(Outcome.SLOW, against("http", 200, SILENT));
    }

    @Test
    public void aRefusedConnectionMeansUnreachable() throws Exception {
        int port;
        try (ServerSocket s = new ServerSocket(0)) {
            port = s.getLocalPort();
        }
        boolean[] connected = {false};
        assertEquals(Outcome.UNREACHABLE, check(port, TIMEOUT_MS, () -> connected[0] = true));
        assertFalse("nothing accepted the connection", connected[0]);
    }

    @Test
    public void anUnknownNameMeansUnreachable() {
        // ".invalid" is reserved, so it never resolves.
        assertEquals(Outcome.UNREACHABLE, CockpitCheck.run(
                "https://no-such-host.invalid", TIMEOUT_MS, TIMEOUT_MS, () -> { }));
    }

    @Test
    public void silenceDuringTheSecureHandshakeStaysUnreachable() throws Exception {
        assertEquals(Outcome.UNREACHABLE, against("https", 200, SILENT));
    }

    @Test
    public void aSecureConnectionAnsweredInPlainTextIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER,
                against("https", TIMEOUT_MS, replying(http("200 OK"))));
    }

    @Test
    public void aSecureConnectionClosedDuringTheHandshakeIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER, against("https", TIMEOUT_MS, dropping(false)));
    }

    @Test
    public void aSecureConnectionResetDuringTheHandshakeIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER, against("https", TIMEOUT_MS, dropping(true)));
    }

    @Test
    public void aConnectionClosedAfterConnectingIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER, against("http", TIMEOUT_MS, dropping(false)));
    }

    @Test
    public void aConnectionResetAfterConnectingIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER, against("http", TIMEOUT_MS, dropping(true)));
    }

    @Test
    public void aReplyThatIsNotHttpIsABadAnswer() throws Exception {
        assertEquals(Outcome.BAD_ANSWER,
                against("http", TIMEOUT_MS, replying("SSH-2.0-OpenSSH_9.6\r\n")));
    }

    @Test
    public void onlyTailscaleNamesAreTailnetHosts() {
        assertTrue(CockpitCheck.isTailnetHost(CockpitCheck.host("https://node.example.ts.net:9443")));
        assertTrue(CockpitCheck.isTailnetHost("NODE.EXAMPLE.TS.NET"));
        assertFalse(CockpitCheck.isTailnetHost(CockpitCheck.host("https://cockpit.up.railway.app")));
        assertFalse(CockpitCheck.isTailnetHost("ts.net.example.com"));
        assertFalse(CockpitCheck.isTailnetHost("notts.net"));
    }
}
