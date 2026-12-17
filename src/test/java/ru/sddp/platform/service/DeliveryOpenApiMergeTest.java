package ru.sddp.platform.service;

import org.junit.jupiter.api.Test;
import tools.jackson.dataformat.yaml.YAMLMapper;

import static org.junit.jupiter.api.Assertions.*;

class DeliveryOpenApiMergeTest {
    private static final String BASE = """
        openapi: 3.0.3
        info: {title: Payments, version: 1.0.0}
        paths:
          /payments:
            parameters: [{name: tenant, in: header}]
            get:
              responses:
                "200": {description: OK}
        components:
          schemas:
            Amount: {type: integer}
        """;
    private final DeliveryOpenApiMerge merger = new DeliveryOpenApiMerge();

    @Test
    void keepsAdjacentOperationsAndSharedDefinitions() {
        String patch = """
            ```openapi
            paths:
              /payments:
                post:
                  responses:
                    "201": {description: Created}
            ```
            """;
        var yaml = new YAMLMapper();
        var before = yaml.readTree(BASE);
        String merged = merger.merge(BASE, patch);
        var after = yaml.readTree(merged);
        assertEquals(before.at("/paths/~1payments/get"), after.at("/paths/~1payments/get"));
        assertEquals(before.at("/paths/~1payments/parameters"), after.at("/paths/~1payments/parameters"));
        assertEquals(before.path("components"), after.path("components"));
        assertEquals("Created", after.at("/paths/~1payments/post/responses/201/description").asText());
        assertEquals(merged, merger.merge(merged, patch));
    }

    @Test
    void rejectsOperationReplacementWithoutMatchingPreviousValue() {
        String replacement = """
            ```openapi
            paths:
              /payments:
                get:
                  responses:
                    "200": {description: Updated}
            ```
            """;
        assertThrows(IllegalArgumentException.class, () -> merger.merge(BASE, replacement));
        String withPrevious = replacement.replace("      responses:", "      x-sddp-previous:\n"
            + "        responses:\n          \"200\": {description: OK}\n      responses:");
        var updated = new YAMLMapper().readTree(merger.merge(BASE, withPrevious));
        assertEquals("Updated",updated.at("/paths/~1payments/get/responses/200/description").asText());
        assertTrue(updated.at("/paths/~1payments/get/x-sddp-previous").isMissingNode());
        assertThrows(IllegalArgumentException.class, () -> merger.merge(BASE, withPrevious.replace("description: OK","description: Stale")));
    }
}
