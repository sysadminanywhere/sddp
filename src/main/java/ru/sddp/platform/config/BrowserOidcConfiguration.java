package ru.sddp.platform.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.client.registration.ClientRegistrations;
import org.springframework.security.oauth2.client.registration.InMemoryClientRegistrationRepository;

@Configuration
@ConditionalOnProperty(name={"sddp.security.oidc.enabled","sddp.security.oidc.browser-enabled"},havingValue="true")
public class BrowserOidcConfiguration {
    @Bean
    ClientRegistrationRepository browserClients(
            @Value("${sddp.security.oidc.issuer-uri}") String issuer,
            @Value("${sddp.security.oidc.client-id}") String clientId,
            @Value("${sddp.security.oidc.client-secret}") String clientSecret) {
        return new InMemoryClientRegistrationRepository(ClientRegistrations.fromIssuerLocation(issuer)
            .registrationId("sddp").clientId(clientId).clientSecret(clientSecret)
            .scope("openid","profile").build());
    }
}
