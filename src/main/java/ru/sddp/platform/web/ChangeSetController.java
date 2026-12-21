package ru.sddp.platform.web;

import java.util.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;

import ru.sddp.platform.api.TopologyRequests;
import ru.sddp.platform.service.TopologyWriteService;
import ru.sddp.platform.service.ServiceCatalogService;
import ru.sddp.platform.service.EnvironmentService;
import ru.sddp.platform.service.DevIntegrationDesigner;
import ru.sddp.platform.service.DevIntegrationDesigner.Element;
import ru.sddp.platform.domain.ServiceApi;
import org.springframework.http.HttpStatus;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.security.core.Authentication;
import ru.sddp.platform.config.ProjectAccessPolicy;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import ru.sddp.platform.service.ResourceNotFoundException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@RestController
@RequestMapping("/api/v1/projects/{projectId}")
@ConditionalOnProperty(name="sddp.specifications.enabled", havingValue="true")
public class ChangeSetController {
    private final JdbcTemplate db;
    private final ObjectMapper json;

    private final TopologyWriteService topology;

    private final ServiceCatalogService catalog;
    private final EnvironmentService environments;
    private final ru.sddp.platform.service.ArchitectureImpact architectureImpact;
    private final ru.sddp.platform.service.IntermediateRepresentationBuilder ir;
    private final DevIntegrationDesigner designer;
    private final ObjectProvider<ProjectAccessPolicy> accessPolicy;
    @jakarta.persistence.PersistenceContext
    private jakarta.persistence.EntityManager persistence;
    @org.springframework.beans.factory.annotation.Value("${sddp.architecture.trial-project:}")
    private String trialProject;
    @org.springframework.beans.factory.annotation.Value("${sddp.architecture.idempotency-project:}")
    private String idempotencyProject;

    public ChangeSetController(JdbcTemplate db, ObjectMapper json, TopologyWriteService topology,
                               ServiceCatalogService catalog, EnvironmentService environments,
                               ru.sddp.platform.service.IntermediateRepresentationBuilder ir,
                               ru.sddp.platform.service.ArchitectureImpact architectureImpact,
                               DevIntegrationDesigner designer,ObjectProvider<ProjectAccessPolicy> accessPolicy) {
        this.architectureImpact = architectureImpact;
        this.ir = ir;
        this.catalog = catalog;
        this.environments = environments;
        this.topology = topology;
        this.db = db;
        this.json = json;
        this.designer = designer;
        this.accessPolicy = accessPolicy;
    }

    @ExceptionHandler(ResponseStatusException.class)
    org.springframework.http.ResponseEntity<ApiExceptionHandler.Problem> changeSetProblem(ResponseStatusException failure) {
        return org.springframework.http.ResponseEntity.status(failure.getStatusCode())
            .body(new ApiExceptionHandler.Problem(failure.getStatusCode().value(),failure.getReason()));
    }

    @GetMapping("/specifications/{specId}/change-sets")
    @Transactional
    public List<Map<String,Object>> list(@PathVariable UUID projectId,@PathVariable UUID specId) {
        initializeArchitecture(projectId,specId);
        return db.queryForList("""
            select c.id,c.spec_version,c.created_at,
                case when c.trial_result is not null then 'APPLIED'
                     when c.spec_version<>s.version then 'SUPERSEDED'
                     when b.model<>sddp_architecture(c.project_id) then 'CONFLICTED'
                     when exists(select 1 from rfc_reviews r where r.project_id=c.project_id and r.change_set_id=c.id
                         and r.revision=s.version and r.status='APPROVED' and r.policy_version=?) then 'READY'
                     else 'DRAFT' end as status
            from change_sets c join specifications s on s.project_id=c.project_id and s.id=c.spec_id
            join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.spec_id=? order by c.created_at desc
            """,HEALTH_POLICY,projectId,specId);
    }

