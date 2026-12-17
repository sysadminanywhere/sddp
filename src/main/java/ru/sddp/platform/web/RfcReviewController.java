package ru.sddp.platform.web;

import java.util.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.transaction.annotation.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.config.ProjectAccessPolicy;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/rfc-reviews")
@ConditionalOnProperty(name={"sddp.specifications.enabled","sddp.security.oidc.enabled"},havingValue="true")
public class RfcReviewController {
    private static final String POLICY="rfc-review-v1";
    public enum Role { ANALYST, TECH_LEAD }
    public record Submit(@NotNull UUID specification,@Min(1) long revision,@NotNull UUID changeSet,
                         @NotBlank @Size(max=50) String environment) {}
    public record Decision(@NotNull Role role,boolean accepted,@NotBlank @Size(max=2000) String reason) {}
    private final JdbcTemplate db;
    private final ChangeSetController sets;
    private final ProjectAccessPolicy permissions;

    public RfcReviewController(JdbcTemplate db,ChangeSetController sets,ProjectAccessPolicy permissions) {
        this.db=db;
        this.sets=sets;
        this.permissions=permissions;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    @Transactional(isolation=Isolation.REPEATABLE_READ)
    public Map<String,Object> submit(@PathVariable UUID projectId,@Valid @RequestBody Submit input,Authentication auth) {
        String identity=actor(auth);
        lockCandidate(projectId,input.specification(),input.revision(),input.changeSet());
        var health=checkedCandidate(projectId,input.changeSet(),input.revision(),input.environment());
        UUID id=UUID.randomUUID();
        int created=db.update("""
            insert into rfc_reviews(id,project_id,specification_id,revision,change_set_id,environment,candidate_hash,
                policy_version,status,submitted_by) values (?,?,?,?,?,?,?,?,'IN_REVIEW',?) on conflict do nothing
            """,id,projectId,input.specification(),input.revision(),input.changeSet(),input.environment(),
            health.candidate(),POLICY,identity);
        if (created!=1) throw conflict("Candidate already has an open review");
        return review(projectId,id);
    }

    @GetMapping("/{id}")
    public Map<String,Object> review(@PathVariable UUID projectId,@PathVariable UUID id) {
        var rows=db.queryForList("select * from rfc_reviews where project_id=? and id=?",projectId,id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Review not found");
        var result=new LinkedHashMap<>(rows.getFirst());
        result.put("decisions",db.queryForList("""
            select reviewer_role,actor,accepted,reason,decided_at from rfc_review_decisions where review_id=? order by decided_at
            """,id));
        return result;
    }

    @PostMapping("/{id}/decisions")
    @Transactional(isolation=Isolation.REPEATABLE_READ)
    public Map<String,Object> decide(@PathVariable UUID projectId,@PathVariable UUID id,
            @Valid @RequestBody Decision input,Authentication auth) {
        String identity=actor(auth);
        if (!permissions.hasPermission(auth,projectId.toString(),input.role()==Role.ANALYST ? "approve-analyst" : "approve-tech-lead"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Reviewer permission required");
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        var rows=db.queryForList("select * from rfc_reviews where project_id=? and id=? for update",projectId,id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Review not found");
        var row=rows.getFirst();
        if (!"IN_REVIEW".equals(row.get("status")) || !POLICY.equals(row.get("policy_version")))
            throw conflict("Review is closed or its policy changed");
        var set=(UUID)row.get("change_set_id");
        long revision=(Long)row.get("revision");
        lockCandidate(projectId,(UUID)row.get("specification_id"),revision,set);
        var health=checkedCandidate(projectId,set,revision,(String)row.get("environment"));
        if (!health.candidate().equals(row.get("candidate_hash"))) throw conflict("The reviewed candidate changed");
        int inserted=db.update("""
            insert into rfc_review_decisions(review_id,reviewer_role,actor,accepted,reason) values (?,?,?,?,?)
            on conflict do nothing
            """,id,input.role().name(),identity,input.accepted(),input.reason().strip());
        if (inserted!=1) throw conflict("Each role requires a separate reviewer");
        if (!input.accepted()) db.update("update rfc_reviews set status='CHANGES_REQUESTED' where id=?",id);
        else if (db.queryForObject("select count(*) from rfc_review_decisions where review_id=? and accepted",Integer.class,id)==2)
            db.update("update rfc_reviews set status='APPROVED' where id=?",id);
        return review(projectId,id);
    }

    private void lockCandidate(UUID projectId,UUID specification,long revision,UUID set) {
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        if (db.queryForList("select id from specifications where project_id=? and id=? and version=? for update",
            UUID.class,projectId,specification,revision).isEmpty()) throw conflict("The RFC revision changed");
        if (db.queryForList("select id from change_sets where project_id=? and id=? and spec_id=? for update",
            UUID.class,projectId,set,specification).isEmpty()) throw conflict("The change set belongs to a different RFC");
        if (Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from rfc_collaboration_updates where project_id=? and spec_id=? and version=?)
            """,Boolean.class,projectId,specification,revision))) throw conflict("Checkpoint the live draft before review");
    }

    private ChangeSetController.Health checkedCandidate(UUID projectId,UUID set,long revision,String environment) {
        var health=sets.health(projectId,set,environment,revision);
        if (health.findings().stream().anyMatch(entry->"ERROR".equals(entry.finding().severity())))
            throw conflict("Resolve blocking Architecture Health findings before review");
        return health;
    }

    private String actor(Authentication auth) {
        if (auth instanceof JwtAuthenticationToken jwt && jwt.getToken().getIssuer()!=null && jwt.getToken().getSubject()!=null)
            return jwt.getToken().getIssuer()+"#"+jwt.getToken().getSubject();
        if (auth!=null && auth.getPrincipal() instanceof OidcUser user && user.getIssuer()!=null)
            return user.getIssuer()+"#"+user.getSubject();
        throw new ResponseStatusException(HttpStatus.FORBIDDEN,"A verified personal identity is required");
    }

    private ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT,message); }
}
