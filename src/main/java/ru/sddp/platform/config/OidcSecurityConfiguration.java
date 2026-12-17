package ru.sddp.platform.config;

import java.util.ArrayList;
import java.util.Collection;
import org.springframework.http.HttpMethod;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.convert.converter.Converter;
import org.springframework.security.authentication.AbstractAuthenticationToken;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.oauth2.server.resource.authentication.JwtGrantedAuthoritiesConverter;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.authorization.AuthorizationManager;
import org.springframework.security.web.access.intercept.RequestAuthorizationContext;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.security.oauth2.core.oidc.user.OidcUserAuthority;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.oauth2.server.resource.web.DefaultBearerTokenResolver;

/** Optional JWT/OIDC protection for the REST API. */
@Configuration
@EnableMethodSecurity
@ConditionalOnProperty(name = "sddp.security.oidc.enabled", havingValue = "true")
public class OidcSecurityConfiguration {
    @Bean
    ProjectAccessPolicy projectAccessPolicy() {
        return new ProjectAccessPolicy();
    }

    @Bean
    SecurityFilterChain oidcSecurityFilterChain(HttpSecurity http, ProjectAccessPolicy projectAccess,
                                                ObjectProvider<ClientRegistrationRepository> clients,
                                                ObjectProvider<org.springframework.jdbc.core.JdbcTemplate> jdbc,
                                                ObjectProvider<org.springframework.security.oauth2.jwt.JwtDecoder> decoders,
                                                @org.springframework.beans.factory.annotation.Value("${sddp.security.oidc.issuer-uri:}")
                                                String issuer) throws Exception {
        AuthorizationManager<RequestAuthorizationContext> projectAuthorization = (authentication, context) ->
            new AuthorizationDecision(projectAccess.isAllowed(authentication.get(), context.getRequest().getRequestURI(),
                context.getRequest().getMethod()));

        var registrations = clients.getIfAvailable();
        if (registrations == null) {
            http.csrf(csrf -> csrf.disable())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS));
        } else {
            var bearer = new DefaultBearerTokenResolver();
            http.csrf(csrf -> csrf.ignoringRequestMatchers(request -> {
                if (!request.getRequestURI().startsWith(request.getContextPath()+"/api/")) return false;
                try { return bearer.resolve(request) != null; }
                catch (org.springframework.security.oauth2.core.OAuth2AuthenticationException ex) { return false; }
            })).sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.IF_REQUIRED))
                .requestCache(cache -> cache.disable())
                .oauth2Login(login -> login.clientRegistrationRepository(registrations)
                    .authorizedClientRepository(new org.springframework.security.oauth2.client.web.HttpSessionOAuth2AuthorizedClientRepository())
                    .defaultSuccessUrl("/", true)
                    .userInfoEndpoint(endpoint -> endpoint.userAuthoritiesMapper(authorities -> {
                        var mapped = new ArrayList<GrantedAuthority>(authorities);
                        for (var authority : authorities)
                            if (authority instanceof OidcUserAuthority user)
                                addRoles(mapped,user.getIdToken().getClaims().get("roles"));
                        return mapped;
                    })))
                .logout(logout -> logout.logoutSuccessUrl("/").invalidateHttpSession(true).deleteCookies("JSESSIONID"))
                .exceptionHandling(errors -> errors.defaultAuthenticationEntryPointFor(
                    (request,response,exception) -> response.sendError(401),
                    request -> request.getRequestURI().startsWith(request.getContextPath()+"/api/")))
                .addFilterAfter(new org.springframework.web.filter.OncePerRequestFilter() {
                    @Override
                    protected void doFilterInternal(jakarta.servlet.http.HttpServletRequest request,
                            jakarta.servlet.http.HttpServletResponse response,jakarta.servlet.FilterChain chain)
                            throws jakarta.servlet.ServletException,java.io.IOException {
                        var context = org.springframework.security.core.context.SecurityContextHolder.getContext();
                        if (context.getAuthentication() != null && context.getAuthentication().getPrincipal() instanceof OidcUser user
                            && invalidSession(user,jdbc.getIfAvailable())) {
                            var session = request.getSession(false);
                            if (session != null) session.invalidate();
                            org.springframework.security.core.context.SecurityContextHolder.clearContext();
                        }
                        chain.doFilter(request,response);
                    }
                },org.springframework.security.web.context.SecurityContextHolderFilter.class);
        }
        http
            .authorizeHttpRequests(auth -> auth
                .requestMatchers("/", "/index.html", "/**/*.html", "/**/*.js", "/**/*.css", "/favicon.svg").permitAll()
                .requestMatchers("/actuator/health", "/actuator/info").permitAll()
                .requestMatchers("/session", "/oauth2/authorization/*", "/login/oauth2/code/*").permitAll()
                .requestMatchers("/actuator/metrics/**").hasRole("SDDP_ADMIN")
                .requestMatchers("/api/v1/browser-sessions/**").hasRole("SDDP_ADMIN")
                .requestMatchers(HttpMethod.GET,"/api/v1/projects").authenticated()
                .requestMatchers("/api/v1/projects", "/api/v1/projects/import").hasRole("SDDP_ADMIN")
                .requestMatchers(HttpMethod.POST, "/api/v1/codegen/generate", "/api/v1/codegen/artifact").hasRole("SDDP_ADMIN")
                .requestMatchers("/api/v1/projects/*").access(projectAuthorization)
                .requestMatchers("/api/v1/projects/*/**").access(projectAuthorization)
                .anyRequest().authenticated())
            .oauth2ResourceServer(oauth -> oauth.jwt(jwt -> jwt.jwtAuthenticationConverter(jwtAuthenticationConverter())
                .decoder(decoders.getIfAvailable(() -> org.springframework.security.oauth2.jwt.JwtDecoders.fromIssuerLocation(issuer)))));
        return http.build();
    }

    private boolean invalidSession(OidcUser user,org.springframework.jdbc.core.JdbcTemplate db) {
        var token = user.getIdToken();
        if (token.getExpiresAt()==null || !token.getExpiresAt().isAfter(java.time.Instant.now())) return true;
        if (db==null) return false;
        if (token.getIssuedAt()==null || token.getIssuer()==null) return true;
        return Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from browser_session_revocations
                where issuer=? and subject=? and revoked_at>=?)
            """,Boolean.class,token.getIssuer().toString(),user.getSubject(),java.sql.Timestamp.from(token.getIssuedAt())));
    }

    private Converter<Jwt, ? extends AbstractAuthenticationToken> jwtAuthenticationConverter() {
        JwtGrantedAuthoritiesConverter scopes = new JwtGrantedAuthoritiesConverter();
        return jwt -> {
            Collection<GrantedAuthority> authorities = new ArrayList<>(scopes.convert(jwt));
            addRoles(authorities,jwt.getClaims().get("roles"));
            JwtAuthenticationConverter converter = new JwtAuthenticationConverter();
            converter.setJwtGrantedAuthoritiesConverter(ignored -> authorities);
            return converter.convert(jwt);
        };
    }

    private static void addRoles(Collection<GrantedAuthority> authorities,Object roles) {
        if (roles instanceof Collection<?> values) {
            values.forEach(value -> authorities.add(new SimpleGrantedAuthority("ROLE_" + value)));
        } else if (roles instanceof String value) {
            for (String role : value.split("[, ]+")) if (!role.isBlank()) authorities.add(new SimpleGrantedAuthority("ROLE_" + role));
        }
    }
}
