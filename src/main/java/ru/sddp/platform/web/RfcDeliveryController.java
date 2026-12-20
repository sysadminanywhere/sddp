package ru.sddp.platform.web;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.config.ProjectAccessPolicy;
import ru.sddp.platform.service.DeliveryOpenApiMerge;
import ru.sddp.platform.service.RfcDeliveryAdapters;
import ru.sddp.platform.service.RfcPackageContent;
import tools.jackson.databind.*;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/rfc-reviews/{review}/delivery")
@ConditionalOnProperty(name={"sddp.specifications.enabled","sddp.security.oidc.enabled"},havingValue="true")
public class RfcDeliveryController {
    public record Task(@NotBlank @Size(max=150) String summary,@Size(max=80) String requirement) {}
    public record Draft(Boolean publishGitLab,@NotNull @Size(max=12) List<@NotNull @Valid Task> tasks) {}
    public record Confirmation(@Pattern(regexp="[a-f0-9]{64}") @NotNull String digest) {}
    public record CiCheck(@NotBlank @Size(max=150) String name,
        @NotNull @Pattern(regexp="[A-Za-z0-9][A-Za-z0-9._-]{0,79}") String requirement,
        @NotNull Boolean passed,@NotBlank @Size(max=500) String url) {}
    public record CiReport(@Pattern(regexp="[A-Za-z0-9._-]{1,120}") @NotNull String runId,
        @Pattern(regexp="(?:[a-f0-9]{40}|[a-f0-9]{64})") @NotNull String sha,
        @Pattern(regexp="[a-f0-9]{64}") @NotNull String candidate,
        @NotNull Boolean testsPassed,@Size(max=262144) String openapi,
        @Size(max=50) List<@NotNull @Valid CiCheck> checks) {}
    public enum DeploymentStatus { SUCCEEDED, FAILED, ROLLED_BACK }
    public record Release(@NotBlank @Size(max=120) String runId,
        @NotNull @Pattern(regexp="(?:[a-f0-9]{40}|[a-f0-9]{64})") String sha,
        @NotNull @Pattern(regexp="[a-f0-9]{64}") String candidate,
        @NotBlank @Size(max=120) String version,@NotBlank @Size(max=500) String releaseUrl,
        @NotBlank @Size(max=120) String deploymentId,@NotBlank @Size(max=50) String environment,
        @NotNull DeploymentStatus status,@NotBlank @Size(max=500) String deploymentUrl) {}
    private record Claim(String kind,String marker,JsonNode payload,boolean reconcileOnly,boolean resumeAfterCommit,int attempt) {}

    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final RfcReviewController reviews;
    private final RfcDeliveryAdapters adapters;
    private final TransactionTemplate tx;
    private final ProjectAccessPolicy permissions;
    private final DeliveryOpenApiMerge openApi;
    private final ru.sddp.platform.service.JavaArtifactService artifactBuilder;

    public RfcDeliveryController(JdbcTemplate db,ObjectMapper json,RfcReviewController reviews,
        RfcDeliveryAdapters adapters,TransactionTemplate tx,ProjectAccessPolicy permissions,DeliveryOpenApiMerge openApi,
        ru.sddp.platform.service.JavaArtifactService artifactBuilder) {
        this.db=db;
        this.json=json;
        this.reviews=reviews;
        this.adapters=adapters;
        this.tx=tx;
        this.permissions=permissions;
        this.openApi=openApi;
        this.artifactBuilder=artifactBuilder;
    }

