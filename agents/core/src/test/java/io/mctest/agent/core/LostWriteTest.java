package io.mctest.agent.core;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import org.java_websocket.WebSocketImpl;
import org.java_websocket.framing.Framedata;
import org.junit.jupiter.api.Test;

/** An answer the WebSocket library queued and then stopped waiting to write must still arrive promptly. */
class LostWriteTest {

    @Test
    void aQueuedAnswerWhoseWriteWasLostIsStillSent() throws Exception {
        MctpServer server = new MctpServer("127.0.0.1", 0, new Dispatch(), null);
        server.startMctp();
        try {
            while (!server.isStarted()) {
                Thread.sleep(5);
            }
            CompletableFuture<String> received = new CompletableFuture<>();
            HttpClient.newHttpClient().newWebSocketBuilder().subprotocols(MctpProtocol.SUBPROTOCOL)
                    .buildAsync(URI.create("ws://127.0.0.1:" + server.getPort() + MctpProtocol.PATH), new WebSocket.Listener() {
                        @Override
                        public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
                            received.complete(data.toString());
                            return null;
                        }
                    }).get(5, TimeUnit.SECONDS);
            while (server.getConnections().isEmpty()) {
                Thread.sleep(5);
            }
            WebSocketImpl conn = (WebSocketImpl) server.getConnections().iterator().next();
            // The state the library's race leaves: queued, with nobody waiting for the socket to be writable.
            for (Framedata frame : conn.getDraft().createFrames("answer", false)) {
                conn.outQueue.add(conn.getDraft().createBinaryFrame(frame));
            }
            assertEquals("answer", received.get(2, TimeUnit.SECONDS));
        } finally {
            server.stopMctp();
        }
    }
}
