package ru.sddp.platform.config;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;

/** Project-level authorization policy for OIDC requests. */
public class ProjectAccessPolicy {
    public boolean isAllowed(Authentication authentication, String requestUri) {
        return isAllowed(authentication, requestUri, "GET");
    }

    public boolean isAllowed(Authentication authentication, String requestUri, String method) {
        String[] parts = requestUri.split("/");
        if (parts.length < 5) return false;
        String resource = parts.length > 5 ? parts[5] : "";
        if (("GET".equals(method) || "HEAD".equals(method)) && "rfc-reviews".equals(resource)
                && parts.length==11 && "delivery".equals(parts[7]) && "plans".equals(parts[8])
                && "build".equals(parts[10]))
            return hasPermission(authentication,parts[4],"build");
        boolean read = List.of("GET","HEAD","OPTIONS").contains(method)
            || ("POST".equals(method) && parts.length == 6 && List.of("ir","snapshot","mcp").contains(resource))
            || ("POST".equals(method) && "rfc-reviews".equals(resource) && parts.length==8
                && List.of("decisions","exceptions").contains(parts[7]));
        String permission = "read";
        if (!read) {
            permission = "specifications".equals(resource) && (parts.length < 8 || !"change-sets".equals(parts[7]))
                ? "edit" : "design";
            if ("specifications".equals(resource) && parts.length==10 && "ai-skills".equals(parts[6])
                    && "override".equals(parts[9])) permission="design";
            if ("rfc-reviews".equals(resource) && parts.length>=8 && "delivery".equals(parts[7]))
                permission=parts.length==11 && List.of("ci","releases").contains(parts[10]) ? "verify-ci" : "publish";
        }
        return hasPermission(authentication,parts[4],permission);
    }

    public boolean hasPermission(Authentication authentication, String projectId, String permission) {
        if (authentication == null || !authentication.isAuthenticated()) return false;
        if (isAdministrator(authentication)) return true;
        if (projectId == null) return false;
        Map<String,Object> claims;
        if (authentication instanceof JwtAuthenticationToken token) claims = token.getToken().getClaims();
        else if (authentication.getPrincipal() instanceof OidcUser user) {
            if (user.getIdToken().getExpiresAt() == null ||
                !user.getIdToken().getExpiresAt().isAfter(java.time.Instant.now())) return false;
            claims = user.getIdToken().getClaims();
        } else return false;
        if (claims.containsKey("project_permissions")) {
            Object value = claims.get("project_permissions");
            return value instanceof Map<?,?> projects
                && projects.get(projectId) instanceof Collection<?> permissions && permissions.contains(permission);
        }
        if (!List.of("read","edit","design").contains(permission)) return false;
        Object projects = claims.get("projects");
        if (projects instanceof Collection<?> values) {
            return values.stream().map(String::valueOf).anyMatch(projectId::equals);
        }
        if (projects instanceof String value) {
            return List.of(value.split(",")).stream().map(String::trim).anyMatch(projectId::equals);
        }
        return false;
    }

    public boolean isAllowedForProject(Authentication authentication, String projectId) {
        return hasPermission(authentication,projectId,"design");
    }

    public boolean isAdministrator(Authentication authentication) {
        return authentication != null && authentication.isAuthenticated()
            && authentication.getAuthorities().stream().anyMatch(a -> a.getAuthority().equals("ROLE_SDDP_ADMIN"));
    }
}