    @GetMapping
    public Map<String,Object> state(@PathVariable UUID projectId,@PathVariable UUID review,Authentication auth) {
        reviews.review(projectId,review);
        var rows=db.queryForList("""
            select id,digest,payload::text as payload,confirmed_at,confirmed_by from rfc_delivery_plans
            where project_id=? and review_id=? order by (confirmed_at is not null) desc,created_at desc limit 1
            """,projectId,review);
        var result=new LinkedHashMap<String,Object>();
        boolean canPublish=permissions.hasPermission(auth,projectId.toString(),"publish");
        boolean available=adapters.available(projectId) && canPublish;
        result.put("available",available);
        result.put("canSkip",canPublish);
        result.put("canBuild",canBuild(auth));
        if (available) result.put("gitProvider",adapters.target().gitProvider());
        if (!rows.isEmpty()) {
            var row=rows.getFirst();
            row.put("payload",json.readTree((String)row.get("payload")));
            result.put("plan",row);
            result.put("actions",db.queryForList("""
                select action_no,kind,payload::text as payload,status,attempts,external_url,diagnostic,source_sha,skipped_by,skipped_at
                from rfc_delivery_actions where plan_id=? order by action_no
                """,row.get("id")).stream().map(action->{
                    action.put("payload",json.readTree((String)action.get("payload")));
                    return action;
                }).toList());
            result.put("ci", db.queryForList("""
                select run_id,source_sha,result::text as result,reported_at from rfc_delivery_ci
                where plan_id=? order by reported_at desc limit 20
                """,row.get("id")).stream().map(run->{
                    run.put("result",json.readTree((String)run.get("result")));
                    return run;
                }).toList());
            result.put("releases",db.queryForList("""
                select payload::text from rfc_release_evidence where plan_id=?
                order by reported_at desc,deployment_id limit 50
                """,String.class,row.get("id")).stream().map(json::readTree).toList());
        }
        return result;
    }

