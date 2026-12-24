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
    public enum Role { ANALYST, TECH_LEAD }
    public record Submit(@NotNull UUID specification,@Min(1) long revision,@NotNull UUID changeSet,
                         @NotBlank @Size(max=50) String environment) {}
    public record Decision(@NotNull Role role,boolean accepted,@NotBlank @Size(max=2000) String reason) {}
    public record ExceptionReason(@NotBlank @Size(max=100) String code,@NotBlank @Size(max=512) String source,
                                   @NotBlank @Size(max=2000) String reason) {}
    public record DeliveryFile(String path,String content) {}
    public record DeliveryPreview(UUID review,long revision,String candidate,List<DeliveryFile> files) {}
    private final JdbcTemplate db;
    private final ChangeSetController sets;
    private final ProjectAccessPolicy permissions;
    private final tools.jackson.databind.ObjectMapper json;

    public RfcReviewController(JdbcTemplate db,ChangeSetController sets,ProjectAccessPolicy permissions,
                               tools.jackson.databind.ObjectMapper json) {
        this.db=db;
        this.sets=sets;
        this.permissions=permissions;
        this.json=json;
    }

    @GetMapping
    public List<Map<String,Object>> list(@PathVariable UUID projectId,@RequestParam UUID specification) {
        return db.queryForList("""
            select id,revision,change_set_id,environment,status,applied_at from rfc_reviews
            where project_id=? and specification_id=? order by submitted_at desc limit 30
            """,projectId,specification);
    }

    @GetMapping("/by-service/{service}")
    public List<Map<String,Object>> byService(@PathVariable UUID projectId,@PathVariable UUID service) {
        return db.queryForList("""
            select r.id,r.specification_id,s.title,r.revision,r.environment,r.candidate_hash,r.applied_at
            from rfc_reviews r
            join specifications s on s.project_id=r.project_id and s.id=r.specification_id
            join spec_revisions v on v.project_id=r.project_id and v.spec_id=r.specification_id and v.version=r.revision
            where r.project_id=? and r.applied_at is not null and (
                exists(select 1 from change_operations o where o.project_id=r.project_id and o.change_set_id=r.change_set_id
                    and ? in (o.payload->>'serviceId',o.payload->>'sourceServiceId',o.payload->>'targetServiceId'))
                or exists(select 1 from jsonb_array_elements(v.document->'blocks') as b
                    where (regexp_match(b->>'markdown',
                        '^[[:space:]]*/service[[:space:]]+[^[:space:]]+[[:space:]]+([0-9a-f-]+)[[:space:]]+[^[:space:]]+[[:space:]]*$'))[1]=?)
            )
            order by r.applied_at desc limit 50
            """,projectId,service.toString(),service.toString());
    }

    @PostMapping("/{id}/apply")
    @Transactional
    public Map<String,Object> apply(@PathVariable UUID projectId,@PathVariable UUID id,Authentication auth,
            @RequestHeader(value=ru.sddp.platform.service.EnvironmentService.CONFIRM_HEADER,defaultValue="false") boolean confirm) {
        String identity=actor(auth);
        if (!permissions.hasPermission(auth,projectId.toString(),"design"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Design permission required");
        // READ COMMITTED is intentional. Read the candidate only after getting
        // the project lock, including writes that committed while we waited.
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        var rows=db.queryForList("""
            select *,application_result::text as applied_result from rfc_reviews
            where project_id=? and id=? for update
            """,projectId,id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Review not found");
        var row=rows.getFirst();
        if (!"APPROVED".equals(row.get("status"))) throw conflict("The candidate is not approved");
        if (row.get("applied_result")!=null) return review(projectId,id);
        if (!ChangeSetController.HEALTH_POLICY.equals(row.get("policy_version"))) throw conflict("The review policy changed");
        UUID set=(UUID)row.get("change_set_id");
        long revision=(Long)row.get("revision");
        String environment=(String)row.get("environment");
        lockCandidate(projectId,(UUID)row.get("specification_id"),revision,set);
        var health=checkedCandidate(projectId,set,revision,environment);
        if (!health.candidate().equals(row.get("candidate_hash"))) throw conflict("The reviewed candidate changed");
        db.queryForObject("select set_config('sddp.approved_project',?,true)",String.class,projectId.toString());
        var result=sets.applyOperations(projectId,set,environment,confirm);
        db.update("""
            update rfc_reviews set application_result=cast(? as jsonb),applied_by=?,applied_at=clock_timestamp()
            where project_id=? and id=?
            """,json.writeValueAsString(result),identity,projectId,id);
        return review(projectId,id);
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
            health.candidate(),health.policyVersion(),identity);
        if (created!=1) throw conflict("Candidate already has an open review");
        return review(projectId,id);
    }

    @GetMapping("/{id}")
    public Map<String,Object> review(@PathVariable UUID projectId,@PathVariable UUID id) {
        var rows=db.queryForList("""
            select id,project_id,specification_id,revision,change_set_id,environment,candidate_hash,policy_version,
              status,submitted_by,submitted_at,applied_by,applied_at,application_result::text as application_result
            from rfc_reviews where project_id=? and id=?
            """,projectId,id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Review not found");
        var result=new LinkedHashMap<>(rows.getFirst());
        if (result.get("application_result") instanceof String value) result.put("application_result",json.readTree(value));
        result.put("decisions",db.queryForList("""
            select reviewer_role,actor,accepted,reason,decided_at from rfc_review_decisions where review_id=? order by decided_at
            """,id));
        result.put("recommended_owners",db.queryForList("""
            select distinct owner.service_id,owner.name,owner.url from change_operations o
            join service_owners owner on owner.project_id=o.project_id and owner.service_id::text in
                (o.proposed->>'source',o.proposed->>'target',o.proposed->>'serviceId',o.payload->>'serviceId')
            where o.project_id=? and o.change_set_id=? and (o.environment is null or o.environment=?)
            order by owner.name,owner.service_id
            """,projectId,result.get("change_set_id"),result.get("environment")));
        result.put("exceptions",db.queryForList("""
            select id,actor,reason,candidate_hash,policy_version,finding->>'code' as code,finding->>'source' as source,created_at
            from rfc_review_exceptions where review_id=? order by created_at,id
            """,id));
        return result;
    }

    @PostMapping("/{id}/exceptions")
    @Transactional
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void recordException(@PathVariable UUID projectId,@PathVariable UUID id,
                                @Valid @RequestBody ExceptionReason input,Authentication auth) {
        String identity=actor(auth);
        if (!permissions.hasPermission(auth,projectId.toString(),"approve-tech-lead"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Tech lead permission required");
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        var rows=db.queryForList("select * from rfc_reviews where project_id=? and id=? for update",projectId,id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Review not found");
        var row=rows.getFirst();
        if (!"IN_REVIEW".equals(row.get("status")) || !ChangeSetController.HEALTH_POLICY.equals(row.get("policy_version")))
            throw conflict("Review is closed or its policy changed");
        UUID set=(UUID)row.get("change_set_id");
        long revision=(Long)row.get("revision");
        lockCandidate(projectId,(UUID)row.get("specification_id"),revision,set);
        var health=sets.health(projectId,set,(String)row.get("environment"),revision);
        if (!health.candidate().equals(row.get("candidate_hash"))) throw conflict("The reviewed candidate changed");
        var finding=health.findings().stream().map(ChangeSetController.LocatedFinding::finding)
            .filter(item->item.code().equals(input.code()) && item.source().equals(input.source()))
            .filter(item->!"ERROR".equals(item.severity()) && !"PASSED".equals(item.status())).findFirst()
            .orElseThrow(()->conflict("Only a current nonblocking finding can be recorded as an exception"));
        db.update("""
            insert into rfc_review_exceptions(review_id,actor,reason,candidate_hash,policy_version,finding)
            values (?,?,?,?,?,cast(? as jsonb))
            """,id,identity,input.reason().strip(),health.candidate(),health.policyVersion(),json.writeValueAsString(finding));
    }

    @GetMapping("/{id}/delivery-preview")
    public DeliveryPreview deliveryPreview(@PathVariable UUID projectId,@PathVariable UUID id) {
        var review=review(projectId,id);
        if (!"APPROVED".equals(review.get("status")) || review.get("applied_at")==null)
            throw conflict("Apply an approved candidate before preparing delivery");
        long revision=(Long)review.get("revision");
        UUID specification=(UUID)review.get("specification_id");
        var document=json.readTree(db.queryForObject("""
            select document::text from spec_revisions where project_id=? and spec_id=? and version=?
            """,String.class,projectId,specification,revision));
        var markdown=new StringBuilder().append("<!-- RFC ").append(specification).append(" revision ")
            .append(revision).append(" -->\n\n");
        for (var block : document.path("blocks")) markdown.append(block.path("markdown").asText()).append("\n\n");
        var provenance=json.createObjectNode();
        provenance.put("review",id.toString()).put("revision",revision)
            .put("candidate",(String)review.get("candidate_hash")).put("environment",(String)review.get("environment"));
        provenance.set("application",json.valueToTree(review.get("application_result")));
        String path="docs/rfc/"+specification+"/revision-"+revision+"/"+id;
        return new DeliveryPreview(id,revision,(String)review.get("candidate_hash"),List.of(
            new DeliveryFile(path+".md",markdown.toString()),
            new DeliveryFile(path+".architecture.json",provenance.toPrettyString())));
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
        if (!"IN_REVIEW".equals(row.get("status")) || !ChangeSetController.HEALTH_POLICY.equals(row.get("policy_version")))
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
        if (health.blocksReview())
            throw conflict("Resolve blocking Architecture Health findings before review");
        sets.saveHealth(projectId,health);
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
