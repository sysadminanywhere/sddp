package ru.sddp.platform.service;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class AiContextFilterTest {
    @Test void removesKnownPatternsAndPreservesOrdinaryRequirements() {
        var result=AiContextFilter.apply("""
            Customers can submit orders.
            email: test@example.com
            api_key: fixture-123
            Header: Bearer abc.xyz-123
            -----BEGIN PRIVATE KEY-----
            fixture-pem
            -----END PRIVATE KEY-----
            """);
        assertEquals(4,result.matches());
        assertTrue(result.markdown().contains("Customers can submit orders."));
        for (String secret : java.util.List.of("test@example.com","fixture-123","abc.xyz-123","fixture-pem"))
            assertFalse(result.markdown().contains(secret));
    }
}
