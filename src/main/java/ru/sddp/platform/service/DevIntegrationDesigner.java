package ru.sddp.platform.service;

import jakarta.validation.Validator;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.api.ApiModels;
import ru.sddp.platform.api.TopologyRequests;
import ru.sddp.platform.domain.ApiPattern;
import ru.sddp.platform.domain.ServiceApi;
import ru.sddp.platform.domain.ServiceNode;
import ru.sddp.platform.domain.ServiceType;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Service
public class DevIntegrationDesigner {
    private static final String DESIGN_FIELDS = """
        The integration fields are sourceService, targetService, apiName, apiVersion,
        requestSchema and responseSchema (JSON Schema objects), host, port (integer), path (beginning with /),
        and assumptions (string). Use distinct service names and list any assumed values in assumptions.
        Use a bare hostname such as "billing", with no scheme, port or path in the host field.
        """;

    public record Design(@NotBlank @Size(max=120) String sourceService,
                         @NotBlank @Size(max=120) String targetService,
                         @NotBlank @Size(max=80) String apiName,
                         @NotBlank @Size(max=50) String apiVersion,
                         @NotNull JsonNode requestSchema, JsonNode responseSchema,
                         @NotBlank @Size(max=253) String host, @Min(1) @Max(65535) int port,
                         @NotBlank @Size(max=512) @Pattern(regexp="/[^\\s]*") String path,
                         @Size(max=2000) String assumptions) {}

    public record NewProject(@NotBlank @Size(max=240) String name, @NotBlank @Size(max=2000) String purpose,
                             @NotNull @Valid Design integration) {}

    public record Projection(Map<UUID,ServiceNode> nodes, UUID apiId, ServiceApi api, ApiModels.Edge edge) {}

    private final RfcAiProvider provider;
    private final Validator validator;
    private final ObjectMapper json;
    private final ProjectService projects;
    private final ServiceCatalogService catalog;
    private final TopologyWriteService topology;
    private final ApiSchemaValidator schemas;

    public DevIntegrationDesigner(RfcAiProvider provider, Validator validator, ObjectMapper json, ProjectService projects,
                                  ServiceCatalogService catalog, TopologyWriteService topology, ApiSchemaValidator schemas) {
        this.provider=provider;
        this.validator=validator;
        this.json=json;
        this.projects=projects;
        this.catalog=catalog;
        this.topology=topology;
        this.schemas=schemas;
    }

    public Design suggest(String prompt, boolean allowRemote) {
        return suggest(prompt,allowRemote,"""
            Design exactly two new services, one target request/response API and one REST connection in DEV.
            Return only a JSON object with the integration fields below.
            """+DESIGN_FIELDS,Design.class);
    }

    public NewProject suggestProject(String prompt, boolean allowRemote) {
        return suggest(prompt,allowRemote,"""
            Design a new project with exactly two services, one target request/response API and one REST connection in DEV.
            Return only a JSON object with name (a short project name), purpose (a short description of the goal),
            and integration (an object containing the fields below).
            """+DESIGN_FIELDS,NewProject.class);
    }

    public RfcAiProvider.Status status() {
        return provider.status();
    }

    private <T> T suggest(String prompt, boolean allowRemote, String instructions, Class<T> type) {
        var mode=provider.status().mode();
        if (mode==RfcAiProvider.Mode.DISABLED || (mode==RfcAiProvider.Mode.REMOTE && !allowRemote))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Enable AI or confirm remote processing");
        String context=mode==RfcAiProvider.Mode.REMOTE ? AiContextFilter.apply(prompt).markdown() : prompt;
        try {
            String answer=provider.propose(instructions,context).strip();
            if (answer.startsWith("```json") && answer.endsWith("```"))
                answer=answer.substring(7,answer.length()-3).strip();
            var design=json.readValue(answer,type);
            if (design==null || !validator.validate(design).isEmpty()) throw new IllegalArgumentException("Invalid design");
            return design;
        } catch (IllegalStateException | IllegalArgumentException | tools.jackson.core.JacksonException ex) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"AI provider did not return a usable DEV integration");
        }
    }

    public Projection project(UUID projectId, UUID id, Design design) {
        var project=projects.require(projectId);
        String sourceName=design.sourceService().trim(), targetName=design.targetService().trim();
        if (sourceName.equals(targetName) || catalog.listServices(projectId).stream()
                .anyMatch(node -> node.name().equals(sourceName) || node.name().equals(targetName)))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Choose two distinct, new service names");
        schemas.validate(design.requestSchema());
        if (design.responseSchema()!=null && !design.responseSchema().isNull()) schemas.validate(design.responseSchema());
        UUID sourceId=localId(id,"source"), targetId=localId(id,"target"), apiId=localId(id,"api");
        var source=ServiceNode.draft(sourceId,project,sourceName,ServiceType.CORE);
        var target=ServiceNode.draft(targetId,project,targetName,ServiceType.CORE);
        var nodes=Map.of(sourceId,source,targetId,target);
        var contract=apiRequest(design);
        var api=new ServiceApi(target,contract.name(),contract.version(),null,contract.pattern(),
            contract.requestSchema(),contract.responseSchema());
        var edge=topology.previewConnection(projectId,id,connection(design,sourceId,targetId,apiId),Map.of(apiId,api),nodes);
        return new Projection(nodes,apiId,api,edge);
    }

    public Map<UUID,UUID> apply(UUID projectId, UUID id, Design design, boolean confirmProtected) {
        UUID source=catalog.createService(projectId,new TopologyRequests.CreateServiceRequest(
            design.sourceService().trim(),ServiceType.CORE,null)).id();
        UUID target=catalog.createService(projectId,new TopologyRequests.CreateServiceRequest(
            design.targetService().trim(),ServiceType.CORE,null)).id();
        UUID api=catalog.createApi(projectId,target,apiRequest(design)).id();
        UUID edge=topology.addConnection(projectId,connection(design,source,target,api),confirmProtected).id();
        return Map.of(localId(id,"source"),source,localId(id,"target"),target,localId(id,"api"),api,id,edge);
    }

    private TopologyRequests.CreateApiRequest apiRequest(Design design) {
        var response=design.responseSchema();
        return new TopologyRequests.CreateApiRequest(design.apiName().trim(),design.apiVersion().trim(),null,
            ApiPattern.REQUEST_RESPONSE,design.requestSchema(),response!=null && response.isNull() ? null : response);
    }

    private TopologyRequests.CreateConnectionRequest connection(Design design,UUID source,UUID target,UUID api) {
        String host=design.host().trim();
        String portSuffix=":"+design.port();
        if (host.endsWith(portSuffix)) host=host.substring(0,host.length()-portSuffix.length());
        if (!host.matches("[A-Za-z0-9][A-Za-z0-9.-]*"))
            throw new IllegalArgumentException("Use a hostname or IPv4 address without a scheme, port or path");
        var settings=json.createObjectNode().put("host",host).put("port",design.port())
            .put("target_endpoint",design.path());
        return new TopologyRequests.CreateConnectionRequest("DEV",source,target,null,api,"REST",settings,null);
    }

    private static UUID localId(UUID id,String role) {
        return UUID.nameUUIDFromBytes((id+":"+role).getBytes(StandardCharsets.UTF_8));
    }
}
