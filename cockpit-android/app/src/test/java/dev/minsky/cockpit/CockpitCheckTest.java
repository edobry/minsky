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

import org.junit.Test;

/** JVM tests for the check made before the Cockpit opens (mt#5898). */
public class CockpitCheckTest {
    private static final int TIMEOUT_MS = 2_000;

    /** Runs the check against a local server that sends {@code reply}, or stays silent on null. */
    private static Outcome against(String reply, int timeoutMs) throws Exception {
        try (ServerSocket server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))) {
            Thread t = new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket s = server.accept();
                        if (reply == null) continue; // hold the connection open, say nothing
                        s.getInputStream().read(new byte[4096]);
                        s.getOutputStream().write(reply.getBytes(StandardCharsets.US_ASCII));
                        s.close();
                    } catch (IOException e) {
                        // The server socket was closed at the end of the test, or the
                        // client gave up; either way there is nothing left to serve.
                    }
                }
            });
            t.setDaemon(true);
            t.start();
            return check(server.getLocalPort(), timeoutMs, () -> { });
        }
    }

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
            assertEquals(answer, Outcome.REACHABLE, against(http(answer), TIMEOUT_MS));
        }
    }

    @Test
    public void aProxyWithNothingBehindItMeansNotRunning() throws Exception {
        String[] answers = {"502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout"};
        for (String answer : answers) {
            assertEquals(answer, Outcome.NOT_RUNNING, against(http(answer), TIMEOUT_MS));
        }
    }

    @Test
    public void aConnectionWithNoReplyMeansSlow() throws Exception {
        assertEquals(Outcome.SLOW, against(null, 200));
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
    public void aReplyThatIsNotHttpMeansUnreachable() {
        assertEquals(Outcome.UNREACHABLE, CockpitCheck.forStatus(-1));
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
