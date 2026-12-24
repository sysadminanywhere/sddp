package ru.sddp.platform.config;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ProjectAccessPolicyTest {
    private static final String PROJECT = "11111111-1111-1111-1111-111111111111";
    private final ProjectAccessPolicy policy = new ProjectAccessPolicy();

    @Test
    void adminCanAccessAnyProject() {
        var token = token(List.of(), List.of(new SimpleGrantedAuthority("ROLE_SDDP_ADMIN")));
        assertTrue(policy.isAllowed(token, "/api/v1/projects/22222222-2222-2222-2222-222222222222/topology"));
    }

    @Test
    void userCanAccessListedProjectOnly() {
        var token = token(List.of(PROJECT), List.of());
        assertTrue(policy.isAllowed(token, "/api/v1/projects/" + PROJECT));
        assertFalse(policy.isAllowed(token, "/api/v1/projects/22222222-2222-2222-2222-222222222222"));
    }

    @Test
    void missingProjectClaimIsDenied() {
        var token = token(List.of(), List.of());
        assertFalse(policy.isAllowed(token, "/api/v1/projects/" + PROJECT + "/services"));
    }

    @Test
    void granularPermissionsRestrictWritesAndLegacyGlobalRoute() {
        var jwt = Jwt.withTokenValue("test-token").header("alg","none").claim("sub","analyst")
            .claim("projects",List.of(PROJECT))
            .claim("project_permissions",java.util.Map.of(PROJECT,List.of("read","edit"))).build();
        var token = new JwtAuthenticationToken(jwt,List.of());
        String base = "/api/v1/projects/"+PROJECT;
        assertTrue(policy.isAllowed(token,base+"/snapshot","POST"));
        assertTrue(policy.isAllowed(token,base+"/specifications/rfc","PATCH"));
        assertFalse(policy.isAllowed(token,base+"/specifications/rfc/change-sets","POST"));
        assertFalse(policy.isAllowed(token,base+"/connections","POST"));
        assertFalse(policy.isAllowedForProject(token,PROJECT));
        assertFalse(policy.hasPermission(token,PROJECT,"approve"));
    }

    @Test
    void designAndPublishingAreIndependentAcrossProjects() {
        String other = "22222222-2222-2222-2222-222222222222";
        var jwt = Jwt.withTokenValue("test-token").header("alg","none").claim("sub","publisher")
            .claim("project_permissions",Map.of(
                PROJECT,List.of("read","design"),
                other,List.of("read","publish","approve-analyst"))).build();
        var token = new JwtAuthenticationToken(jwt,List.of());
        String projectBase = "/api/v1/projects/"+PROJECT;
        String otherBase = "/api/v1/projects/"+other;
        String review = "/rfc-reviews/review";
        assertTrue(policy.isAllowed(token,projectBase+"/change-sets/draft/compensate","POST"));
        assertFalse(policy.isAllowed(token,otherBase+"/change-sets/draft/compensate","POST"));
        assertFalse(policy.isAllowed(token,projectBase+review+"/delivery/confirm","POST"));
        assertTrue(policy.isAllowed(token,otherBase+review+"/delivery/confirm","POST"));
        assertTrue(policy.hasPermission(token,other,"approve-analyst"));
        assertFalse(policy.hasPermission(token,other,"approve-tech-lead"));
        assertFalse(policy.hasPermission(token,PROJECT,"approve-analyst"));
    }

    @Test
    void pinnedBuildRequiresAnExplicitProjectBuildGrantOrAdministrator() {
        var claim = Jwt.withTokenValue("builder").header("alg","none").claim("sub","builder")
            .claim("project_permissions",Map.of(PROJECT,List.of("build"))).build();
        var builder = new JwtAuthenticationToken(claim,List.of());
        var member = token(List.of(PROJECT),List.of());
        var admin = token(List.of(),List.of(new SimpleGrantedAuthority("ROLE_SDDP_ADMIN")));
        String base = "/api/v1/projects/"+PROJECT;
        String route = base+"/rfc-reviews/review/delivery/plans/plan/build";
        assertTrue(policy.isAllowed(builder,route));
        assertTrue(policy.isAllowed(builder,route,"HEAD"));
        assertTrue(policy.isAllowed(admin,route));
        assertFalse(policy.isAllowed(member,route));
        assertFalse(policy.isAllowed(builder,route.replace(PROJECT,"22222222-2222-2222-2222-222222222222")));
        assertFalse(policy.isAllowed(builder,base+"/rfc-reviews/review/delivery"));
        assertFalse(policy.isAllowed(builder,base+"/connections","POST"));
    }

    private JwtAuthenticationToken token(List<String> projects, List<SimpleGrantedAuthority> authorities) {
        var jwt = Jwt.withTokenValue("test-token").header("alg", "none")
            .claim("sub", "user").claim("projects", projects)
            .issuedAt(Instant.now()).expiresAt(Instant.now().plusSeconds(60)).build();
        return new JwtAuthenticationToken(jwt, authorities);
    }
}
