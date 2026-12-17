package ru.sddp.platform.config;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.security.oauth2.jwt.Jwt;

/** Project-level authorization policy for OIDC requests. */
public class ProjectAccessPolicy {
    public boolean isAllowed(Authentication authentication, String requestUri) {
        return isAllowed(authentication, requestUri, "GET");
    }

    public boolean isAllowed(Authentication authentication, String requestUri, String method) {
        String[] parts = requestUri.split("/");
        if (parts.length < 5) return false;
        String resource = parts.length > 5 ? parts[5] : "";
        boolean read = List.of("GET","HEAD","OPTIONS").contains(method)
            || ("POST".equals(method) && parts.length == 6 && List.of("ir","snapshot").contains(resource));
        String permission = "read";
        if (!read) {
            permission = "specifications".equals(resource) && (parts.length < 8 || !"change-sets".equals(parts[7]))
                ? "edit" : "design";
        }
        return hasPermission(authentication,parts[4],permission);
    }

    public boolean hasPermission(Authentication authentication, String projectId, String permission) {
        if (authentication == null || !authentication.isAuthenticated()) return false;
        if (authentication.getAuthorities().stream().anyMatch(a -> a.getAuthority().equals("ROLE_SDDP_ADMIN"))) return true;
        if (projectId == null) return false;
        if (!(authentication instanceof JwtAuthenticationToken token)) return false;
        Jwt jwt = token.getToken();
        if (jwt.getClaims().containsKey("project_permissions")) {
            Object value = jwt.getClaims().get("project_permissions");
            return value instanceof Map<?,?> projects
                && projects.get(projectId) instanceof Collection<?> permissions && permissions.contains(permission);
        }
        if (!List.of("read","edit","design").contains(permission)) return false;
        Object projects = jwt.getClaims().get("projects");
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
}
