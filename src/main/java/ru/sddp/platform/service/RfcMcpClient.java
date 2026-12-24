package ru.sddp.platform.service;

import java.io.IOException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/** Streamable HTTP MCP client limited to a configured read-only repository tool. */
@Service
public class RfcMcpClient {
    public record Source(String repository,String commit,String path,String text) {}
    private final ObjectMapper json;
    private final URI endpoint;
    private final String project;
    private final String repository;
    private final String prefix;
    private final String token;

    public RfcMcpClient(ObjectMapper json,@Value("${sddp.mcp.endpoint:}") String address,
        @Value("${sddp.mcp.project:}") String project,@Value("${sddp.mcp.repository:}") String repository,
        @Value("${sddp.mcp.path-prefix:}") String prefix,@Value("${sddp.mcp.token:}") String token) {
        this.json=json;
        this.project=project;
        this.repository=repository;
        this.prefix=prefix;
        this.token=token;
        endpoint=address.isBlank() ? null : URI.create(address);
        if (endpoint!=null && (!"https".equals(endpoint.getScheme()) || endpoint.getHost()==null ||
            endpoint.getUserInfo()!=null || endpoint.getQuery()!=null || endpoint.getFragment()!=null ||
            repository.isBlank() || !prefix.endsWith("/") || !validPath(prefix.substring(0,prefix.length()-1))))
            throw new IllegalArgumentException("Invalid MCP repository endpoint or scope");
        if (endpoint!=null) UUID.fromString(project);
    }

    public boolean available(UUID projectId) { return endpoint!=null && project.equals(projectId.toString()); }

    public Source read(UUID projectId,String commit,String path) {
        if (!available(projectId) || !commit.matches("[0-9a-f]{40}") || !validPath(path) || !path.startsWith(prefix))
            throw new IllegalArgumentException("MCP source is outside the configured project or path scope");
        try {
            var init=send(Map.of("jsonrpc","2.0","id",1,"method","initialize","params",Map.of(
                "protocolVersion","2025-03-26","capabilities",Map.of(),"clientInfo",Map.of("name","SDDP","version","1"))),null,null);
            int initId=init.message().path("id").asInt(-1);
            String protocol=init.message().path("result").path("protocolVersion").asText("");
            if (initId!=1 || !"2025-03-26".equals(protocol) || !init.message().path("result").path("capabilities").has("tools"))
                throw new IOException("Unexpected MCP initialization response");
            try {
                send(Map.of("jsonrpc","2.0","method","notifications/initialized"),init.session(),protocol);
                var call=send(Map.of("jsonrpc","2.0","id",2,"method","tools/call","params",Map.of(
                    "name","read_file","arguments",Map.of("repository",repository,"sha",commit,"path",path))),init.session(),protocol);
                var result=call.message().path("result");
                if (call.message().path("id").asInt(-1)!=2 || result.path("isError").asBoolean() ||
                    !result.path("content").isArray() || result.path("content").size()!=1)
                    throw new IOException("Unexpected MCP file response");
                var content=result.path("content").path(0);
                if (!"text".equals(content.path("type").asText()) || !content.path("text").isTextual()
                    || content.path("text").asText().length()>12000)
                    throw new IOException("MCP returned an unsupported file");
                return new Source(repository,commit,path,content.path("text").asText());
            } finally { closeSession(init.session(),protocol); }
        } catch (IOException | tools.jackson.core.JacksonException ex) {
            throw new IllegalStateException("MCP repository tool failed",ex);
        }
    }

    private static boolean validPath(String path) {
        return path.length()<=240 && path.matches("[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*") &&
            Arrays.stream(path.split("/")).noneMatch(part->".".equals(part) || "..".equals(part));
    }

    private record Reply(JsonNode message,String session) {}

    private HttpURLConnection connect(String method,String session,String protocol) throws IOException {
        var connection=(HttpURLConnection)endpoint.toURL().openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(5000);
        connection.setRequestProperty("Accept","application/json, text/event-stream");
        if (!token.isBlank()) connection.setRequestProperty("Authorization","Bearer "+token);
        if (session!=null) connection.setRequestProperty("Mcp-Session-Id",session);
        if (protocol!=null) connection.setRequestProperty("MCP-Protocol-Version",protocol);
        return connection;
    }

    private Reply send(Map<String,Object> request,String session,String protocol) throws IOException {
        var connection=connect("POST",session,protocol);
        try {
            connection.setRequestProperty("Content-Type","application/json");
            connection.setDoOutput(true);
            try (var body=connection.getOutputStream()) {
                body.write(json.writeValueAsString(request).getBytes(StandardCharsets.UTF_8));
            }
            int status=connection.getResponseCode();
            if (status==202 && !request.containsKey("id")) return new Reply(json.createObjectNode(),session);
            if (status!=200 || !Optional.ofNullable(connection.getContentType()).orElse("").startsWith("application/json"))
                throw new IOException("Expected an MCP JSON response");
            try (var body=connection.getInputStream()) {
                var bytes=body.readNBytes(65537);
                if (bytes.length>65536) throw new IOException("MCP response too large");
                return new Reply(json.readTree(bytes),connection.getHeaderField("Mcp-Session-Id"));
            }
        } finally { connection.disconnect(); }
    }

    private void closeSession(String session,String protocol) {
        if (session==null) return;
        try {
            var connection=connect("DELETE",session,protocol);
            try { connection.getResponseCode(); } finally { connection.disconnect(); }
        } catch (IOException ignored) { /* Remote server may expire or decline explicit session termination. */ }
    }
}
