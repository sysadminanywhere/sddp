package ru.sddp.platform.service;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;

class RfcAiProviderTest {
    private final JsonMapper json=JsonMapper.builder().build();

    @Test void disabledAndTransportBounds() {
        var off=new RfcAiProvider(json,RfcAiProvider.Mode.DISABLED,"","", "");
        assertThrows(IllegalStateException.class,()->off.propose("instruction","block"));
        assertThrows(IllegalArgumentException.class,()->new RfcAiProvider(json,RfcAiProvider.Mode.LOCAL,
            "http://example.test/ai","fixture",""));
        assertThrows(IllegalArgumentException.class,()->new RfcAiProvider(json,RfcAiProvider.Mode.REMOTE,
            "http://example.test/ai","fixture",""));
    }

    @Test void sendsOnlyTheRequestedBlockToLocalProvider() throws Exception {
        var input=new AtomicReference<String>();
        var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/chat",exchange->{
            try (exchange) {
                input.set(new String(exchange.getRequestBody().readAllBytes(),StandardCharsets.UTF_8));
                var response="""
                    {"choices":[{"message":{"content":"Proposed Markdown"}}]}
                    """.getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200,response.length);
                exchange.getResponseBody().write(response);
            }
        });
        server.start();
        try {
            var provider=new RfcAiProvider(json,RfcAiProvider.Mode.LOCAL,
                "http://127.0.0.1:"+server.getAddress().getPort()+"/chat","fixture","");
            assertEquals("Proposed Markdown",provider.propose("Skill revision one","Only this block"));
            var sent=json.readTree(input.get());
            assertEquals("Only this block",sent.path("messages").path(1).path("content").asText());
            assertTrue(sent.path("messages").path(0).path("content").asText().endsWith("Skill revision one"));
        } finally { server.stop(0); }
    }
}
