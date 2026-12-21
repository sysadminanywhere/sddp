package ru.sddp.platform.service;

import ru.sddp.platform.api.TopologyRequests;
import ru.sddp.platform.api.ApiModels;
import ru.sddp.platform.api.HttpOperation;
import ru.sddp.platform.domain.*;
import ru.sddp.platform.repository.*;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import java.util.Set;
import java.util.UUID;

@Service
public class TopologyWriteService {
    private static final Set<String> TRANSPORTS = Set.of("REST", "GRPC", "KAFKA", "RABBITMQ");

    private final ProjectService projects;
    private final ServiceCatalogService catalog;
    private final ServiceApiRepository apis;
    private final TopologyConnectionRepository connections;
    private final ConnectionValidator connectionValidator;
    private final EnvironmentService environments;

    public TopologyWriteService(ProjectService projects, ServiceCatalogService catalog, ServiceApiRepository apis,
                                TopologyConnectionRepository connections, ConnectionValidator connectionValidator,
                                EnvironmentService environments) {
        this.projects = projects;
        this.catalog = catalog;
        this.apis = apis;
        this.connections = connections;
        this.connectionValidator = connectionValidator;
        this.environments = environments;
    }

    @Transactional
    public ApiModels.Edge addConnection(UUID projectId, TopologyRequests.CreateConnectionRequest request,
                                        boolean confirmProtected) {
        Project project = projects.require(projectId);
        String environment = environments.requireWritable(projectId, request.environment(), confirmProtected).getCode();
        var connection = planConnection(project, environment, request, java.util.Map.of());
        connections.save(connection);
        return edge(connection);
    }

    @Transactional(readOnly=true)
    public ApiModels.Edge previewConnection(UUID projectId, UUID localId, TopologyRequests.CreateConnectionRequest request,
                                             java.util.Map<UUID,ServiceApi> drafts) {
        return previewConnection(projectId, localId, request, drafts, java.util.Map.of());
    }

    @Transactional(readOnly=true)
    public ApiModels.Edge previewConnection(UUID projectId, UUID localId, TopologyRequests.CreateConnectionRequest request,
                                             java.util.Map<UUID,ServiceApi> drafts, java.util.Map<UUID,ServiceNode> nodes) {
        var project = projects.require(projectId);
        String env = environments.require(projectId, request.environment()).getCode();
        var c = planConnection(project, env, request, drafts, nodes);
        return new ApiModels.Edge(localId, request.sourceServiceId(), request.targetServiceId(),
            request.sourceApiId(), request.targetApiId(), apiLabel(c.getSourceApi()), apiLabel(c.getTargetApi()),
            c.getTransportType(), c.getConnectionSettings(), c.getMappingRules());
    }

    private TopologyConnection planConnection(Project project, String environment,
            TopologyRequests.CreateConnectionRequest request, java.util.Map<UUID,ServiceApi> drafts) {
        return planConnection(project, environment, request, drafts, java.util.Map.of());
    }

    private TopologyConnection planConnection(Project project, String environment,
            TopologyRequests.CreateConnectionRequest request, java.util.Map<UUID,ServiceApi> drafts,
            java.util.Map<UUID,ServiceNode> nodes) {
        UUID projectId = project.getId();
        validateTransport(environment, request.transportType(), request.connectionSettings(), request.mappingRules());
        ServiceNode source = nodes.get(request.sourceServiceId());
        if (source == null) source = catalog.requireService(projectId, request.sourceServiceId());
        ServiceNode target = nodes.get(request.targetServiceId());
        if (target == null) target = catalog.requireService(projectId, request.targetServiceId());
        if (source.getId().equals(target.getId())) throw new IllegalArgumentException("Source and target service must differ");
        ServiceApi sourceApi = request.sourceApiId() == null ? null : plannedApi(request.sourceApiId(), source.getId(), "Source", drafts);
        ServiceApi targetApi = plannedApi(request.targetApiId(), target.getId(), "Target", drafts);
        return new TopologyConnection(project, environment, source, target,
            sourceApi, targetApi, request.transportType(), request.connectionSettings(), request.mappingRules());
    }

    private ServiceApi plannedApi(UUID id, UUID service, String side, java.util.Map<UUID,ServiceApi> drafts) {
        var draft = drafts.get(id);
        if (draft == null) return requireApi(id,service,side);
        if (!draft.getService().getId().equals(service)) throw new IllegalArgumentException("Invalid draft API owner");
        return draft;
    }

