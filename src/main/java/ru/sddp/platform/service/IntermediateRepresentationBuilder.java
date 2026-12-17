package ru.sddp.platform.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.networknt.schema.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.sddp.platform.api.ApiModels;
import ru.sddp.platform.domain.ServiceApi;
import ru.sddp.platform.domain.ServiceType;
import ru.sddp.platform.domain.TopologyConnection;
import ru.sddp.platform.repository.ServiceNodeRepository;
import ru.sddp.platform.repository.TopologyConnectionRepository;
import ru.sddp.platform.repository.ServiceApiRepository;
import java.time.Instant;
import java.util.*;
import java.util.stream.Collectors;

@Service
public class IntermediateRepresentationBuilder {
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
        return buildProjected(projectId, environment, List.of(), Map.of());
    }

    @Transactional(readOnly = true)
    public ApiModels.IrManifest buildProjected(UUID projectId, String environment, List<ApiModels.Edge> proposals,
                                               Map<UUID,ServiceApi> draftApis) {
        var project = projectService.require(projectId);
        String requested = environment == null || environment.isBlank() ? environments.defaultCode(projectId) : environment;
        String code = environments.require(projectId, requested).getCode();
        var allNodes = nodes.findByProjectIdOrderByNameAsc(projectId);
        var names = allNodes.stream().collect(Collectors.toMap(n -> n.getId(), n -> n.getName()));
        var replacements = proposals.stream().map(ApiModels.Edge::id).collect(Collectors.toSet());
        var outgoing = new HashMap<UUID,List<ApiModels.IrConnection>>();
        for (var edge : connections.findByProjectIdAndEnvironment(projectId, code)) {
            if (!replacements.contains(edge.getId()))
                outgoing.computeIfAbsent(edge.getSource().getId(), ignored -> new ArrayList<>()).add(connection(edge));
        }
        for (var edge : proposals) {
            var target = draftApis.get(edge.targetApiId());
            if (target == null) target = apis.findByIdAndServiceId(edge.targetApiId(),edge.target())
                .orElseThrow(() -> new IllegalArgumentException("Connection "+edge.id()+" has no target API"));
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

    private ApiModels.IrConnection connection(TopologyConnection c) {
        ServiceApi targetApi = c.getTargetApi();
        if (targetApi == null) throw new IllegalArgumentException("Connection " + c.getId() + " has no target API");
        return connection(c.getSource().getName(),c.getTarget().getName(),c.getTransportType(),
            c.getConnectionSettings(),c.getMappingRules(),targetApi);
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
