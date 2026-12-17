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
    @GetMapping("/session")
    public ResponseEntity<Map<String,String>> session(Authentication authentication,CsrfToken csrf) {
        String subject = authentication != null && authentication.getPrincipal() instanceof OidcUser user
            ? user.getSubject() : "";
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of(
            "subject",subject,"header",csrf.getHeaderName(),"csrf",csrf.getToken()));
    }
}