    @Transactional(readOnly=true)
    public ApiModels.Edge previewMapping(UUID projectId, UUID id, JsonNode mapping) {
        var c = requireConnection(projectId,id);
        connectionValidator.validate(c.getEnvironment(),c.getTransportType(),c.getConnectionSettings(),mapping);
        return new ApiModels.Edge(id,c.getSource().getId(),c.getTarget().getId(),apiId(c.getSourceApi()),
            apiId(c.getTargetApi()),apiLabel(c.getSourceApi()),apiLabel(c.getTargetApi()),c.getTransportType(),
            c.getConnectionSettings(),mapping);
    }

    @Transactional
    public ApiModels.Edge updateConnection(UUID projectId, UUID connectionId,
                                           TopologyRequests.CreateConnectionRequest request, boolean confirmProtected) {
        TopologyConnection connection = requireConnection(projectId, connectionId);
        environments.requireWritable(projectId, connection.getEnvironment(), confirmProtected);
        String environment = environments.requireWritable(projectId, request.environment(), confirmProtected).getCode();
        validateTransport(environment, request.transportType(), request.connectionSettings(), request.mappingRules());
        ServiceNode source = catalog.requireService(projectId, request.sourceServiceId());
        ServiceNode target = catalog.requireService(projectId, request.targetServiceId());
        if (source.getId().equals(target.getId())) throw new IllegalArgumentException("Source and target service must differ");
        ServiceApi sourceApi = resolveApi(request.sourceApiId(), source.getId(), "Source");
        ServiceApi targetApi = requireApi(request.targetApiId(), target.getId(), "Target");
        connection.update(environment, source, target, sourceApi, targetApi, request.transportType(),
            request.connectionSettings(), request.mappingRules());
        return edge(connection);
    }

    @Transactional
    public ApiModels.Edge rebindTargetVersion(UUID projectId, UUID connectionId,
                                             TopologyRequests.RebindTargetVersionRequest request, boolean confirmProtected) {
        var connection = connections.lockByIdAndProjectId(connectionId, projectId)
            .orElseThrow(() -> new ResourceNotFoundException("Connection not found: " + connectionId));
        environments.requireWritable(projectId, connection.getEnvironment(), confirmProtected);
        var plan = planRebind(connection, request);
        connection.update(connection.getEnvironment(), connection.getSource(), connection.getTarget(), connection.getSourceApi(),
            plan.target(), connection.getTransportType(), plan.settings(), plan.mapping());
        return edge(connection);
    }

    private record RebindPlan(ServiceApi target, JsonNode settings, JsonNode mapping) {}

    @Transactional(readOnly=true)
    public ApiModels.Edge previewRebind(UUID projectId, UUID connectionId,
                                        TopologyRequests.RebindTargetVersionRequest request) {
        var connection = requireConnection(projectId, connectionId);
        var plan = planRebind(connection, request);
        return new ApiModels.Edge(connectionId, connection.getSource().getId(), connection.getTarget().getId(),
            apiId(connection.getSourceApi()), plan.target().getId(), apiLabel(connection.getSourceApi()),
            apiLabel(plan.target()), connection.getTransportType(), plan.settings(), plan.mapping());
    }

    @Transactional(readOnly=true)
    public ApiModels.Edge previewDesignRebind(UUID projectId,UUID connectionId,UUID previousApiId,UUID nextApiId,
                                             ServiceApi draft,JsonNode settings,JsonNode mapping) {
        var connection=requireConnection(projectId,connectionId);
        var previous=expectedTarget(connection,previousApiId);
        var next=plannedApi(nextApiId,connection.getTarget().getId(),"Target",
            draft==null ? java.util.Map.of() : java.util.Map.of(nextApiId,draft));
        var plan=planRebind(connection,previous,next,mapping,settings);
        return new ApiModels.Edge(connectionId,connection.getSource().getId(),connection.getTarget().getId(),
            apiId(connection.getSourceApi()),nextApiId,apiLabel(connection.getSourceApi()),apiLabel(next),
            connection.getTransportType(),plan.settings(),plan.mapping());
    }

    private RebindPlan planRebind(TopologyConnection connection, TopologyRequests.RebindTargetVersionRequest request) {
        var previous=expectedTarget(connection,request.expectedTargetApiId());
        var next = requireApi(request.targetApiId(), connection.getTarget().getId(), "Target");
        return planRebind(connection,previous,next,request.mappingRules(),null);
    }

    private ServiceApi expectedTarget(TopologyConnection connection,UUID expected) {
        var previous = connection.getTargetApi();
        if (previous == null || !previous.getId().equals(expected)) {
            throw new CompatibilityViolationException("The connection target changed. Reload the connection and retry.");
        }
        return previous;
    }

