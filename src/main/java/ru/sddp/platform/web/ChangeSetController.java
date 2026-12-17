package ru.sddp.platform.web;

import java.util.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;

import ru.sddp.platform.api.TopologyRequests;
import ru.sddp.platform.service.TopologyWriteService;
import ru.sddp.platform.service.ServiceCatalogService;
import ru.sddp.platform.service.EnvironmentService;
import ru.sddp.platform.domain.ServiceApi;
import org.springframework.http.HttpStatus;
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
    private final ru.sddp.platform.service.IntermediateRepresentationBuilder ir;
    @jakarta.persistence.PersistenceContext
    private jakarta.persistence.EntityManager persistence;
    @org.springframework.beans.factory.annotation.Value("${sddp.architecture.trial-project:}")
    private String trialProject;
    @org.springframework.beans.factory.annotation.Value("${sddp.architecture.idempotency-project:}")
    private String idempotencyProject;

    public ChangeSetController(JdbcTemplate db, ObjectMapper json, TopologyWriteService topology,
                               ServiceCatalogService catalog, EnvironmentService environments,
                               ru.sddp.platform.service.IntermediateRepresentationBuilder ir) {
        this.ir = ir;
        this.catalog = catalog;
        this.environments = environments;
        this.topology = topology;
        this.db = db;
        this.json = json;
    }

    @GetMapping("/specifications/{specId}/change-sets")
    public List<Map<String,Object>> list(@PathVariable UUID projectId,@PathVariable UUID specId) {
        return db.queryForList("""
            select id,spec_version,created_at from change_sets
            where project_id=? and spec_id=? order by created_at desc
            """,projectId,specId);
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

    public record Difference(String collection,String id,JsonNode before,JsonNode current) {}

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
    public Map<String,Object> rebase(@PathVariable UUID projectId,@PathVariable UUID id) {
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
        var operations = db.queryForList("""
            select object_id,operation,environment,payload::text as data,proposed::text as projection
            from change_operations where project_id=? and change_set_id=?
            order by (operation='ADD_API_VERSION') desc, object_id
            """,projectId,id);
        for (var operation : operations) {
            var projection = json.readTree((String)operation.get("projection"));
            var payload = json.readTree((String)operation.get("data"));
            checkReference(original,live,"connections",operation.get("object_id").toString());
            for (String field : List.of("source","target","serviceId"))
                checkReference(original,live,"services",projection.path(field).asText(""));
            for (String field : List.of("sourceApiId","targetApiId"))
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
        if (id.equals(newId)) return destination;
        if (Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from change_operations where project_id=? and change_set_id=?)
            """,Boolean.class,projectId,newId)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Destination already has proposals");
        for (var operation : operations) {
            UUID key = (UUID)operation.get("object_id");
            String data = (String)operation.get("data");
            var next = switch ((String)operation.get("operation")) {
                case "ADD_API_VERSION" -> new Operation(key,null,null,null,json.readValue(data,Version.class));
                case "ADD_CONNECTION" -> new Operation(key,null,json.readValue(data,TopologyRequests.CreateConnectionRequest.class),null,null);
                case "UPDATE_MAPPING" -> new Operation(key,null,null,json.readValue(data,TopologyRequests.UpdateConnectionMappingRequest.class),null);
                case "REBIND_TARGET" -> new Operation(key,json.readValue(data,TopologyRequests.RebindTargetVersionRequest.class),null,null,null);
                default -> throw new IllegalStateException("Unknown draft operation");
            };
            propose(projectId,newId,next);
        }
        return destination;
    }

    private void checkReference(JsonNode original,JsonNode live,String collection,String id) {
        if (!id.isEmpty() && !original.path(collection).path(id).equals(live.path(collection).path(id)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Changed reference /"+collection+"/"+id);
    }

    public record Version(@NotNull UUID serviceId, @NotNull UUID apiId,
                          @NotNull @Valid TopologyRequests.CreateApiVersionRequest request) {}
    public record Operation(@NotNull UUID connectionId,
                            @Valid TopologyRequests.RebindTargetVersionRequest rebind,
                            @Valid TopologyRequests.CreateConnectionRequest connection,
                            @Valid TopologyRequests.UpdateConnectionMappingRequest mapping,
                            @Valid Version version) {}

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
            where project_id=? and change_set_id=? order by (operation='ADD_API_VERSION') desc, object_id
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
                default -> throw new IllegalStateException("Unknown draft operation");
            }
        }
        persistence.flush();
        if (!expected.equals(comparableIr(ir.build(projectId,targetEnvironment))))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Applied IR differs from the preview");
        JsonNode result = json.valueToTree(Map.of("environment",targetEnvironment,"resolvedIds",ids,"irVerified",true));
        db.update("update change_sets set trial_result=cast(? as jsonb) where project_id=? and id=?",
            json.writeValueAsString(result),projectId,id);
        return result;
    }

    private JsonNode comparableIr(ru.sddp.platform.api.ApiModels.IrManifest manifest) {
        var result = json.createArrayNode();
        for (var service : manifest.services()) {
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
        if (java.util.stream.Stream.of(op.rebind(),op.mapping(),op.connection(),op.version())
                .filter(Objects::nonNull).count()!=1) throw new IllegalArgumentException("Expected one operation");
        var base = db.queryForMap("""
            select b.model=sddp_architecture(c.project_id) as fresh,
                   b.model->'connections'->cast(? as text)->>'environment' as env,
                   exists(select 1 from jsonb_each(b.model) m where jsonb_exists(m.value,cast(? as text))) as occupied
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
        if (op.version()!=null || op.connection()!=null) {
            if (Boolean.TRUE.equals(base.get("occupied")))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"Draft ID already in use");
            if (op.version()!=null) {
                kind = "ADD_API_VERSION";
                payload = op.version();
                var api = plan(projectId,op.version());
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
        return proposed;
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
        var edges = db.queryForList("""
            select proposed::text from change_operations where project_id=? and change_set_id=? and environment=?
            order by object_id
            """,String.class,projectId,id,code).stream()
            .map(value -> json.readValue(value,ru.sddp.platform.api.ApiModels.Edge.class)).toList();
        return ir.buildProjected(projectId,code,edges,drafts(projectId,id));
    }

    public record Finding(String code,String severity,String status,String source,String recommendation,
                          UUID objectId, UUID relatedId) {
        Finding(String code,String severity,String status,String source,String recommendation) {
            this(code,severity,status,source,recommendation,null,null);
        }
    }

    public record LocatedFinding(Finding finding,List<UUID> blocks,UUID graphObject) {}
    public record Health(UUID changeSet,long revision,String environment,java.time.Instant checkedAt,String candidate,
                         Map<String,Long> totals,List<LocatedFinding> findings) {}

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
        return new Health(id,revision,environment,java.time.Instant.now(),(String)row.get("digest"),totals,located);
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
    public List<Map<String,Object>> impact(@PathVariable UUID projectId,@PathVariable UUID id) {
        if (db.queryForList("select id from change_sets where project_id=? and id=?",UUID.class,projectId,id).isEmpty())
            throw new ResourceNotFoundException("Change set not found");
        return db.queryForList("""
            with recursive direct as (
            select o.object_id proposal,c.id connection,c.environment,c.source_service_id consumer_id,c.target_service_id target_id
            from change_operations o join topology_connections c on c.project_id=o.project_id and
              ((o.operation='ADD_API_VERSION' and c.target_api_id=cast(o.payload->>'apiId' as uuid))
                or (o.operation in ('REBIND_TARGET','UPDATE_MAPPING') and c.id=o.object_id))
            where o.project_id=? and o.change_set_id=?
            ), upstream as (
                select proposal,connection,environment,consumer_id,target_id from direct
                union
                select u.proposal,c.id,c.environment,c.source_service_id,u.target_id
                from upstream u join topology_connections c on c.project_id=? and c.environment=u.environment
                    and c.target_service_id=u.consumer_id and c.source_service_id<>u.target_id
            )
            select u.proposal,u.connection,u.environment,s.name consumer,
                   case when exists(select 1 from direct d where d.proposal=u.proposal and d.connection=u.connection)
                     then 'DIRECT' else 'INDIRECT' end dependency,
                   case when jsonb_typeof(c.mapping_rules->'transformations')='array'
                     then jsonb_array_length(c.mapping_rules->'transformations') else 0 end mapping_rules
            from upstream u join topology_connections c on c.id=u.connection
            join services s on s.id=u.consumer_id
            group by u.proposal,u.connection,u.environment,s.name,c.mapping_rules
            order by u.environment,s.name,u.connection
            """,projectId,id,projectId);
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
                select o.payload::text as payload,o.proposed::text as next,to_jsonb(a)::text as previous
                from change_operations o join service_apis a on a.id=cast(o.payload->>'apiId' as uuid)
                join services s on s.id=a.service_id and s.project_id=o.project_id
                where o.project_id=? and o.change_set_id=? and o.operation='ADD_API_VERSION'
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
                changes.add(new Difference(collection,key,a.get(key),b.get(key)));
            }
        }
        var proposals = db.queryForList("""
            select (proposed || jsonb_build_object('operation',operation,'environment',environment))::text
            from change_operations where project_id=? and change_set_id=?
            and (environment is null or environment=coalesce(?,environment)) order by object_id
            """,String.class,projectId,id,environment);
        return Map.of("stale",stale,"changes",changes,"proposals",proposals.stream().map(json::readTree).toList());
    }
}
