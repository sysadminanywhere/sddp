package ru.sddp.platform.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.networknt.schema.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.sddp.platform.api.ApiModels;
import ru.sddp.platform.domain.ServiceApi;
import ru.sddp.platform.domain.ServiceType;
import ru.sddp.platform.repository.ServiceNodeRepository;
import ru.sddp.platform.repository.TopologyConnectionRepository;
import ru.sddp.platform.repository.ServiceApiRepository;
import java.time.Instant;
import java.util.*;
import java.util.stream.Collectors;

@Service
public class IntermediateRepresentationBuilder {
    interface TopologyReadView {
        Collection<ApiModels.Edge> edges();
        ServiceApi target(ApiModels.Edge edge);
    }

    private static final Set<String> TRANSPORTS = Set.of("REST", "GRPC", "KAFKA", "RABBITMQ");
    private final ProjectService projectService;
    private final ServiceNodeRepository nodes;
    private final TopologyConnectionRepository connections;
    private final EnvironmentService environments;
    private final ServiceApiRepository apis;
    private final ObjectMapper mapper;
    public IntermediateRepresentationBuilder(ProjectService p, ServiceNodeRepository n, TopologyConnectionRepository c,
                                             EnvironmentService environments, ObjectMapper mapper, ServiceApiRepository apis) {
        projectService=p; nodes=n; connections=c; this.environments=environments; this.mapper=mapper; this.apis=apis;
    }

    @Transactional(readOnly = true)
    public ApiModels.IrManifest build(UUID projectId, String environment) {
        return buildProjected(projectId, environment, List.of(), Map.of(), Set.of());
    }

    @Transactional(readOnly = true)
    public ApiModels.IrManifest buildProjected(UUID projectId, String environment, List<ApiModels.Edge> proposals,
                                               Map<UUID,ServiceApi> draftApis, Set<UUID> removed) {
        return buildProjected(projectId, environment, proposals, draftApis, removed, List.of());
    }

    @Transactional(readOnly = true)
    public ApiModels.IrManifest buildProjected(UUID projectId, String environment, List<ApiModels.Edge> proposals,
            Map<UUID,ServiceApi> draftApis, Set<UUID> removed, Collection<ru.sddp.platform.domain.ServiceNode> draftNodes) {
        var project = projectService.require(projectId);
        String requested = environment == null || environment.isBlank() ? environments.defaultCode(projectId) : environment;
        String code = environments.require(projectId, requested).getCode();
        var allNodes = new ArrayList<>(nodes.findByProjectIdOrderByNameAsc(projectId));
        allNodes.addAll(draftNodes);
        var names = allNodes.stream().collect(Collectors.toMap(n -> n.getId(), n -> n.getName()));
        var view = topologyView(projectId,code,proposals,draftApis,removed);
        var outgoing = new HashMap<UUID,List<ApiModels.IrConnection>>();
        for (var edge : view.edges()) {
            var target = view.target(edge);
            outgoing.computeIfAbsent(edge.source(), ignored -> new ArrayList<>()).add(connection(
                names.get(edge.source()), names.get(edge.target()),edge.transportType(),
                edge.connectionSettings(),edge.mappingRules(),target));
        }
        var services = allNodes.stream().map(node -> new ApiModels.IrService(node.getName(), node.getServiceType() == ServiceType.EXTERNAL,
            List.copyOf(outgoing.getOrDefault(node.getId(), List.of())))).toList();
        var manifest = new ApiModels.IrManifest(project.getName(), code, Instant.now(), services);
        validate(manifest);
        return manifest;
    }

    private TopologyReadView topologyView(UUID projectId, String code, List<ApiModels.Edge> proposals,
                                          Map<UUID,ServiceApi> draftApis, Set<UUID> removed) {
        var edges = new LinkedHashMap<UUID,ApiModels.Edge>();
        var targets = new HashMap<UUID,ServiceApi>(draftApis);
        for (var connection : connections.findByProjectIdAndEnvironment(projectId,code)) {
            if (removed.contains(connection.getId())) continue;
            var target = connection.getTargetApi();
            UUID targetId = target == null ? null : target.getId();
            if (target != null) targets.putIfAbsent(targetId,target);
            edges.put(connection.getId(),new ApiModels.Edge(connection.getId(),connection.getSource().getId(),
                connection.getTarget().getId(),null,targetId,null,null,connection.getTransportType(),
                connection.getConnectionSettings(),connection.getMappingRules()));
        }
        proposals.forEach(edge -> {
            edges.remove(edge.id());
            edges.put(edge.id(),edge);
        });
        return new TopologyReadView() {
            @Override
            public Collection<ApiModels.Edge> edges() { return edges.values(); }

            @Override
            public ServiceApi target(ApiModels.Edge edge) {
                if (edge.targetApiId() != null) {
                    var target = targets.get(edge.targetApiId());
                    if (target != null && target.getService().getId().equals(edge.target())) return target;
                    var persisted = apis.findByIdAndServiceId(edge.targetApiId(),edge.target());
                    if (persisted.isPresent()) return persisted.get();
                }
                throw new IllegalArgumentException("Connection "+edge.id()+" has no target API");
            }
        };
    }

    private ApiModels.IrConnection connection(String source, String target, String transport,
                                              JsonNode settings, JsonNode mapping, ServiceApi targetApi) {
        if (!TRANSPORTS.contains(transport)) throw new IllegalArgumentException("Unsupported transport: " + transport);
        require(settings, "host", "port", "target_endpoint");
        var method = new ApiModels.IrMethod(targetApi.getName(), targetApi.getPattern().name(),
            targetApi.getRequestSchema(), targetApi.getResponseSchema() == null ? mapper.createObjectNode() : targetApi.getResponseSchema(),
            "REST".equals(transport) ? targetApi.getHttpOperation() : null,
            "KAFKA".equals(transport) ? targetApi.getEventOperation() : null,
            targetApi.getDescription());
        return new ApiModels.IrConnection(source, target, transport, settings, List.of(method), mapping);
    }

    private void validate(ApiModels.IrManifest manifest) {
        if (manifest.system_name() == null || manifest.system_name().isBlank() || manifest.services() == null) throw new IllegalArgumentException("Invalid IR manifest");
        if (manifest.environment() == null || manifest.environment().isBlank()) throw new IllegalArgumentException("Invalid environment");
        try (var schemaStream = getClass().getResourceAsStream("/schemas/ir-schema.json")) {
            if (schemaStream == null) throw new IllegalStateException("IR schema resource is missing");
            Schema schema = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_7).getSchema(mapper.readTree(schemaStream));
            var violations = schema.validate(mapper.valueToTree(manifest));
            if (!violations.isEmpty()) throw new IllegalArgumentException("IR schema validation failed: " + violations);
        } catch (java.io.IOException e) { throw new IllegalStateException("Cannot load IR schema", e); }
    }

    private void require(JsonNode node, String... fields) { for (String field : fields) if (node == null || !node.has(field)) throw new IllegalArgumentException("Missing connection setting: " + field); }
}