    private RebindPlan planRebind(TopologyConnection connection,ServiceApi previous,ServiceApi next,
                                 JsonNode requestedMapping,JsonNode requestedSettings) {
        if (!previous.getName().equals(next.getName()) || previous.getPattern() != next.getPattern()) {
            throw new CompatibilityViolationException("Choose another version of the same target operation");
        }
        JsonNode mapping=requestedMapping==null ? connection.getMappingRules() : requestedMapping;
        JsonNode sourceSchema = connection.getSourceApi() == null ? null : connection.getSourceApi().getRequestSchema();
        connectionValidator.validateVersionMapping(previous.getRequestSchema(), sourceSchema, next.getRequestSchema(), mapping);
        if (mapping != null && !mapping.isNull()) {
            if (next.getHttpOperation() != null && !next.getHttpOperation().requestBody()) {
                throw new CompatibilityViolationException("The target operation does not accept a body mapping");
            }
            var normalized = (ObjectNode) mapping.deepCopy();
            normalized.remove("target_contract");
            normalized.put("target_api", apiLabel(next));
            mapping = normalized;
        }
        JsonNode settings=requestedSettings==null ? rebindSettings(connection,previous,next) : requestedSettings;
        if (requestedSettings!=null && "REST".equals(connection.getTransportType()) && next.getHttpOperation()!=null)
            validateRebindEndpoint(next,settings.path("target_endpoint").asText());
        validateTransport(connection.getEnvironment(), connection.getTransportType(), settings, mapping);
        return new RebindPlan(next, settings, mapping);
    }

    private JsonNode rebindSettings(TopologyConnection connection, ServiceApi previous, ServiceApi next) {
        JsonNode settings = connection.getConnectionSettings();
        if (!"REST".equals(connection.getTransportType()) || next.getHttpOperation() == null) return settings;
        String endpoint = settings.path("target_endpoint").asText();
        if (previous.getHttpOperation() != null && endpoint.equals(previous.getHttpOperation().path())) {
            return ((ObjectNode) settings.deepCopy()).put("target_endpoint", "/");
        }
        validateRebindEndpoint(next,endpoint);
        return settings;
    }

    private void validateRebindEndpoint(ServiceApi next,String endpoint) {
        if (!"/".equals(endpoint) && !HttpOperation.placeholders(endpoint).equals(HttpOperation.placeholders(next.getHttpOperation().path())))
            throw new CompatibilityViolationException("The custom endpoint needs the new operation's path parameters");
    }

    @Transactional
    public ApiModels.Edge updateConnectionMapping(UUID projectId, UUID connectionId, JsonNode mappingRules,
                                                  boolean confirmProtected) {
        TopologyConnection connection = requireConnection(projectId, connectionId);
        environments.requireWritable(projectId, connection.getEnvironment(), confirmProtected);
        connectionValidator.validate(connection.getEnvironment(), connection.getTransportType(), connection.getConnectionSettings(), mappingRules);
        connection.updateMapping(mappingRules);
        return edge(connection);
    }

    @Transactional
    public void deleteConnection(UUID projectId, UUID connectionId, boolean confirmProtected) {
        TopologyConnection connection = requireConnection(projectId, connectionId);
        environments.requireWritable(projectId, connection.getEnvironment(), confirmProtected);
        connections.delete(connection);
    }

    private void validateTransport(String environment, String transport, JsonNode settings, JsonNode mapping) {
        if (!TRANSPORTS.contains(transport)) throw new IllegalArgumentException("Unsupported transport: " + transport);
        connectionValidator.validate(environment, transport, settings, mapping);
    }

    private TopologyConnection requireConnection(UUID projectId, UUID connectionId) {
        return connections.findByIdAndProjectId(connectionId, projectId)
            .orElseThrow(() -> new ResourceNotFoundException("Connection not found: " + connectionId));
    }

    private ServiceApi resolveApi(UUID apiId, UUID serviceId, String side) {
        if (apiId == null) return null;
        return requireApi(apiId, serviceId, side);
    }

    private ServiceApi requireApi(UUID apiId, UUID serviceId, String side) {
        return apis.findByIdAndServiceId(apiId, serviceId)
            .orElseThrow(() -> new ResourceNotFoundException(side + " API does not belong to the selected service: " + apiId));
    }

    private ApiModels.Edge edge(TopologyConnection connection) {
        return new ApiModels.Edge(connection.getId(), connection.getSource().getId(), connection.getTarget().getId(),
            apiId(connection.getSourceApi()), apiId(connection.getTargetApi()),
            apiLabel(connection.getSourceApi()), apiLabel(connection.getTargetApi()),
            connection.getTransportType(), connection.getConnectionSettings(), connection.getMappingRules());
    }

    private UUID apiId(ServiceApi api) { return api == null ? null : api.getId(); }

    private String apiLabel(ServiceApi api) {
        return api == null ? null : api.getName() + " v" + api.getVersion();
    }
}