    private void initializeArchitecture(UUID projectId, UUID specId) {
        if (!Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from specifications s where s.project_id=? and s.id=?)
              and not exists(select 1 from architecture_revisions r where r.project_id=?)
            """,Boolean.class,projectId,specId,projectId))) return;
        if (db.queryForList("select id from projects where id=? for update",UUID.class,projectId).isEmpty()) return;
        db.update("""
            with initial as materialized (
                select sddp_architecture(?) as model
                where not exists(select 1 from architecture_revisions where project_id=?)
            )
            insert into architecture_revisions(project_id,digest,model)
            select ?,encode(sha256(convert_to(model::text,'UTF8')),'hex'),model from initial
            on conflict(project_id,digest) do nothing
            """,projectId,projectId,projectId);
    }

    @PostMapping("/specifications/{specId}/change-sets")
    @Transactional
    public Map<String,Object> capture(@PathVariable UUID projectId, @PathVariable UUID specId,
                                      @RequestParam long version) {
        var locked = db.queryForList("""
            select p.id from projects p join specifications s on p.id=s.project_id
            where p.id=? and s.id=? and s.version=? for update of p,s
            """,UUID.class,projectId,specId,version);
        if (locked.isEmpty()) throw new ResourceNotFoundException("Current specification revision not found");
        return captureRevision(projectId,specId,version);
    }

    Map<String,Object> captureRevision(UUID projectId,UUID specId,long version) {
        return db.queryForMap("""
            with model as materialized (select sddp_architecture(?) as data),
            baseline as (
                insert into architecture_revisions(project_id,digest,model)
                select ?, encode(sha256(convert_to(data::text,'UTF8')),'hex'),data from model
                on conflict(project_id,digest) do update set digest=excluded.digest
                returning id
            )
            insert into change_sets(project_id,spec_id,spec_version,base_id)
            select ?,?,?,id from baseline
            on conflict(project_id,spec_id,spec_version,base_id) do update set base_id=excluded.base_id
            returning id,base_id,spec_version
            """,projectId,projectId,projectId,specId,version);
    }

    public record Difference(String collection,String id,JsonNode before,JsonNode current,
                             List<String> affectedEnvironments) {}

    private Map<String,SortedSet<String>> contractEnvironments(JsonNode original, JsonNode live) {
        var environmentsByApi = new HashMap<String,SortedSet<String>>();
        for (var model : List.of(original, live)) {
            for (var connection : model.path("connections")) {
                String environment = connection.path("environment").asText("");
                if (environment.isBlank()) continue;
                for (String endpoint : List.of("source_api_id", "target_api_id")) {
                    String apiId = connection.path(endpoint).asText("");
                    if (!apiId.isBlank()) {
                        environmentsByApi.computeIfAbsent(apiId, ignored -> new TreeSet<>()).add(environment);
                    }
                }
            }
        }
        return environmentsByApi;
    }

    @GetMapping("/specifications/{specId}/architecture-blocks/{setId}")
    public JsonNode architectureBlock(@PathVariable UUID projectId,@PathVariable UUID specId,@PathVariable UUID setId,
            @RequestParam String kind,@RequestParam UUID object) {
        String collection = switch (kind) {
            case "service" -> "services";
            case "openapi" -> "apis";
            case "architecture", "mapping" -> "connections";
            default -> throw new IllegalArgumentException("Unknown architecture block kind");
        };
        var rows = db.queryForList("""
            select b.model::text from architecture_revisions b join change_sets c
            on c.project_id=b.project_id and c.base_id=b.id
            where c.project_id=? and c.spec_id=? and c.id=?
            """,String.class,projectId,specId,setId);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Architecture baseline not found");
        var model = json.readTree(rows.getFirst());
        var item = model.path(collection).path(object.toString());
        if (item.isMissingNode()) throw new ResourceNotFoundException("Architecture object not found");
        if ("mapping".equals(kind)) return item.path("mapping_rules");
        if ("architecture".equals(kind)) {
            var result = json.createObjectNode();
            result.set("connection",item);
            result.set("source",model.path("services").path(item.path("source_service_id").asText()));
            result.set("target",model.path("services").path(item.path("target_service_id").asText()));
            return result;
        }
        return item;
    }

    public record RequirementLink(@NotNull UUID connectionId,
        @jakarta.validation.constraints.NotNull
        @jakarta.validation.constraints.Pattern(regexp="[A-Za-z0-9][A-Za-z0-9._-]{0,79}") String requirementKey) {}

    @PostMapping("/specifications/{specId}/connection-requirements")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void linkRequirement(@PathVariable UUID projectId,@PathVariable UUID specId,
                                @Valid @RequestBody RequirementLink link) {
        int written = db.update("""
            insert into connection_requirements(project_id,connection_id,spec_id,requirement_key)
            select s.project_id,c.id,s.id,?
            from specifications s join topology_connections c on c.project_id=s.project_id
            where s.project_id=? and s.id=? and c.id=?
            on conflict (project_id,connection_id,spec_id,requirement_key) do update set requirement_key=excluded.requirement_key
            """,
            link.requirementKey(),projectId,specId,link.connectionId());
        if (written == 0) throw new ResourceNotFoundException("Specification or connection not found");
    }

    @GetMapping("/connections/{connectionId}/requirements")
    public List<Map<String,Object>> linkedRequirements(@PathVariable UUID projectId,@PathVariable UUID connectionId) {
        return db.queryForList("""
            select s.id as spec_id,s.title,r.requirement_key from connection_requirements r
            join specifications s on s.project_id=r.project_id and s.id=r.spec_id
            where r.project_id=? and r.connection_id=? order by s.title,r.requirement_key
            """,projectId,connectionId);
    }

    @PostMapping("/change-sets/{id}/rebase")
    @Transactional(isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public Map<String,Object> rebase(@PathVariable UUID projectId,@PathVariable UUID id,
                                    @RequestParam(required=false) Set<UUID> discard) {
        db.queryForList("select id from projects where id=? for update", UUID.class, projectId);
        lock(projectId,id);
        requireDraft(projectId,id);
        var source = db.queryForMap("""
            select c.spec_id,c.spec_version,b.model::text as original,sddp_architecture(c.project_id)::text as live
            from change_sets c join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,projectId,id);
        var original = json.readTree((String)source.get("original"));
        var live = json.readTree((String)source.get("live"));
        var storedOperations = db.queryForList("""
            select object_id,operation,environment,ai_run_id,payload::text as data,proposed::text as projection
            from change_operations where project_id=? and change_set_id=?
            order by case operation when 'ADD_API_VERSION' then 0 when 'DELETE_API_VERSION' then 2 else 1 end, object_id
            """,projectId,id);
        Set<UUID> omitted = discard == null ? Set.of() : discard;
        if (!storedOperations.stream().map(row -> row.get("object_id")).collect(java.util.stream.Collectors.toSet())
                .containsAll(omitted)) {
            throw new IllegalArgumentException("Only operations in this change set can be discarded");
        }
        var operations = storedOperations.stream()
            .filter(row -> !omitted.contains(row.get("object_id"))).toList();
        for (var operation : operations) {
            var projection = json.readTree((String)operation.get("projection"));
            var payload = json.readTree((String)operation.get("data"));
            checkReference(original,live,"connections",operation.get("object_id").toString());
            if ("DELETE_API_VERSION".equals(operation.get("operation")))
                checkReference(original,live,"apis",operation.get("object_id").toString());
            for (String field : List.of("source","target","serviceId"))
                checkReference(original,live,"services",projection.path(field).asText(""));
            for (String field : List.of("sourceApiId","targetApiId","baseApiId","previousTargetApiId"))
                checkReference(original,live,"apis",projection.path(field).asText(""));
            checkReference(original,live,"apis",payload.path("apiId").asText(""));
            checkReference(original,live,"apis",payload.path("expectedTargetApiId").asText(""));
            String environment = (String)operation.get("environment");
            if (environment != null) {
                for (String key : original.path("environments").propertyNames()) {
                    if (environment.equals(original.path("environments").path(key).path("code").asText()))
                        checkReference(original,live,"environments",key);
                }
            }
        }
        var destination = capture(projectId,(UUID)source.get("spec_id"),(Long)source.get("spec_version"));
        UUID newId = (UUID)destination.get("id");
        if (id.equals(newId)) {
            if (!omitted.isEmpty()) throw new ResponseStatusException(HttpStatus.CONFLICT,"The baseline has not changed");
            return destination;
        }
        if (Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from change_operations where project_id=? and change_set_id=?)
            """,Boolean.class,projectId,newId)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Destination already has proposals");
        for (var operation : operations) {
            UUID key = (UUID)operation.get("object_id");
            String data = (String)operation.get("data");
            if ("ADD_DEV_INTEGRATION".equals(operation.get("operation"))) {
                storeDesign(projectId,newId,key,readDesignPlan(data));
                continue;
            }
            var next = switch ((String)operation.get("operation")) {
                case "ADD_API_VERSION" -> new Operation(key,null,null,null,json.readValue(data,Version.class));
                case "ADD_CONNECTION" -> new Operation(key,null,json.readValue(data,TopologyRequests.CreateConnectionRequest.class),null,null);
                case "UPDATE_MAPPING" -> new Operation(key,null,null,json.readValue(data,TopologyRequests.UpdateConnectionMappingRequest.class),null);
                case "REBIND_TARGET" -> new Operation(key,json.readValue(data,TopologyRequests.RebindTargetVersionRequest.class),null,null,null);
                case "DELETE_CONNECTION", "DELETE_API_VERSION" -> new Operation(key,null,null,null,null,
                    Deletion.valueOf((String)operation.get("operation")));
                default -> throw new IllegalStateException("Unknown draft operation");
            };
            propose(projectId,newId,next);
            if (operation.get("ai_run_id")!=null) db.update("""
                update change_operations set ai_run_id=? where project_id=? and change_set_id=? and object_id=?
                """,operation.get("ai_run_id"),projectId,newId,key);
        }
        return destination;
    }

    private void checkReference(JsonNode original,JsonNode live,String collection,String id) {
        if (!id.isEmpty() && !original.path(collection).path(id).equals(live.path(collection).path(id)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Changed reference /"+collection+"/"+id);
    }

    public record Version(@NotNull UUID serviceId, @NotNull UUID apiId,
                          @NotNull @Valid TopologyRequests.CreateApiVersionRequest request) {}
    public enum Deletion { DELETE_CONNECTION, DELETE_API_VERSION }

    public record Operation(@NotNull UUID connectionId,
                            @Valid TopologyRequests.RebindTargetVersionRequest rebind,
                            @Valid TopologyRequests.CreateConnectionRequest connection,
                            @Valid TopologyRequests.UpdateConnectionMappingRequest mapping,
                            @Valid Version version, Deletion deletion) {
        Operation(UUID connectionId, TopologyRequests.RebindTargetVersionRequest rebind,
                  TopologyRequests.CreateConnectionRequest connection,
                  TopologyRequests.UpdateConnectionMappingRequest mapping, Version version) {
            this(connectionId,rebind,connection,mapping,version,null);
        }
    }

    public record AiOperations(@NotNull UUID run,@jakarta.validation.constraints.Min(1) long revision,
                               @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=50) String environment,
                               @jakarta.validation.constraints.NotEmpty @jakarta.validation.constraints.Size(max=20)
                               List<@NotNull @Valid Operation> operations) {}

    public record DesignRfcSource(@NotNull UUID id,@jakarta.validation.constraints.Min(1) long revision) {}
    public enum DesignGraphKind { SERVICE, CONNECTION }
    public record DesignGraphSource(@NotNull DesignGraphKind kind,@NotNull UUID id) {}

    public record DesignPrompt(@jakarta.validation.constraints.Min(1) long revision,
                               @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=4000)
                               String prompt, boolean allowRemote,
                               @jakarta.validation.constraints.Size(max=3) List<@NotNull @Valid DesignRfcSource> rfcs,
                               @jakarta.validation.constraints.Size(max=3) List<@NotNull UUID> apiContracts,
                               @jakarta.validation.constraints.Size(max=4000) String clarification,
                               @jakarta.validation.constraints.Size(max=50) String environment,
                               @jakarta.validation.constraints.Size(max=3) List<@NotNull @jakarta.validation.constraints.Pattern(
                                   regexp="[a-z0-9][a-z0-9-]{0,79}") String> knowledgeEntries,
                               @jakarta.validation.constraints.Size(max=3) List<@NotNull @Valid DesignGraphSource> graphSources) {}

    public record DesignDraft(@jakarta.validation.constraints.Min(1) long revision,
                              @NotNull @Valid DevIntegrationDesigner.Design design,
                              Set<@NotNull Element> accepted) {
        public DesignDraft(long revision,DevIntegrationDesigner.Design design) {
            this(revision,design,null);
        }

        DevIntegrationDesigner.Plan plan() {
            return new DevIntegrationDesigner.Plan(design,accepted);
        }
    }

    @PostMapping("/change-sets/{id}/design-preview")
    public JsonNode suggestDesign(@PathVariable UUID projectId,@PathVariable UUID id,
                                                         @Valid @RequestBody DesignPrompt input,Authentication auth) {
        var model=requireCurrentDesignDraft(projectId,id,input.revision());
        String environment=environments.require(projectId,input.environment()==null ? "DEV" : input.environment()).getCode();
        var rfcs=input.rfcs()==null ? List.<DesignRfcSource>of() : input.rfcs();
        var apis=input.apiContracts()==null ? List.<UUID>of() : input.apiContracts();
        var knowledge=input.knowledgeEntries()==null ? List.<String>of() : input.knowledgeEntries();
        var graph=input.graphSources()==null ? List.<DesignGraphSource>of() : input.graphSources();
        var policy=accessPolicy.getIfAvailable();
        if ((!rfcs.isEmpty() || !apis.isEmpty() || !knowledge.isEmpty() || !graph.isEmpty())
                && policy!=null && !policy.hasPermission(auth,projectId.toString(),"read"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"Read permission is required for design sources");
        var sources=new ArrayList<DevIntegrationDesigner.DesignSource>();
        for (var rfc : new LinkedHashSet<>(rfcs)) sources.add(designRfcSource(projectId,rfc));
        for (UUID apiId : new LinkedHashSet<>(apis)) {
            var api=model.path("apis").path(apiId.toString());
            if (api.isMissingNode()) throw new ResourceNotFoundException("API contract not found in the project baseline");
            var contract=json.createObjectNode();
            for (String field : List.of("name","version","pattern","description","request_schema","response_schema",
                    "http_operation","event_operation")) {
                if (api.hasNonNull(field)) contract.set(field,api.get(field));
            }
            var reference=new DevIntegrationDesigner.SourceReference("API",apiId.toString(),api.path("name").asText(),
                api.path("version").asText());
            sources.add(new DevIntegrationDesigner.DesignSource(reference,"API contract "+apiId+"\n"+contract.toPrettyString()));
        }
        for (String slug : new LinkedHashSet<>(knowledge)) sources.add(designKnowledgeSource(projectId,slug));
        for (var item : new LinkedHashSet<>(graph)) sources.add(designGraphSource(model,environment,item));
        var proposal=designer.suggest(input.prompt(),input.allowRemote(),model,sources,input.clarification(),environment);
        requireCurrentDesignDraft(projectId,id,input.revision());
        return proposal;
    }

    private DevIntegrationDesigner.DesignSource designRfcSource(UUID projectId,DesignRfcSource source) {
        var rows=db.queryForList("""
            select s.title,r.document::text as document
            from specifications s join spec_revisions r on r.project_id=s.project_id and r.spec_id=s.id
            where s.project_id=? and s.id=? and r.version=?
            """,projectId,source.id(),source.revision());
        if (rows.isEmpty()) throw new ResourceNotFoundException("RFC revision not found in the project");
        var row=rows.getFirst();
        var context=new StringBuilder("RFC "+source.id()+" revision "+source.revision()+"\n"+row.get("title"));
        for (var block : json.readTree((String)row.get("document")).path("blocks")) {
            context.append("\n\n").append(block.path("markdown").asText());
            if (context.length()>DevIntegrationDesigner.SOURCE_LIMIT) break;
        }
        return new DevIntegrationDesigner.DesignSource(new DevIntegrationDesigner.SourceReference(
            "RFC",source.id().toString(),(String)row.get("title"),Long.toString(source.revision())),context.toString());
    }

    private DevIntegrationDesigner.DesignSource designKnowledgeSource(UUID projectId,String slug) {
        var rows=db.queryForList("""
            select kind,title,content from project_knowledge
            where project_id=? and slug=? and kind in ('GLOSSARY','STANDARD')
            """,projectId,slug);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Knowledge entry not found in the project");
        var row=rows.getFirst();
        String kind=(String)row.get("kind"), title=(String)row.get("title");
        return new DevIntegrationDesigner.DesignSource(new DevIntegrationDesigner.SourceReference(kind,slug,title,null),
            kind+" "+slug+"\n"+title+"\n\n"+row.get("content"));
    }

    private DevIntegrationDesigner.DesignSource designGraphSource(JsonNode model,String environment,DesignGraphSource source) {
        String id=source.id().toString();
        var services=model.path("services");
        if (source.kind()==DesignGraphKind.SERVICE) {
            var service=services.path(id);
            if (service.isMissingNode()) throw new ResourceNotFoundException("Service not found in the project baseline");
            String name=service.path("name").asText();
            return new DevIntegrationDesigner.DesignSource(new DevIntegrationDesigner.SourceReference("SERVICE",id,name,null),
                "Service "+id+"\n"+name+" · "+service.path("service_type").asText()+"\n"+service.path("description").asText(""));
        }
        var connection=model.path("connections").path(id);
        if (!environment.equals(connection.path("environment").asText()))
            throw new ResourceNotFoundException("Connection not found in the selected environment baseline");
        String from=connection.path("source_service_id").asText();
        String to=connection.path("target_service_id").asText();
        String label=services.path(from).path("name").asText()+" → "+services.path(to).path("name").asText();
        var summary=json.createObjectNode();
        for (String field : List.of("source_service_id","target_service_id","source_api_id","target_api_id","transport_type"))
            if (connection.hasNonNull(field)) summary.set(field,connection.get(field));
        return new DevIntegrationDesigner.DesignSource(new DevIntegrationDesigner.SourceReference("CONNECTION",id,label,environment),
            "Connection "+id+"\n"+label+" · "+environment+"\n"+summary.toPrettyString());
    }

    @PostMapping("/change-sets/{id}/design-match")
    public List<DevIntegrationDesigner.Match> matchDesign(@PathVariable UUID projectId,@PathVariable UUID id,
                                                          @Valid @RequestBody DesignDraft input) {
        environments.require(projectId,input.design().environmentCode());
        var matches=designer.match(projectId,requireCurrentDesignDraft(projectId,id,input.revision()),input.plan());
        var operations=db.queryForList("""
            select object_id,operation from change_operations where project_id=? and change_set_id=?
            """,projectId,id);
        return matches.stream().map(match -> {
            if (match.kind()==DevIntegrationDesigner.MatchKind.CONFLICT
                    || match.kind()==DevIntegrationDesigner.MatchKind.REJECTED) return match;
            boolean occupied=operations.stream().anyMatch(op ->
                ("connection".equals(match.object()) && ("ADD_DEV_INTEGRATION".equals(op.get("operation"))
                    || Objects.equals(match.id(),op.get("object_id"))))
                || ("api".equals(match.object()) && Objects.equals(match.id(),op.get("object_id"))
                    && "DELETE_API_VERSION".equals(op.get("operation"))));
            boolean duplicateVersion="api".equals(match.object()) && match.kind()==DevIntegrationDesigner.MatchKind.UPDATE
                && hasDraftVersion(projectId,id,input.design().targetServiceId(),input.design().apiName().trim(),
                    input.design().apiVersion().trim());
            return occupied || duplicateVersion ? new DevIntegrationDesigner.Match(match.object(),DevIntegrationDesigner.MatchKind.CONFLICT,
                match.id(),match.label(),"DRAFT_OPERATION",null,null) : match;
        }).toList();
    }

    @PostMapping("/change-sets/{id}/design")
    @Transactional(isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public Health stageDesign(@PathVariable UUID projectId,@PathVariable UUID id,
                              @Valid @RequestBody DesignDraft input) {
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        lock(projectId,id);
        db.queryForList("""
            select s.id from specifications s join change_sets c on c.project_id=s.project_id and c.spec_id=s.id
            where c.project_id=? and c.id=? for update of s
            """,UUID.class,projectId,id);
        requireCurrentDesignDraft(projectId,id,input.revision());
        var plan=input.plan();
        UUID connection=plan.accepted().contains(Element.CONNECTION) ? plan.design().connectionId() : null;
        storeDesign(projectId,id,connection==null ? UUID.randomUUID() : connection,plan);
        checkDeletedApiDependencies(projectId,id,deletedApis(projectId,id));
        return runHealth(projectId,id,plan.design().environmentCode(),input.revision());
    }

    private JsonNode requireCurrentDesignDraft(UUID projectId,UUID id,long revision) {
        requireChangeSet(projectId,id);
        requireDraft(projectId,id);
        var model=db.queryForObject("""
            select case when s.version=? and c.spec_version=s.version and b.model=sddp_architecture(c.project_id)
                then b.model::text end
            from change_sets c join specifications s on s.project_id=c.project_id and s.id=c.spec_id
            join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,String.class,revision,projectId,id);
        if (model==null)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The RFC or architecture changed. Capture a fresh baseline.");
        return json.readTree(model);
    }

    private JsonNode designBaseline(UUID projectId,UUID id) {
        return json.readTree(db.queryForObject("""
            select b.model::text from change_sets c join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,String.class,projectId,id));
    }

    private DevIntegrationDesigner.Plan readDesignPlan(String payload) {
        var stored=json.readTree(payload);
        if (stored.has("design")) return json.treeToValue(stored,DevIntegrationDesigner.Plan.class);
        return new DevIntegrationDesigner.Plan(json.treeToValue(stored,DevIntegrationDesigner.Design.class),null);
    }

    private void storeDesign(UUID projectId,UUID id,UUID operation,DevIntegrationDesigner.Plan plan) {
        String environment=environments.require(projectId,plan.design().environmentCode()).getCode();
        var model=designBaseline(projectId,id);
        var projection=designer.project(projectId,operation,plan,model);
        tools.jackson.databind.node.ObjectNode proposed;
        if (projection.edge()!=null) proposed=json.valueToTree(projection.edge());
        else {
            proposed=json.createObjectNode().put("id",operation.toString()).put("hasConnection",false);
            if (projection.sourceId()!=null) proposed.put("source",projection.sourceId().toString());
            if (projection.targetId()!=null) proposed.put("target",projection.targetId().toString());
            if (projection.apiId()!=null) proposed.put("targetApiId",projection.apiId().toString());
        }
        proposed.set("design",json.valueToTree(plan.design()));
        proposed.set("matches",json.valueToTree(projection.matches()));
        var api=projection.api();
        if (api!=null) {
            UUID serviceId=api.getService().getId();
            if (hasDraftVersion(projectId,id,serviceId,api.getName(),api.getVersion()))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"This Change Set already proposes that API version");
            proposed.set("versionDraft",json.valueToTree(new ru.sddp.platform.api.ApiModels.ServiceApiResponse(
                projection.apiId(),serviceId,api.getName(),api.getVersion(),api.getDescription(),api.getPattern().name(),
                api.getRequestSchema(),api.getResponseSchema(),null,api.getHttpOperation(),api.getEventOperation())));
            if (plan.design().targetApiId()!=null)
                proposed.put("baseApiId",plan.design().targetApiId().toString());
        }
        if (projection.edge()!=null && plan.design().connectionId()!=null) {
            var oldTarget=model.path("connections").path(operation.toString()).path("target_api_id");
            if (oldTarget.isTextual()) proposed.set("previousTargetApiId",oldTarget);
        }
        if (db.update("""
            insert into change_operations(project_id,change_set_id,object_id,environment,operation,payload,proposed)
            values (?,?,?,?,'ADD_DEV_INTEGRATION',cast(? as jsonb),cast(? as jsonb)) on conflict do nothing
            """,projectId,id,operation,environment,json.writeValueAsString(plan),json.writeValueAsString(proposed))!=1)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The Change Set already has an AI design or an operation for this connection");
    }

    private boolean hasDraftVersion(UUID projectId,UUID id,UUID serviceId,String name,String version) {
        return Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from change_operations o
              cross join lateral (select coalesce(o.proposed->'versionDraft',o.proposed) as api) d
              where o.project_id=? and o.change_set_id=? and o.operation in ('ADD_API_VERSION','ADD_DEV_INTEGRATION')
                and d.api->>'serviceId'=? and d.api->>'name'=? and d.api->>'version'=?)
            """,Boolean.class,projectId,id,serviceId.toString(),name,version));
    }

    @PostMapping("/change-sets/{id}/ai-operations")
    @Transactional(isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public Health stageAiOperations(@PathVariable UUID projectId,@PathVariable UUID id,
                                    @Valid @RequestBody AiOperations input) {
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        lock(projectId,id);
        requireDraft(projectId,id);
        if (db.queryForList("""
            select s.id from change_sets c
              join specifications s on s.project_id=c.project_id and s.id=c.spec_id
              join rfc_ai_runs r on r.project_id=c.project_id and r.specification_id=c.spec_id
              where c.project_id=? and c.id=? and r.id=? and r.revision=s.version
                and c.spec_version=s.version and s.version=? and r.status='PREVIEW' for update of s
            """,UUID.class,projectId,id,input.run(),input.revision()).isEmpty()) {
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The AI run, change set and current RFC revision must match");
        }
        String environment=environments.require(projectId,input.environment()).getCode();
        var ordered=input.operations().stream().sorted(Comparator.comparingInt(operation->
            operation.version()!=null ? 0 : operation.deletion()==Deletion.DELETE_API_VERSION ? 2 : 1)).toList();
        for (var operation : ordered) {
            propose(projectId,id,operation);
            int written=db.update("""
                update change_operations set ai_run_id=? where project_id=? and change_set_id=? and object_id=?
                  and (environment is null or environment=?)
                """,input.run(),projectId,id,operation.connectionId(),environment);
            if (written!=1) throw new ResponseStatusException(HttpStatus.CONFLICT,"AI operations must share the selected environment");
        }
        return runHealth(projectId,id,environment,input.revision());
    }

    private ServiceApi plan(UUID projectId, Version v) {
        return catalog.planVersion(projectId, v.serviceId(), v.apiId(), v.request());
    }

    private Map<UUID,ServiceApi> drafts(UUID projectId, UUID id) {
        var result = new HashMap<UUID,ServiceApi>();
        for (var row : db.queryForList("""
                select object_id,payload::text as data from change_operations
                where project_id=? and change_set_id=? and operation='ADD_API_VERSION'
                """,projectId,id)) {
            var v = json.readValue((String)row.get("data"),Version.class);
            result.put((UUID)row.get("object_id"),plan(projectId,v));
        }
        return result;
    }

    private void lock(UUID projectId, UUID id) {
        if (db.queryForList("select id from change_sets where project_id=? and id=? for update",
                UUID.class, projectId,id).isEmpty()) throw new ResourceNotFoundException("Change set not found");
    }

    private void requireDraft(UUID projectId, UUID id) {
        if (Boolean.TRUE.equals(db.queryForObject("""
            select s.trial_result is not null or exists(select 1 from rfc_reviews r
              where r.project_id=s.project_id and r.change_set_id=s.id and r.status='APPROVED')
            from change_sets s where s.project_id=? and s.id=?
            """,Boolean.class,projectId,id)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The change set is approved or already applied");
    }

    @PostMapping("/change-sets/{id}/trial-apply")
    @Transactional
    public JsonNode trialApply(@PathVariable UUID projectId,@PathVariable UUID id) {
        var projects = db.queryForList("select id::text from projects where id=? for update",String.class,projectId);
        if (trialProject.isBlank() || projects.isEmpty() || !trialProject.equals(projects.getFirst()))
            throw new ResourceNotFoundException("Trial application is disabled for this project");
        lock(projectId,id);
        var prior = db.queryForObject("select trial_result::text from change_sets where project_id=? and id=?",
            String.class,projectId,id);
        if (prior != null) return json.readTree(prior);
        requireDraft(projectId,id);
        return applyOperations(projectId,id,"DEV",false);
    }

    // Called with project and change-set locks held inside the review transaction.
    JsonNode applyOperations(UUID projectId,UUID id,String environment,boolean confirmProtected) {
        var targetEnvironment=environments.requireWritable(projectId,environment,confirmProtected).getCode();
        var operations = db.queryForList("""
            select object_id,operation,environment,payload::text as data from change_operations
            where project_id=? and change_set_id=?
            order by case operation when 'ADD_API_VERSION' then 0 when 'DELETE_API_VERSION' then 2 else 1 end, object_id
            """,projectId,id);
        if (operations.isEmpty() || operations.stream().anyMatch(row->row.get("environment") != null
                && !targetEnvironment.equals(row.get("environment"))))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"A nonempty change set for the selected environment is required");
        var expected = comparableIr(previewIr(projectId,id,targetEnvironment));
        var ids = new HashMap<UUID,UUID>();
        for (var operation : operations) {
            UUID key = (UUID)operation.get("object_id");
            String data = (String)operation.get("data");
            switch ((String)operation.get("operation")) {
                case "ADD_DEV_INTEGRATION" -> ids.putAll(designer.apply(projectId,key,
                    readDesignPlan(data),designBaseline(projectId,id),confirmProtected));
                case "ADD_API_VERSION" -> {
                    var version = json.readValue(data,Version.class);
                    ids.put(key,catalog.createApiVersion(projectId,version.serviceId(),version.apiId(),version.request()).id());
                }
                case "ADD_CONNECTION" -> {
                    var c = json.readValue(data,TopologyRequests.CreateConnectionRequest.class);
                    UUID sourceApi = c.sourceApiId() == null ? null : ids.getOrDefault(c.sourceApiId(),c.sourceApiId());
                    var request = new TopologyRequests.CreateConnectionRequest(targetEnvironment,c.sourceServiceId(),c.targetServiceId(),
                        sourceApi,ids.getOrDefault(c.targetApiId(),c.targetApiId()),c.transportType(),c.connectionSettings(),c.mappingRules());
                    ids.put(key,topology.addConnection(projectId,request,confirmProtected).id());
                }
                case "REBIND_TARGET" -> topology.rebindTargetVersion(projectId,key,
                    json.readValue(data,TopologyRequests.RebindTargetVersionRequest.class),confirmProtected);
                case "UPDATE_MAPPING" -> topology.updateConnectionMapping(projectId,key,
                    json.readValue(data,TopologyRequests.UpdateConnectionMappingRequest.class).mappingRules(),confirmProtected);
                case "DELETE_CONNECTION" -> topology.deleteConnection(projectId,key,confirmProtected);
                case "DELETE_API_VERSION" -> {
                    persistence.flush();
                    catalog.deleteApi(projectId,UUID.fromString(json.readTree(data).path("serviceId").asText()),key);
                }
                default -> throw new IllegalStateException("Unknown draft operation");
            }
        }
        persistence.flush();
        if (!expected.equals(comparableIr(ir.build(projectId,targetEnvironment))))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Applied IR differs from the preview");
        UUID appliedRevision = db.queryForObject("""
            with applied as materialized (select sddp_architecture(?) as model)
            insert into architecture_revisions(project_id,digest,model)
            select ?,encode(sha256(convert_to(model::text,'UTF8')),'hex'),model from applied
            on conflict(project_id,digest) do update set digest=excluded.digest
            returning id
            """,UUID.class,projectId,projectId);
        JsonNode result = json.valueToTree(Map.of("environment",targetEnvironment,"resolvedIds",ids,
            "irVerified",true,"architectureRevision",appliedRevision));
        db.update("update change_sets set trial_result=cast(? as jsonb) where project_id=? and id=?",
            json.writeValueAsString(result),projectId,id);
        return result;
    }

    @PostMapping("/change-sets/{id}/compensate")
    @Transactional
    public Map<String,Object> compensate(@PathVariable UUID projectId,@PathVariable UUID id) {
        db.queryForList("select id from projects where id=? for update",UUID.class,projectId);
        lock(projectId,id);
        var source = db.queryForMap("""
            select c.spec_id,s.version,b.model::text as original,a.model::text as applied,
                   (c.trial_result->'resolvedIds')::text as resolved,
                   sddp_architecture(c.project_id)::text as live
            from change_sets c join specifications s on s.project_id=c.project_id and s.id=c.spec_id
            join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            left join architecture_revisions a on a.project_id=c.project_id
                and a.id=(c.trial_result->>'architectureRevision')::uuid
            where c.project_id=? and c.id=?
            """,projectId,id);
        if (source.get("applied")==null)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The applied architecture revision is unavailable");
        var original = json.readTree((String)source.get("original"));
        var applied = json.readTree((String)source.get("applied"));
        var live = json.readTree((String)source.get("live"));
        var resolved = json.readTree((String)source.get("resolved"));
        var rows = db.queryForList("""
            select object_id,operation from change_operations where project_id=? and change_set_id=?
            order by (operation='ADD_API_VERSION'), object_id
            """,projectId,id);
        var inverse = new ArrayList<Operation>();
        for (var row : rows) {
            UUID key = (UUID)row.get("object_id");
            String operation = (String)row.get("operation");
            if (Set.of("ADD_CONNECTION","ADD_API_VERSION").contains(operation)) {
                UUID persisted = UUID.fromString(resolved.path(key.toString()).asText());
                boolean api = "ADD_API_VERSION".equals(operation);
                checkReference(applied,live,api ? "apis" : "connections",persisted.toString());
                if (!api && Boolean.TRUE.equals(db.queryForObject("""
                    select exists(select 1 from connection_requirements where project_id=? and connection_id=?)
                    """,Boolean.class,projectId,persisted)))
                    throw new ResponseStatusException(HttpStatus.CONFLICT,"The added connection now traces an RFC requirement");
                inverse.add(new Operation(persisted,null,null,null,null,
                    api ? Deletion.DELETE_API_VERSION : Deletion.DELETE_CONNECTION));
                continue;
            }
            if (!Set.of("REBIND_TARGET","UPDATE_MAPPING").contains(operation))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"Compensation requires an inverse for "+operation);
            checkReference(applied,live,"connections",key.toString());
            var before = original.path("connections").path(key.toString());
            var after = applied.path("connections").path(key.toString());
            String environment = after.path("environment").asText();
            for (String environmentId : applied.path("environments").propertyNames()) {
                if (environment.equals(applied.path("environments").path(environmentId).path("code").asText()))
                    checkReference(applied,live,"environments",environmentId);
            }
            for (String endpoint : List.of("source_api_id","target_api_id")) {
                checkReference(original,live,"apis",before.path(endpoint).asText(""));
            }
            if ("REBIND_TARGET".equals(operation)) {
                var rebind = new TopologyRequests.RebindTargetVersionRequest(
                    UUID.fromString(after.path("target_api_id").asText()),
                    UUID.fromString(before.path("target_api_id").asText()),before.get("mapping_rules"));
                inverse.add(new Operation(key,rebind,null,null,null));
            } else {
                var mapping = new TopologyRequests.UpdateConnectionMappingRequest(before.get("mapping_rules"));
                inverse.add(new Operation(key,null,null,mapping,null));
            }
        }
        var destination = capture(projectId,(UUID)source.get("spec_id"),(Long)source.get("version"));
        UUID destinationId = (UUID)destination.get("id");
        if (Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from change_operations where project_id=? and change_set_id=?)
            """,Boolean.class,projectId,destinationId)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Destination already has proposals");
        for (var operation : inverse) {
            var proposal = propose(projectId,destinationId,operation);
            if (operation.deletion()!=null) continue;
            var edge = (ru.sddp.platform.api.ApiModels.Edge)proposal;
            var before = original.path("connections").path(operation.connectionId().toString());
            if (!Objects.equals(before.get("connection_settings"),edge.connectionSettings())
                    || !before.path("mapping_rules").equals(json.valueToTree(edge.mappingRules())))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"The inverse would not restore the original connection");
        }
        return destination;
    }

    private JsonNode comparableIr(ru.sddp.platform.api.ApiModels.IrManifest manifest) {
        var result = json.createArrayNode();
        for (var service : manifest.services().stream()
                .sorted(Comparator.comparing(ru.sddp.platform.api.ApiModels.IrService::service_name)).toList()) {
            var entry = result.addObject().put("service",service.service_name()).put("external",service.is_external());
            var connections = entry.putArray("connections");
            service.outbound_connections().stream().map(connection -> (JsonNode)json.valueToTree(connection))
                .sorted(Comparator.comparing(JsonNode::toString)).forEach(connections::add);
        }
        return result;
    }

    @PostMapping("/change-sets/{id}/operations")
    @Transactional
    public Object propose(@PathVariable UUID projectId, @PathVariable UUID id,
                          @Valid @RequestBody Operation op) {
        lock(projectId,id);
        requireDraft(projectId,id);
        if (java.util.stream.Stream.of(op.rebind(),op.mapping(),op.connection(),op.version(),op.deletion())
                .filter(Objects::nonNull).count()!=1) throw new IllegalArgumentException("Expected one operation");
        var base = db.queryForMap("""
            select b.model=sddp_architecture(c.project_id) as fresh,
                   b.model->'connections'->cast(? as text)->>'environment' as env,
                   exists(select 1 from jsonb_each(b.model) m where jsonb_exists(m.value,cast(? as text))) as occupied,
                   b.model::text as model
            from change_sets c join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,op.connectionId(),op.connectionId(),projectId,id);
        if (!Boolean.TRUE.equals(base.get("fresh")))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Architecture changed. Compare with the baseline first.");
        String env = (String)base.get("env");
        String kind;
        Object payload;
        Object proposed;
        UUID key = op.connectionId();
        if (op.deletion()!=null) {
            kind = op.deletion().name();
            var model = json.readTree((String)base.get("model"));
            if (op.deletion()==Deletion.DELETE_CONNECTION) {
                if (env == null) throw new ResourceNotFoundException("Connection not found in baseline");
                var existing = model.path("connections").path(key.toString());
                payload = Map.of();
                proposed = json.createObjectNode().put("id",key.toString())
                    .put("source",existing.path("source_service_id").asText())
                    .put("target",existing.path("target_service_id").asText());
            } else {
                var existing = model.path("apis").path(key.toString());
                if (existing.isMissingNode()) throw new ResourceNotFoundException("API version not found in baseline");
                env = null;
                String serviceId = existing.path("service_id").asText();
                payload = Map.of("serviceId",serviceId);
                proposed = json.createObjectNode().put("id",key.toString()).put("serviceId",serviceId)
                    .put("name",existing.path("name").asText()).put("version",existing.path("version").asText());
                checkDeletedApiDependencies(projectId,id,Set.of(key.toString()));
            }
        } else if (op.version()!=null || op.connection()!=null) {
            if (Boolean.TRUE.equals(base.get("occupied")))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"Draft ID already in use");
            if (op.version()!=null) {
                kind = "ADD_API_VERSION";
                payload = op.version();
                var api = plan(projectId,op.version());
                if (hasDraftVersion(projectId,id,api.getService().getId(),api.getName(),api.getVersion()))
                    throw new ResponseStatusException(HttpStatus.CONFLICT,"This Change Set already proposes that API version");
                proposed = new ru.sddp.platform.api.ApiModels.ServiceApiResponse(key,api.getService().getId(),
                    api.getName(),api.getVersion(),api.getDescription(),api.getPattern().name(),
                    api.getRequestSchema(),api.getResponseSchema(),null,api.getHttpOperation(),api.getEventOperation());
            } else {
                kind = "ADD_CONNECTION";
                payload = op.connection();
                env = environments.require(projectId,op.connection().environment()).getCode();
                proposed = topology.previewConnection(projectId,key,op.connection(),drafts(projectId,id));
            }
        } else {
            if (env == null) throw new ResourceNotFoundException("Connection not found in baseline");
            if (op.mapping()!=null) {
                kind = "UPDATE_MAPPING";
                payload = op.mapping();
                proposed = topology.previewMapping(projectId,key,op.mapping().mappingRules());
            } else {
                kind = "REBIND_TARGET";
                payload = op.rebind();
                proposed = topology.previewRebind(projectId,key,op.rebind());
            }
        }
        int added = db.update("""
            insert into change_operations(project_id,change_set_id,object_id,environment,operation,payload,proposed)
            values (?,?,?,?,?,cast(? as jsonb),cast(? as jsonb)) on conflict do nothing
            """,projectId,id,key,env,kind,json.writeValueAsString(payload),json.writeValueAsString(proposed));
        if (added == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Duplicate operation or API version");
        if (op.connection()!=null || op.rebind()!=null) checkDeletedApiDependencies(projectId,id,deletedApis(projectId,id));
        return proposed;
    }

    private Set<String> deletedApis(UUID projectId, UUID id) {
        return new HashSet<>(db.queryForList("""
            select object_id::text from change_operations where project_id=? and change_set_id=? and operation='DELETE_API_VERSION'
            """,String.class,projectId,id));
    }

    private void checkDeletedApiDependencies(UUID projectId, UUID id, Set<String> deleted) {
        if (deleted.isEmpty()) return;
        var consumers = db.queryForList("""
            with operations as materialized (
                select * from change_operations where project_id=? and change_set_id=?
            )
            select c.id,c.environment,c.source_api_id::text as source,c.target_api_id::text as target
            from topology_connections c where c.project_id=? and not exists(
                select 1 from operations o where o.object_id=c.id and o.operation in ('DELETE_CONNECTION','REBIND_TARGET')
            )
            union all
            select object_id,environment,proposed->>'sourceApiId',proposed->>'targetApiId'
            from operations where operation in ('ADD_CONNECTION','REBIND_TARGET','ADD_DEV_INTEGRATION')
            union all
            select object_id,environment,proposed->>'baseApiId',proposed->>'previousTargetApiId'
            from operations where operation='ADD_DEV_INTEGRATION'
            """,projectId,id,projectId);
        for (var edge : consumers) {
            if ((edge.get("source") instanceof String source && deleted.contains(source))
                    || (edge.get("target") instanceof String target && deleted.contains(target)))
                throw new ResponseStatusException(HttpStatus.CONFLICT,
                    "API version is used by connection "+edge.get("id")+" in "+edge.get("environment"));
        }
    }

    @DeleteMapping("/change-sets/{id}/operations/{connectionId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void discard(@PathVariable UUID projectId,@PathVariable UUID id,@PathVariable UUID connectionId) {
        lock(projectId,id);
        requireDraft(projectId,id);
        if (Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from change_operations where project_id=? and change_set_id=?
                and operation='ADD_CONNECTION' and cast(? as text) in (proposed->>'sourceApiId',proposed->>'targetApiId'))
            """,Boolean.class,projectId,id,connectionId)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Remove dependent connections first");
        int count = db.update("""
            delete from change_operations where project_id=? and change_set_id=? and object_id=?
            """,projectId,id,connectionId);
        if (count != 1) throw new ResourceNotFoundException("Proposed operation not found");
    }

    @GetMapping("/change-sets/{id}/ir")
    @Transactional(readOnly=true,isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public ru.sddp.platform.api.ApiModels.IrManifest previewIr(@PathVariable UUID projectId,@PathVariable UUID id,
                                                               @RequestParam String environment) {
        var code = environments.require(projectId,environment).getCode();
        var result = preview(projectId,id,code);
        if (Boolean.TRUE.equals(result.get("stale")))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Rebase proposals before checking IR");
        checkDeletedApiDependencies(projectId,id,deletedApis(projectId,id));
        var edges = db.queryForList("""
            select proposed::text from change_operations where project_id=? and change_set_id=? and environment=?
            and operation not in ('DELETE_CONNECTION','ADD_DEV_INTEGRATION')
            order by object_id
            """,String.class,projectId,id,code).stream()
            .map(value -> json.readValue(value,ru.sddp.platform.api.ApiModels.Edge.class)).toList();
        var removed = new HashSet<>(db.queryForList("""
            select object_id from change_operations where project_id=? and change_set_id=? and environment=?
                and operation='DELETE_CONNECTION'
            """,UUID.class,projectId,id,code));
        var design=db.queryForList("""
                select object_id,payload::text as data from change_operations
                where project_id=? and change_set_id=? and environment=? and operation='ADD_DEV_INTEGRATION'
                """,projectId,id,code);
        if (!design.isEmpty()) {
            var row=design.getFirst();
            var projection=designer.project(projectId,(UUID)row.get("object_id"),
                readDesignPlan((String)row.get("data")),designBaseline(projectId,id));
            var withEdge=new ArrayList<>(edges);
            if (projection.edge()!=null) withEdge.add(projection.edge());
            var apis=drafts(projectId,id);
            if (projection.api()!=null) apis.put(projection.apiId(),projection.api());
            return ir.buildProjected(projectId,code,withEdge,apis,removed,projection.nodes().values());
        }
        return ir.buildProjected(projectId,code,edges,drafts(projectId,id),removed);
    }

    public record Finding(String code,String severity,String status,String source,String recommendation,
                          UUID objectId, UUID relatedId) {
        Finding(String code,String severity,String status,String source,String recommendation) {
            this(code,severity,status,source,recommendation,null,null);
        }
    }

    public record LocatedFinding(Finding finding,List<UUID> blocks,UUID graphObject) {}
    static final String HEALTH_POLICY = "rfc-review-v1";
    public record Health(UUID changeSet,long revision,String environment,java.time.Instant checkedAt,String candidate,
                         String policyVersion,Map<String,Long> totals,List<LocatedFinding> findings) {
        boolean blocksReview() {
            return findings.stream().anyMatch(entry->"ERROR".equals(entry.finding().severity()));
        }
    }

    @PostMapping("/change-sets/{id}/health/runs")
    @Transactional(isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public Health runHealth(@PathVariable UUID projectId,@PathVariable UUID id,@RequestParam String environment,
                            @RequestParam long revision) {
        var result=health(projectId,id,environment,revision);
        saveHealth(projectId,result);
        return result;
    }

    @GetMapping("/change-sets/{id}/health/runs")
    public List<JsonNode> healthHistory(@PathVariable UUID projectId,@PathVariable UUID id) {
        requireChangeSet(projectId,id);
        return db.queryForList("""
            select report::text from architecture_health_runs where project_id=? and change_set_id=?
            order by checked_at desc,id limit 20
            """,String.class,projectId,id).stream().map(json::readTree).toList();
    }

    void saveHealth(UUID projectId,Health result) {
        db.update("""
            insert into architecture_health_runs(project_id,change_set_id,revision,environment,candidate_hash,
                policy_version,checked_at,report) values (?,?,?,?,?,?,?,cast(? as jsonb))
            """,projectId,result.changeSet(),result.revision(),result.environment(),result.candidate(),
            result.policyVersion(),java.sql.Timestamp.from(result.checkedAt()),json.writeValueAsString(result));
    }

    @GetMapping("/change-sets/{id}/health")
    @Transactional(readOnly=true,isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public Health health(@PathVariable UUID projectId,@PathVariable UUID id,@RequestParam String environment,
                         @RequestParam long revision) {
        var candidates=db.queryForList("""
            select r.document::text as document,encode(sha256(convert_to(jsonb_build_array(
                c.base_id,r.version,r.document,s.template_version,sddp_architecture(c.project_id),cast(? as text),
                (select jsonb_agg(jsonb_build_array(o.object_id,o.operation,o.payload) order by o.object_id)
                 from change_operations o where o.project_id=c.project_id and o.change_set_id=c.id)
            )::text,'UTF8')),'hex') as digest
            from change_sets c join spec_revisions r on r.project_id=c.project_id and r.spec_id=c.spec_id
            join specifications s on s.project_id=c.project_id and s.id=c.spec_id
            where c.project_id=? and c.id=? and r.version=?
            """,environment,projectId,id,revision);
        if (candidates.isEmpty()) throw new ResourceNotFoundException("RFC revision not found for this change set");
        var row=candidates.getFirst();
        var blocks=json.readTree((String)row.get("document")).path("blocks");
        var references=new HashMap<UUID,List<UUID>>();
        for (var block : blocks) {
            String[] fields=block.path("markdown").asText().strip().split("\\s+");
            if (fields.length!=4 || !Set.of("/service","/openapi","/architecture","/mapping").contains(fields[0])) continue;
            try {
                var object=UUID.fromString(fields[2]);
                references.computeIfAbsent(object,key->new ArrayList<>()).add(UUID.fromString(block.path("id").asText()));
            } catch (IllegalArgumentException ignored) { /* Free-form Markdown is not a structured reference. */ }
        }
        var totals=new LinkedHashMap<String,Long>();
        for (String status : List.of("PASSED","VIOLATION","NOT_CHECKED","EXECUTION_ERROR")) totals.put(status,0L);
        var located=new ArrayList<LocatedFinding>();
        for (var finding : checks(projectId,id,environment)) {
            totals.merge(finding.status(),1L,Long::sum);
            var matches=new LinkedHashSet<UUID>();
            if (finding.objectId()!=null) matches.addAll(references.getOrDefault(finding.objectId(),List.of()));
            if (finding.relatedId()!=null) matches.addAll(references.getOrDefault(finding.relatedId(),List.of()));
            located.add(new LocatedFinding(finding,List.copyOf(matches),finding.relatedId()));
        }
        return new Health(id,revision,environment,java.time.Instant.now(),(String)row.get("digest"),HEALTH_POLICY,totals,located);
    }

    public record MappingSample(@NotNull JsonNode input,@NotNull JsonNode mapping) {}

    @PostMapping("/connections/{connectionId}/mapping-preview")
    public JsonNode mappingPreview(@PathVariable UUID projectId,@PathVariable UUID connectionId,
                                   @Valid @RequestBody MappingSample sample) {
        topology.previewMapping(projectId,connectionId,sample.mapping());
        return ru.sddp.platform.service.MappingPreview.evaluate(json,sample.input(),sample.mapping());
    }

    @GetMapping("/connections/{connectionId}/mapping-suggestions")
    public Map<String,Object> suggestMapping(@PathVariable UUID projectId,@PathVariable UUID connectionId) {
        var rows=db.queryForList("""
            select a.request_schema::text as source,b.request_schema::text as target,b.name,b.version
            from topology_connections c join service_apis a on a.id=c.source_api_id
            join service_apis b on b.id=c.target_api_id where c.project_id=? and c.id=?
            """,projectId,connectionId);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Connection with source and target APIs not found");
        var row=rows.getFirst();
        return Map.of("target_api",row.get("name")+" v"+row.get("version"),"transformations",
            ru.sddp.platform.service.SmartMapping.match(json.readTree((String)row.get("source")),
                json.readTree((String)row.get("target"))));
    }

    @GetMapping("/change-sets/{id}/impact")
    @Transactional(readOnly=true,isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public List<Map<String,Object>> impact(@PathVariable UUID projectId,@PathVariable UUID id) {
        requireChangeSet(projectId,id);
        return architectureImpact.analyze(projectId,id);
    }

    private void requireChangeSet(UUID projectId,UUID id) {
        if (db.queryForList("select id from change_sets where project_id=? and id=?",UUID.class,projectId,id).isEmpty())
            throw new ResourceNotFoundException("Change set not found");
    }

    public record Owner(@jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=160) String name,
                        @jakarta.validation.constraints.Size(max=2048) String url) {}

    @PutMapping("/services/{serviceId}/owner")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void assignOwner(@PathVariable UUID projectId,@PathVariable UUID serviceId,@Valid @RequestBody Owner owner) {
        if (owner.url()!=null) {
            var url=java.net.URI.create(owner.url());
            if (!"https".equalsIgnoreCase(url.getScheme()) || url.getHost()==null || url.getUserInfo()!=null)
                throw new IllegalArgumentException("Owner URL must be an HTTPS address");
        }
        if (db.update("""
            insert into service_owners(project_id,service_id,name,url)
            select project_id,id,?,? from services where project_id=? and id=?
            on conflict(project_id,service_id) do update set name=excluded.name,url=excluded.url
            """,owner.name().strip(),owner.url(),projectId,serviceId)==0)
            throw new ResourceNotFoundException("Service not found");
    }

    @GetMapping("/change-sets/{id}/checks")
    @Transactional(readOnly=true,isolation=org.springframework.transaction.annotation.Isolation.REPEATABLE_READ)
    public List<Finding> checks(@PathVariable UUID projectId,@PathVariable UUID id,@RequestParam String environment) {
        var result=preview(projectId,id,environment);
        if (Boolean.TRUE.equals(result.get("stale"))) return List.of(
            new Finding("ARCHITECTURE_BASELINE","ERROR","VIOLATION","architecture","Rebase the proposals and review changes."),
            new Finding("PROJECTED_IR","INFO","NOT_CHECKED","ir","Run the checks again after rebasing."));
        try {
            var manifest=previewIr(projectId,id,environment);
            var findings=new ArrayList<Finding>();
            findings.add(new Finding("PROJECTED_IR","INFO","PASSED","ir",""));
            for (var service : manifest.services()) for (var connection : service.outbound_connections()) {
                if (!"KAFKA".equals(connection.transport_type())) continue;
                for (var method : connection.methods()) {
                    var event=method.event_operation();
                    if (!"payment.completed".equals(connection.connection_settings().path("target_endpoint").asText())
                        && (event==null || !"payment.completed".equals(event.topic()))) continue;
                    var schema=method.request_schema();
                    var properties=schema.path("properties");
                    boolean supported="object".equals(schema.path("type").asText()) && properties.isObject()
                        && !properties.isEmpty() && properties.properties().stream().allMatch(property ->
                            Set.of("string","boolean","integer","number").contains(property.getValue().path("type").asText()));
                    if (!supported || event==null || !"payment.completed".equals(event.topic()) || !"PUB_SUB".equals(method.pattern())
                        || connection.mapping_rules()!=null && !connection.mapping_rules().isNull()
                        || !"NONE".equals(connection.connection_settings().path("security_type").asText("NONE")))
                        findings.add(new Finding("KAFKA_PILOT_CONTRACT",
                        "ERROR","VIOLATION",service.service_name()+" → "+method.method_name(),
                        "The Kafka pilot requires plaintext broker settings and an unmapped, flat scalar JSON payload with SEND/RECEIVE metadata."));
                }
            }
            for (var row : db.queryForList("""
                select o.payload::text as payload,coalesce(o.proposed->'versionDraft',o.proposed)::text as next,to_jsonb(a)::text as previous
                from change_operations o join service_apis a on a.id=cast(coalesce(o.proposed->>'baseApiId',o.payload->>'apiId') as uuid)
                join services s on s.id=a.service_id and s.project_id=o.project_id
                where o.project_id=? and o.change_set_id=? and o.operation in ('ADD_API_VERSION','ADD_DEV_INTEGRATION')
                order by o.object_id
                """,projectId,id)) {
                var previous=json.readTree((String)row.get("previous"));
                var next=json.readTree((String)row.get("next"));
                var issues=new ArrayList<>(ru.sddp.platform.service.ContractEvolution.compare(previous.path("request_schema"),
                        next.path("requestSchema"),previous.path("response_schema"),next.path("responseSchema")));
                issues.addAll(ru.sddp.platform.service.ContractEvolution.compareHttp(
                    previous.path("http_operation"),next.path("httpOperation")));
                for (var issue : issues) {
                    boolean review="SCHEMA_REVIEW".equals(issue.code());
                    findings.add(new Finding(issue.code(),review ? "INFO" : "WARNING",
                        review ? "NOT_CHECKED" : "VIOLATION",issue.path(),"Review compatibility before rebinding consumers.",
                        UUID.fromString(previous.path("id").asText()),UUID.fromString(next.path("serviceId").asText())));
                }
            }
            if (projectId.toString().equals(idempotencyProject)) {
                for (var service : manifest.services()) for (var connection : service.outbound_connections()) {
                    if (!"REST".equals(connection.transport_type())) continue;
                    for (var method : connection.methods()) {
                        var http=method.http_operation();
                        if (http!=null && List.of("POST","PATCH").contains(http.method()) &&
                            http.parameters().stream().noneMatch(p->"header".equals(p.in()) && p.required()
                                && "Idempotency-Key".equalsIgnoreCase(p.name()))) {
                            findings.add(new Finding("IDEMPOTENCY_HEADER","WARNING","NOT_CHECKED",
                                service.service_name()+" → "+connection.target_service_name()+" "+http.path(),
                                "The HTTP contract does not require Idempotency-Key. Verify retry safety."));
                        }
                    }
                }
            }
            return findings;
        } catch (IllegalArgumentException ex) {
            return List.of(new Finding("PROJECTED_IR","ERROR","VIOLATION","ir",ex.getMessage()));
        } catch (IllegalStateException ex) {
            return List.of(new Finding("PROJECTED_IR","ERROR","EXECUTION_ERROR","ir",
                "Check the IR schema resource and service logs before retrying."));
        }
    }

    @GetMapping("/change-sets/{id}/preview")
    public Map<String,Object> preview(@PathVariable UUID projectId,@PathVariable UUID id,
                                      @RequestParam(required=false) String environment) {
        var rows = db.queryForList("""
            select b.model::text as original,sddp_architecture(c.project_id)::text as live
            from change_sets c join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,projectId,id);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Change set not found");
        var row = rows.getFirst();
        var original = json.readTree((String)row.get("original"));
        var live = json.readTree((String)row.get("live"));
        var changes = new ArrayList<Difference>();
        boolean stale = !original.equals(live);
        var environmentsByApi = stale ? contractEnvironments(original, live)
            : Map.<String,SortedSet<String>>of();
        for (String collection : original.propertyNames()) {
            var a = original.get(collection);
            var b = live.get(collection);
            var keys = new TreeSet<>(a.propertyNames());
            keys.addAll(b.propertyNames());
            for (String key : keys) {
                var old = a.path(key);
                var now = b.path(key);
                if (old.equals(now)) continue;
                if ("connections".equals(collection) && environment != null
                    && !environment.equals(old.path("environment").asText())
                    && !environment.equals(now.path("environment").asText())) continue;
                var affected = environmentsByApi.get(key);
                changes.add(new Difference(collection,key,a.get(key),b.get(key),
                    "apis".equals(collection) && affected != null ? List.copyOf(affected) : List.of()));
            }
        }
        var proposals = db.queryForList("""
            select (proposed || jsonb_build_object('operation',operation,'environment',environment)
                || case when ai_run_id is null then '{}'::jsonb else jsonb_build_object('aiRun',ai_run_id) end)::text
            from change_operations where project_id=? and change_set_id=?
            and (environment is null or environment=coalesce(?,environment)) order by object_id
            """,String.class,projectId,id,environment);
        return Map.of("stale",stale,"changes",changes,"proposals",proposals.stream().map(json::readTree).toList());
    }
}
