package ru.sddp.platform.web;

import java.util.Map;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@ConditionalOnProperty(name={"sddp.security.oidc.enabled","sddp.security.oidc.browser-enabled"},havingValue="true")
public class BrowserSessionController {
    private final org.springframework.jdbc.core.JdbcTemplate db;
    private final String issuer;

    public BrowserSessionController(org.springframework.beans.factory.ObjectProvider<org.springframework.jdbc.core.JdbcTemplate> db,
            @org.springframework.beans.factory.annotation.Value("${sddp.security.oidc.issuer-uri:}") String issuer) {
        this.db=db.getIfAvailable();
        this.issuer=issuer;
    }

    public record Revocation(@jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=255) String subject) {}

    @org.springframework.web.bind.annotation.PostMapping("/api/v1/browser-sessions/revoke")
    @org.springframework.web.bind.annotation.ResponseStatus(org.springframework.http.HttpStatus.NO_CONTENT)
    public void revoke(@jakarta.validation.Valid @org.springframework.web.bind.annotation.RequestBody Revocation payload) {
        db.update("""
            insert into browser_session_revocations(issuer,subject,revoked_at) values (?,?,clock_timestamp())
            on conflict(issuer,subject) do update set revoked_at=greatest(browser_session_revocations.revoked_at,excluded.revoked_at)
            """,issuer,payload.subject());
    }
    @GetMapping("/session")
    public ResponseEntity<Map<String,String>> session(Authentication authentication,CsrfToken csrf) {
        String subject = authentication != null && authentication.getPrincipal() instanceof OidcUser user
            ? user.getSubject() : "";
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of(
            "subject",subject,"header",csrf.getHeaderName(),"csrf",csrf.getToken()));
    }
}