    @PostMapping("/plans/{plan}/releases")
    public JsonNode reportRelease(@PathVariable UUID projectId,@PathVariable UUID review,@PathVariable UUID plan,
                                 @Valid @RequestBody Release report,Authentication auth) {
        if (!permissions.hasPermission(auth,projectId.toString(),"verify-ci"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"CI verification permission required");
        var stored=plan(projectId,review,plan,false);
        var payload=json.readTree((String)stored.get("payload"));
        if (stored.get("confirmed_at")==null || !report.candidate().equals(payload.path("candidate").asText()))
            throw conflict("Release candidate differs from the confirmed delivery");
        var gitlab=repositoryWebOrigin(payload);
        if (!gitlabLink(gitlab,report.releaseUrl()) || !gitlabLink(gitlab,report.deploymentUrl()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Release and deployment links must use the delivery repository");
        var runs=db.queryForList("""
            select c.result::text from rfc_delivery_ci c join rfc_delivery_actions a on a.plan_id=c.plan_id
              and a.kind in ('GITLAB','GITHUB') and a.status='SUCCEEDED' and a.source_sha=c.source_sha
            where c.plan_id=? and c.run_id=? and c.source_sha=?
            """,String.class,plan,report.runId(),report.sha());
        if (runs.isEmpty()) throw conflict("Release requires CI evidence for the published source SHA");
        var ci=json.readTree(runs.getFirst());
        if (!"PASSED".equals(ci.path("tests").asText()) || !"MATCH".equals(ci.path("contract").asText()))
            throw conflict("Release requires passing tests and a matching OpenAPI contract");
        if (!Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from project_environments where project_id=? and code=?)
            """,Boolean.class,projectId,report.environment())))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Deployment environment is not registered in the project");
        var requirements=new TreeSet<String>();
        var failed=new HashSet<String>();
        for (var check : ci.path("checks")) {
            String requirement=check.path("requirement").asText();
            if (check.path("passed").asBoolean()) requirements.add(requirement);
            else failed.add(requirement);
        }
        requirements.removeAll(failed);
        var evidence=(tools.jackson.databind.node.ObjectNode)json.valueToTree(report);
        evidence.set("requirements",json.valueToTree(requirements));
        db.update("""
            insert into rfc_release_evidence(plan_id,run_id,deployment_id,payload)
            values (?,?,?,cast(? as jsonb)) on conflict do nothing
            """,plan,report.runId(),report.deploymentId(),json.writeValueAsString(evidence));
        var saved=json.readTree(db.queryForObject("""
            select payload::text from rfc_release_evidence where plan_id=? and deployment_id=?
            """,String.class,plan,report.deploymentId()));
        if (!saved.equals(evidence)) throw conflict("Deployment receipt already contains different evidence");
        return saved;
    }

    @PostMapping("/plans/{plan}/ci")
    public Map<String,Object> submitCi(@PathVariable UUID projectId,@PathVariable UUID review,@PathVariable UUID plan,
                                      @Valid @RequestBody CiReport report,Authentication auth) {
        if (!permissions.hasPermission(auth,projectId.toString(),"verify-ci"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"CI verification permission required");
        var stored=plan(projectId,review,plan,false);
        var payload=json.readTree((String)stored.get("payload"));
        if (stored.get("confirmed_at")==null || !report.candidate().equals(payload.path("candidate").asText()))
            throw conflict("CI candidate differs from the confirmed delivery");
        var shas=db.queryForList("""
            select source_sha from rfc_delivery_actions where plan_id=? and kind in ('GITLAB','GITHUB') and status='SUCCEEDED'
            """,String.class,plan);
        if (shas.isEmpty() || !report.sha().equals(shas.getFirst()))
            throw conflict("CI SHA differs from the published repository source commit");
        String approved=null;
        for (var file : payload.path("files"))
            if ("openapi.yaml".equals(file.path("path").asText())) approved=file.path("content").asText();
        var result=json.createObjectNode().put("tests",report.testsPassed() ? "PASSED" : "FAILED");
        if (report.checks()!=null && !report.checks().isEmpty()) {
            var linkedRequirements=(Map<?,?>)matrix(projectId,review).get("requirements");
            var gitlab=repositoryWebOrigin(payload);
            for (var check : report.checks()) {
                if (!linkedRequirements.containsKey(check.requirement()) || !gitlabLink(gitlab,check.url()))
                    throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"CI test link must use the delivery repository and a known requirement");
            }
            result.set("checks",json.valueToTree(report.checks()));
        }
        if (approved==null || report.openapi()==null || report.openapi().isBlank()) {
            result.put("contract","MISSING");
        } else {
            try {
                var differences=openApi.differences(approved,report.openapi());
                result.put("contract",differences.isEmpty() ? "MATCH" : "DRIFT");
                result.set("paths",json.valueToTree(differences));
            } catch (IllegalArgumentException | tools.jackson.core.JacksonException ex) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid build OpenAPI");
            }
        }
        var evidence=(tools.jackson.databind.node.ObjectNode)json.valueToTree(report);
        if (report.checks()==null) evidence.remove("checks");
        String digest=hash(json.writeValueAsString(evidence));
        db.update("""
            insert into rfc_delivery_ci(plan_id,run_id,source_sha,payload_digest,result)
            values (?,?,?,?,cast(? as jsonb)) on conflict do nothing
            """,plan,report.runId(),report.sha(),digest,json.writeValueAsString(result));
        String saved=db.queryForObject("select payload_digest from rfc_delivery_ci where plan_id=? and run_id=?",
            String.class,plan,report.runId());
        if (!digest.equals(saved)) throw conflict("CI run already reports different evidence");
        return Map.of("runId",report.runId(),"sha",report.sha(),"result",result);
    }

    private static boolean gitlabLink(URI gitlab,String value) {
        try {
            var url=URI.create(value);
            return "https".equals(url.getScheme()) && gitlab.getHost().equalsIgnoreCase(url.getHost())
                && gitlab.getPort()==url.getPort() && url.getUserInfo()==null;
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    private static URI repositoryWebOrigin(JsonNode payload) {
        var destination=payload.path("destination");
        String base=destination.path("gitlab").asText();
        return URI.create("GITHUB".equals(destination.path("gitProvider").asText()) && "https://api.github.com".equals(base)
            ? "https://github.com" : base);
    }

    @GetMapping("/trace")
    public List<Map<String,Object>> trace(@PathVariable UUID projectId,@PathVariable UUID review) {
        reviews.review(projectId,review);
        return db.queryForList("""
            select r.revision,r.candidate_hash,a.kind,a.status,a.external_url,
                nullif(a.payload->>'requirement','') as requirement,a.payload->>'summary' as summary
            from rfc_reviews r join rfc_delivery_plans p on p.review_id=r.id and p.project_id=r.project_id
            join rfc_delivery_actions a on a.plan_id=p.id
            where r.project_id=? and r.id=? and p.confirmed_at is not null
            order by a.action_no
            """,projectId,review);
    }

    @GetMapping("/matrix")
    public Map<String,Object> matrix(@PathVariable UUID projectId,@PathVariable UUID review) {
        var reviewed=reviews.review(projectId,review);
        var document=json.readTree(db.queryForObject("""
            select document::text from spec_revisions where project_id=? and spec_id=? and version=?
            """,String.class,projectId,reviewed.get("specification_id"),reviewed.get("revision")));
        var operations=db.queryForList("""
            select object_id,operation from change_operations where project_id=? and change_set_id=?
            order by object_id,operation
            """,projectId,reviewed.get("change_set_id"));
        var result=json.valueToTree(reviewed.get("application_result")).path("resolvedIds");
        var requirements=new TreeMap<String,List<Map<String,Object>>>();
        var explained=new HashSet<String>();
        for (var block : document.path("blocks")) {
            String[] fields=block.path("markdown").asText().strip().split("\\s+");
            if (fields.length!=4 || !Set.of("/service","/openapi","/architecture","/mapping").contains(fields[0])
                || !fields[1].equals(reviewed.get("change_set_id").toString())
                || !fields[3].matches("[A-Za-z0-9][A-Za-z0-9._-]{0,79}")) continue;
            String object=fields[2];
            var linked=operations.stream().filter(operation->object.equals(operation.get("object_id").toString())).toList();
            if (!linked.isEmpty()) explained.add(object);
            requirements.computeIfAbsent(fields[3],key->new ArrayList<>()).add(Map.of(
                "block",block.path("id").asText(),"kind",fields[0].substring(1),"object",object,
                "resolvedObject",result.path(object).asText(object),"operations",linked,
                "status",reviewed.get("applied_at")!=null && !linked.isEmpty() ? "APPLIED" : "REFERENCED"));
        }
        var delivery=trace(projectId,review);
        for (var row : delivery)
            if (row.get("requirement") instanceof String requirement)
                requirements.computeIfAbsent(requirement,key->new ArrayList<>());
        return Map.of("revision",reviewed.get("revision"),"candidate",reviewed.get("candidate_hash"),
            "requirements",requirements,"delivery",delivery,"unexplainedOperations",
            operations.stream().filter(row->!explained.contains(row.get("object_id").toString())).toList());
    }

    @GetMapping("/plans/{plan}/package")
    public ResponseEntity<byte[]> developmentPackage(@PathVariable UUID projectId,@PathVariable UUID review,
                                                      @PathVariable UUID plan) throws IOException {
        var stored=plan(projectId,review,plan,false);
        if (stored.get("confirmed_at")==null) throw conflict("Confirm delivery before exporting the package");
        var preview=reviews.deliveryPreview(projectId,review);
        var payload=json.readTree((String)stored.get("payload"));
        var files=new TreeMap<String,String>();
        files.put("rfc.md",preview.files().getFirst().content());
        files.put("architecture.json",preview.files().get(1).content());
        files.put("tasks.json",json.writeValueAsString(payload.path("tasks")));
        for (var file : payload.path("files"))
            if ("openapi.yaml".equals(file.path("path").asText())) files.put("openapi.yaml",file.path("content").asText());
        RfcPackageContent.extract(files.get("rfc.md"),files);
        var mappings=json.createObjectNode();
        for (var row : db.queryForList("""
            select o.object_id,(o.payload->'mappingRules')::text as rules from change_operations o
            join rfc_reviews r on r.project_id=o.project_id and r.change_set_id=o.change_set_id
            where r.project_id=? and r.id=? and o.operation in ('ADD_CONNECTION','UPDATE_MAPPING')
            and jsonb_typeof(o.payload->'mappingRules')='object' order by o.object_id
            """,projectId,review))
            mappings.set(row.get("object_id").toString(),json.readTree((String)row.get("rules")));
        if (!mappings.isEmpty()) files.put("mappings.json",mappings.toPrettyString());
        for (var entry : files.entrySet())
            if (RfcPackageContent.containsSecret(entry.getValue()))
                throw conflict("Possible credential in "+entry.getKey()+". Review the approved source before export.");
        var manifest=json.createObjectNode().put("schemaVersion",2).put("review",review.toString())
            .put("revision",preview.revision()).put("candidate",preview.candidate())
            .put("planDigest",(String)stored.get("digest"));
        var checksums=manifest.putObject("sha256");
        files.forEach((name,content)->checksums.put(name,hash(content)));
        files.put("manifest.json",manifest.toPrettyString());
        var bytes=new ByteArrayOutputStream();
        try (var zip=new ZipOutputStream(bytes,StandardCharsets.UTF_8)) {
            for (var file : files.entrySet()) {
                var entry=new ZipEntry(".specs/RFC-"+review+"/"+file.getKey());
                entry.setTimeLocal(java.time.LocalDateTime.of(2000,1,1,0,0));
                zip.putNextEntry(entry);
                zip.write(file.getValue().getBytes(StandardCharsets.UTF_8));
                zip.closeEntry();
            }
        }
        return ResponseEntity.ok().contentType(MediaType.parseMediaType("application/zip"))
            .header("Content-Disposition","attachment; filename=\"RFC-"+review+".zip\"").body(bytes.toByteArray());
    }

    @PostMapping("/plans")
    public Map<String,Object> draft(@PathVariable UUID projectId,@PathVariable UUID review,
                                     @Valid @RequestBody Draft input,Authentication auth) {
        requirePublish(projectId,auth);
        var files=reviews.deliveryPreview(projectId,review);
        boolean publishGitLab=!Boolean.FALSE.equals(input.publishGitLab());
        if (!publishGitLab && input.tasks().isEmpty())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Select at least one delivery action");
        RfcDeliveryAdapters.Destination destination;
        try {
            destination=adapters.destination(publishGitLab);
        } catch (RfcDeliveryAdapters.RemoteFailure ex) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,ex.getMessage());
        }
        var distinct=input.tasks().stream().map(task->task.summary().strip().toLowerCase(Locale.ROOT)).distinct().count();
        if (distinct!=input.tasks().size()) throw new IllegalArgumentException("Task titles must be distinct");
        var payload=json.createObjectNode().put("candidate",files.candidate()).put("revision",files.revision())
            .put("publishGitLab",publishGitLab);
        var reviewed=reviews.review(projectId,review);
        var applied=json.valueToTree(reviewed.get("application_result"));
        if (applied.path("architectureRevision").isTextual()) {
            var build=payload.putObject("build");
            build.put("architectureRevision",applied.path("architectureRevision").asText())
                .put("environment",(String)reviewed.get("environment"))
                .put("projectName",db.queryForObject("select name from projects where id=?",String.class,projectId))
                .put("generator",artifactBuilder.generatorFingerprint());
        }
        payload.set("destination",json.valueToTree(destination));
        var artifacts=payload.putArray("files");
        if (publishGitLab) {
            files.files().forEach(file->artifacts.add(json.valueToTree(file)));
            String markdown=files.files().getFirst().content();
            if (openApi.hasPatch(markdown)) {
                try {
                    var original=adapters.openApiAt(destination.baseSha());
                    String updated=openApi.merge(original.content(),markdown);
                    if (!updated.equals(original.content()))
                        artifacts.addObject().put("path","openapi.yaml").put("before",original.content())
                            .put("content",updated).put("lastCommit",original.lastCommit());
                } catch (RfcDeliveryAdapters.RemoteFailure ex) {
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,ex.getMessage());
                } catch (tools.jackson.core.JacksonException ex) {
                    throw conflict("Invalid OpenAPI YAML in the reviewed RFC or GitLab");
                } catch (IllegalArgumentException ex) {
                    throw conflict(ex.getMessage());
                }
            }
        }
        payload.set("tasks",json.valueToTree(input.tasks()));
        String text=json.writeValueAsString(payload);
        String digest=hash(text);
        db.update("""
            insert into rfc_delivery_plans(id,project_id,review_id,digest,payload) values (?,?,?,?,cast(? as jsonb))
            on conflict do nothing
            """,UUID.randomUUID(),projectId,review,digest,text);
        return state(projectId,review,auth);
    }

    @GetMapping("/plans/{plan}/build")
    @org.springframework.transaction.annotation.Transactional
    public ResponseEntity<byte[]> pinnedBuild(@PathVariable UUID projectId,@PathVariable UUID review,
                                               @PathVariable UUID plan,Authentication auth) {
        if (!canBuild(auth))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Code generation administrator required");
        var stored=plan(projectId,review,plan,false);
        if (stored.get("confirmed_at")==null) throw conflict("Confirm delivery before building");
        var payload=json.readTree((String)stored.get("payload"));
        var pin=payload.path("build");
        if (!pin.isObject() || !artifactBuilder.generatorFingerprint().equals(pin.path("generator").asText()))
            throw conflict("The pinned generator is unavailable. Prepare a new delivery plan.");
        var preview=reviews.deliveryPreview(projectId,review);
        if (!preview.candidate().equals(payload.path("candidate").asText())
                || preview.revision()!=payload.path("revision").asLong())
            throw conflict("The delivery candidate has changed");
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        if (!Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from architecture_revisions r join projects p on p.id=r.project_id
                where r.project_id=? and r.id=? and p.name=? and r.model=sddp_architecture(r.project_id))
            """,Boolean.class,projectId,UUID.fromString(pin.path("architectureRevision").asText()),pin.path("projectName").asText())))
            throw conflict("The architecture changed since application. Build from a new approved revision.");
        byte[] zip=artifactBuilder.build(new ru.sddp.platform.api.CodegenModels.ArtifactRequest(projectId,
            pin.path("environment").asText(),"sddp.delivery","RfcClient","1.0."+preview.revision()));
        return ResponseEntity.ok().contentType(MediaType.parseMediaType("application/zip"))
            .header("Content-Disposition","attachment; filename=\"RFC-"+review+"-java.zip\"").body(zip);
    }

