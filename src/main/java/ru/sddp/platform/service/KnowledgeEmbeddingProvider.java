package ru.sddp.platform.service;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

@Service
public class KnowledgeEmbeddingProvider {
    private static final int MAX_RESPONSE_BYTES = 1_048_576;
    private final ObjectMapper json;
    private final URI endpoint;
    private final String model;
    private final String revision;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5))
        .followRedirects(HttpClient.Redirect.NEVER).build();

    public KnowledgeEmbeddingProvider(ObjectMapper json,
            @Value("${sddp.knowledge.embedding-endpoint:}") String address,
            @Value("${sddp.knowledge.embedding-model:}") String model,
            @Value("${sddp.knowledge.embedding-revision:}") String revision) {
        this.revision = revision.trim();
        this.json = json;
        this.model = model;
        endpoint = address.isBlank() ? null : URI.create(address);
        if (endpoint != null && (!"http".equals(endpoint.getScheme()) && !"https".equals(endpoint.getScheme())
                || endpoint.getHost() == null || !Set.of("localhost", "127.0.0.1", "[::1]").contains(endpoint.getHost())
                || endpoint.getRawUserInfo() != null || endpoint.getRawQuery() != null || endpoint.getRawFragment() != null
                || model.isBlank())) {
            throw new IllegalArgumentException("Knowledge embeddings require a loopback endpoint and a model");
        }
    }

    public boolean enabled() {
        return endpoint != null;
    }

    String identity() {
        return endpoint + "\n" + model + (revision.isEmpty() ? "" : "\nrevision=" + revision);
    }

    List<Float[]> embed(List<String> input) {
        var request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(30))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(Map.of("model", model, "input", input))))
            .build();
        try {
            var response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
            try (var body = response.body()) {
                if (response.statusCode() / 100 != 2) throw unavailable();
                var read = new FutureTask<>(() -> body.readNBytes(MAX_RESPONSE_BYTES + 1));
                Thread.ofVirtual().start(read);
                byte[] bytes;
                try {
                    bytes = read.get(30, TimeUnit.SECONDS);
                } finally {
                    read.cancel(true);
                }
                if (bytes.length > MAX_RESPONSE_BYTES) throw unavailable();
                var data = json.readTree(bytes).path("data");
                if (!data.isArray() || data.size() != input.size()) throw unavailable();
                List<Float[]> vectors = new ArrayList<>(Collections.nCopies(input.size(), null));
                int dimensions = -1;
                for (var entry : data) {
                    var position = entry.path("index");
                    int index = position.asInt(-1);
                    var values = entry.path("embedding");
                    if (!position.isIntegralNumber() || !position.canConvertToInt()
                            || index < 0 || index >= vectors.size() || vectors.get(index) != null
                            || !values.isArray() || values.isEmpty() || values.size() > 4096
                            || (dimensions != -1 && dimensions != values.size())) throw unavailable();
                    dimensions = values.size();
                    Float[] vector = new Float[dimensions];
                    double squared = 0;
                    for (int i = 0; i < dimensions; i++) {
                        var value = values.get(i);
                        float component = (float)value.asDouble();
                        if (!value.isNumber() || !Float.isFinite(component)) throw unavailable();
                        vector[i] = component;
                        squared += (double)component * component;
                    }
                    if (squared == 0) throw unavailable();
                    double norm = Math.sqrt(squared);
                    for (int i = 0; i < dimensions; i++) vector[i] = (float)(vector[i] / norm);
                    vectors.set(index, vector);
                }
                return vectors;
            }
        } catch (IOException | ExecutionException | TimeoutException | tools.jackson.core.JacksonException ex) {
            throw unavailable();
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw unavailable();
        }
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Local embedding provider did not return usable vectors");
    }
}
