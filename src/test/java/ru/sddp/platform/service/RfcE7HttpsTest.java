package ru.sddp.platform.service;

import com.sun.net.httpserver.*;
import java.net.*;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.KeyStore;
import java.util.*;
import javax.net.ssl.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;

class RfcE7HttpsTest {
    @Test void streamsFromTrustedHttpsAndReadsOnlyConfiguredMcpFile(@TempDir Path temp) throws Exception {
        var store=temp.resolve("fixture.p12");
        var process=new ProcessBuilder(Path.of(System.getProperty("java.home"),"bin","keytool").toString(),
            "-genkeypair","-alias","fixture","-dname","CN=localhost","-ext","SAN=DNS:localhost","-keyalg","RSA",
            "-keysize","2048","-validity","2","-storetype","PKCS12","-keystore",store.toString(),
            "-storepass","fixture-pass","-keypass","fixture-pass","-noprompt").redirectErrorStream(true).start();
        String output=new String(process.getInputStream().readAllBytes(),StandardCharsets.UTF_8);
        assertEquals(0,process.waitFor(),output);
        var keys=KeyStore.getInstance("PKCS12");
        try (var input=Files.newInputStream(store)) { keys.load(input,"fixture-pass".toCharArray()); }
        var managers=KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        managers.init(keys,"fixture-pass".toCharArray());
        var trusts=TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        trusts.init(keys);
        var serverTls=SSLContext.getInstance("TLS");
        serverTls.init(managers.getKeyManagers(),null,null);
        var clientTls=SSLContext.getInstance("TLS");
        clientTls.init(null,trusts.getTrustManagers(),null);
        var server=HttpsServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.setHttpsConfigurator(new HttpsConfigurator(serverTls));
        var json=JsonMapper.builder().build();
        server.createContext("/ai",exchange->{
            try (exchange) {
                var input=json.readTree(exchange.getRequestBody());
                if (!input.path("stream").asBoolean()) { exchange.sendResponseHeaders(400,-1); return; }
                respond(exchange,"text/event-stream","""
                    data: {"choices":[{"delta":{"content":"First "}}]}

                    data: {"choices":[{"delta":{"content":"second"}}]}

                    data: [DONE]

                    """);
            }
        });
        var sha="a".repeat(40);
        var methods=new ArrayList<String>();
        server.createContext("/mcp",exchange->{
            try (exchange) {
                if ("DELETE".equals(exchange.getRequestMethod())) { exchange.sendResponseHeaders(204,-1); return; }
                var input=json.readTree(exchange.getRequestBody());
                String method=input.path("method").asText();
                methods.add(method);
                switch (method) {
                    case "initialize" -> {
                        exchange.getResponseHeaders().set("Mcp-Session-Id","fixture-session");
                        respond(exchange,"application/json","""
                            {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}
                            """);
                    }
                    case "notifications/initialized" -> exchange.sendResponseHeaders(202,-1);
                    case "tools/call" -> {
                        var args=input.path("params").path("arguments");
                        if (!sha.equals(args.path("sha").asText()) || !"docs/contract.yaml".equals(args.path("path").asText())
                            || !"fixture-session".equals(exchange.getRequestHeaders().getFirst("Mcp-Session-Id"))) {
                            exchange.sendResponseHeaders(400,-1);
                            return;
                        }
                        respond(exchange,"application/json","""
                            {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"openapi: 3.1.0"}]}}
                            """);
                    }
                    default -> exchange.sendResponseHeaders(400,-1);
                }
            }
        });
        server.start();
        var previous=HttpsURLConnection.getDefaultSSLSocketFactory();
        HttpsURLConnection.setDefaultSSLSocketFactory(clientTls.getSocketFactory());
        try {
            String base="https://localhost:"+server.getAddress().getPort();
            var provider=new RfcAiProvider(json,RfcAiProvider.Mode.REMOTE,base+"/ai","fixture","",
                HttpClient.newBuilder().sslContext(clientTls).build());
            var chunks=new ArrayList<String>();
            assertEquals("First second",provider.propose("Summarize","RFC fixture",chunks::add));
            assertEquals(List.of("First ","second"),chunks);
            assertThrows(IllegalStateException.class,()->new RfcAiProvider(json,RfcAiProvider.Mode.REMOTE,
                base+"/ai","fixture","").propose("Summarize","RFC fixture",chunk->{}));
            var project=UUID.randomUUID();
            var mcp=new RfcMcpClient(json,base+"/mcp",project.toString(),"repo","docs/","");
            assertEquals("openapi: 3.1.0",mcp.read(project,sha,"docs/contract.yaml").text());
            assertThrows(IllegalArgumentException.class,()->mcp.read(project,sha,"docs/../secret"));
            assertThrows(IllegalArgumentException.class,()->mcp.read(UUID.randomUUID(),sha,"docs/contract.yaml"));
            assertEquals(List.of("initialize","notifications/initialized","tools/call"),methods);
        } finally {
            HttpsURLConnection.setDefaultSSLSocketFactory(previous);
            server.stop(0);
        }
    }

    private void respond(HttpExchange exchange,String type,String value) throws java.io.IOException {
        var bytes=value.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type",type);
        exchange.sendResponseHeaders(200,bytes.length);
        exchange.getResponseBody().write(bytes);
    }
}