    private static boolean canBuild(Authentication auth) {
        return auth!=null && auth.getAuthorities().stream().anyMatch(a->"ROLE_SDDP_ADMIN".equals(a.getAuthority()));
    }

    @PostMapping("/plans/{plan}/confirm")
    public Map<String,Object> confirm(@PathVariable UUID projectId,@PathVariable UUID review,@PathVariable UUID plan,
            @Valid @RequestBody Confirmation input,Authentication auth) {
        String actor=requirePublish(projectId,auth);
        tx.executeWithoutResult(status->{
            db.queryForList("select id from rfc_reviews where id=? and project_id=? for update",UUID.class,review,projectId);
            var row=plan(projectId,review,plan,true);
            if (!input.digest().equals(row.get("digest"))) throw conflict("Delivery confirmation hash does not match");
            if (row.get("confirmed_at")!=null) return;
            if (Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from rfc_delivery_plans where review_id=? and confirmed_at is not null)
                """,Boolean.class,review))) throw conflict("A plan for this review is already confirmed");
            var preview=reviews.deliveryPreview(projectId,review);
            var payload=json.readTree((String)row.get("payload"));
            if (!preview.candidate().equals(payload.path("candidate").asText()) || !matchesDestination(payload))
                throw conflict("Delivery candidate or destination changed");
            db.update("update rfc_delivery_plans set confirmed_at=clock_timestamp(),confirmed_by=? where id=?",actor,plan);
            if (payload.path("publishGitLab").asBoolean(true))
                enqueue(plan,review,0,payload.path("destination").path("gitProvider").asText("GITLAB"),
                    json.createObjectNode().put("title","RFC "+review));
            int number=1;
            for (var item : payload.path("tasks")) {
                var task=json.createObjectNode().put("summary",item.path("summary").asText());
                String requirement=item.path("requirement").asText("");
                task.put("requirement",requirement);
                task.put("description","RFC revision "+preview.revision()+" · review "+review
                    +(requirement.isBlank() ? "" : "\nRequirement: "+requirement));
                enqueue(plan,review,number++,payload.path("destination").path("issueProvider").asText("YOUTRACK"),task);
            }
        });
        return state(projectId,review,auth);
    }

    @PostMapping("/plans/{plan}/actions/{number}/run")
    public Map<String,Object> run(@PathVariable UUID projectId,@PathVariable UUID review,@PathVariable UUID plan,
                                      @PathVariable int number,Authentication auth) {
        requirePublish(projectId,auth);
        var stored=plan(projectId,review,plan,false);
        var payload=json.readTree((String)stored.get("payload"));
        if (stored.get("confirmed_at")==null || !matchesDestination(payload)) throw conflict("Confirm the exact delivery destination first");
        Claim claim=tx.execute(status->claim(plan,number));
        if (claim!=null) {
            try {
                Runnable beforeRequest=()->recordMergeRequestAttempt(plan,number,claim);
                var result=switch (claim.kind()) {
                    case "GITLAB" -> adapters.gitlab(payload,claim.marker(),claim.reconcileOnly(),claim.resumeAfterCommit(),beforeRequest);
                    case "GITHUB" -> adapters.github(payload,claim.marker(),claim.reconcileOnly(),claim.resumeAfterCommit(),beforeRequest);
                    case "YOUTRACK" -> adapters.youtrack(claim.payload(),claim.marker(),claim.reconcileOnly());
                    case "JIRA" -> adapters.jira(claim.payload(),claim.marker(),claim.reconcileOnly());
                    default -> throw new IllegalStateException("Unknown delivery action");
                };
                finish(plan,number,claim,result.found() ? "SUCCEEDED" : "UNKNOWN",result.url(),result.sourceSha(),
                    result.found() ? null : "No exact external marker found. Verify in the destination before retrying.");
            } catch (RfcDeliveryAdapters.RemoteFailure ex) {
                finish(plan,number,claim,ex.rejected() && !claim.reconcileOnly() ? "FAILED" : "UNKNOWN",null,null,ex.getMessage());
            } catch (RuntimeException ex) {
                finish(plan,number,claim,"UNKNOWN",null,null,"Delivery result could not be established. Reconcile before continuing.");
            }
        }
        return state(projectId,review,auth);
    }

    public record Skip(@NotBlank @Size(max=2000) String reason) {}

    @PostMapping("/plans/{plan}/actions/{number}/skip")
    public Map<String,Object> skip(@PathVariable UUID projectId,@PathVariable UUID review,@PathVariable UUID plan,
                                   @PathVariable int number,@Valid @RequestBody Skip input,Authentication auth) {
        String identity=publisher(projectId,auth);
        var stored=plan(projectId,review,plan,false);
        if (stored.get("confirmed_at")==null) throw conflict("Confirm delivery before skipping an action");
        int changed=db.update("""
            update rfc_delivery_actions set status='SKIPPED',diagnostic=?,skipped_by=?,skipped_at=clock_timestamp()
            where plan_id=? and action_no=? and status='PENDING' and attempts=0
            """,input.reason().strip(),identity,plan,number);
        if (changed!=1) throw conflict("Only a pending, unattempted action can be skipped");
        return state(projectId,review,auth);
    }

    private Claim claim(UUID plan,int number) {
        var rows=db.queryForList("""
            select kind,marker,payload::text as payload,status,attempts,merge_request_attempted,
                claimed_at < clock_timestamp()-interval '5 minutes' expired
            from rfc_delivery_actions where plan_id=? and action_no=? for update
            """,plan,number);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Delivery action not found");
        var row=rows.getFirst();
        String state=(String)row.get("status");
        if (List.of("SUCCEEDED","SKIPPED").contains(state)) return null;
        if ("RUNNING".equals(state) && !Boolean.TRUE.equals(row.get("expired"))) throw conflict("Delivery action is in progress");
        int attempt=(Integer)row.get("attempts")+1;
        db.update("""
            update rfc_delivery_actions set status='RUNNING',attempts=?,claimed_at=clock_timestamp()
            where plan_id=? and action_no=?
            """,attempt,plan,number);
        return new Claim((String)row.get("kind"),(String)row.get("marker"),json.readTree((String)row.get("payload")),
            "UNKNOWN".equals(state) || "RUNNING".equals(state),!Boolean.TRUE.equals(row.get("merge_request_attempted")),attempt);
    }

    private void recordMergeRequestAttempt(UUID plan,int number,Claim claim) {
        int updated=db.update("""
            update rfc_delivery_actions set merge_request_attempted=true
            where plan_id=? and action_no=? and attempts=? and status='RUNNING'
            """,plan,number,claim.attempt());
        if (updated!=1) throw conflict("Delivery action is no longer claimed");
    }

    private void finish(UUID plan,int number,Claim claim,String state,String url,String sourceSha,String diagnostic) {
        db.update("""
            update rfc_delivery_actions set status=?,external_url=?,source_sha=?,diagnostic=?,completed_at=clock_timestamp()
            where plan_id=? and action_no=? and attempts=?
            """,state,url,sourceSha,diagnostic,plan,number,claim.attempt());
    }

    private void enqueue(UUID plan,UUID review,int number,String kind,JsonNode payload) {
        String marker="sddp-"+hash(review+":"+number+":"+kind).substring(0,32);
        db.update("""
            insert into rfc_delivery_actions(plan_id,action_no,marker,kind,payload,status)
            values (?,?,?,?,cast(? as jsonb),'PENDING')
            """,plan,number,marker,kind,json.writeValueAsString(payload));
    }

    private Map<String,Object> plan(UUID projectId,UUID review,UUID plan,boolean lock) {
        var rows=db.queryForList("""
            select digest,payload::text as payload,confirmed_at from rfc_delivery_plans
            where project_id=? and review_id=? and id=?
            """+(lock ? " for update" : ""),projectId,review,plan);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Delivery plan not found");
        return rows.getFirst();
    }

    private boolean matchesDestination(JsonNode payload) {
        var saved=payload.path("destination");
        var current=adapters.target();
        return current.gitProvider().equals(saved.path("gitProvider").asText("GITLAB"))
            && current.issueProvider().equals(saved.path("issueProvider").asText("YOUTRACK"))
            && current.gitlab().equals(saved.path("gitlab").asText())
            && current.repository().equals(saved.path("repository").asText())
            && current.branch().equals(saved.path("branch").asText())
            && current.youtrack().equals(saved.path("youtrack").asText())
            && current.issueProject().equals(saved.path("issueProject").asText());
    }

    private String requirePublish(UUID projectId,Authentication auth) {
        String identity=publisher(projectId,auth);
        if (!adapters.available(projectId))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Delivery is not configured for this project");
        return identity;
    }

    private String publisher(UUID projectId,Authentication auth) {
        if (!permissions.hasPermission(auth,projectId.toString(),"publish"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Publication permission required");
        if (auth instanceof JwtAuthenticationToken jwt && jwt.getToken().getIssuer()!=null && jwt.getToken().getSubject()!=null)
            return jwt.getToken().getIssuer()+"#"+jwt.getToken().getSubject();
        if (auth!=null && auth.getPrincipal() instanceof OidcUser user && user.getIssuer()!=null)
            return user.getIssuer()+"#"+user.getSubject();
        throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Personal identity required for publication");
    }

    private static String hash(String value) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException ex) { throw new IllegalStateException(ex); }
    }

    private ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT,message); }
}
