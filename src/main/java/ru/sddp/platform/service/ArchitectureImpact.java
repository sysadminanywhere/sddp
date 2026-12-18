package ru.sddp.platform.service;

import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Service
public class ArchitectureImpact {
    private final JdbcTemplate db;
    private final ObjectMapper json;

    public ArchitectureImpact(JdbcTemplate db,ObjectMapper json) {
        this.db=db;
        this.json=json;
    }

    private record Edge(UUID id,UUID source,UUID target,UUID sourceApi,UUID targetApi,String environment,
                        String consumer,String provider,JsonNode mappings) {}
    private record Endpoint(UUID service,String environment) {}
    private record Path(Edge edge,List<UUID> connections,Set<UUID> services) {}

    public List<Map<String,Object>> analyze(UUID projectId,UUID set) {
        var edges = db.query("""
            select c.*,s.name as consumer,t.name as provider from topology_connections c
            join services s on s.id=c.source_service_id join services t on t.id=c.target_service_id
            where c.project_id=? order by c.id
            """,(row,index)->new Edge(row.getObject("id",UUID.class),
                row.getObject("source_service_id",UUID.class),row.getObject("target_service_id",UUID.class),
                row.getObject("source_api_id",UUID.class),row.getObject("target_api_id",UUID.class),
                row.getString("environment"),row.getString("consumer"),row.getString("provider"),
                json.readTree(Objects.toString(row.getString("mapping_rules"),"null")).path("transformations")),projectId);
        var byTarget = new HashMap<Endpoint,List<Edge>>();
        var byApi = new HashMap<UUID,Set<Edge>>();
        var byId = new HashMap<UUID,Edge>();
        for (var edge : edges) {
            byTarget.computeIfAbsent(new Endpoint(edge.target(),edge.environment()),key->new ArrayList<>()).add(edge);
            for (var api : Arrays.asList(edge.sourceApi(),edge.targetApi())) {
                if (api!=null) byApi.computeIfAbsent(api,key->new LinkedHashSet<>()).add(edge);
            }
            byId.put(edge.id(),edge);
        }
        var references = new HashMap<UUID,List<Map<String,Object>>>();
        for (var ref : db.queryForList("""
            select r.connection_id,r.spec_id,r.requirement_key,s.title from connection_requirements r
            join specifications s on r.project_id=s.project_id and r.spec_id=s.id
            where r.project_id=? order by s.title,r.requirement_key
            """,projectId)) references.computeIfAbsent((UUID)ref.get("connection_id"),key->new ArrayList<>()).add(ref);
        var owners = new HashMap<UUID,Map<String,Object>>();
        for (var owner : db.queryForList("select service_id,name,url from service_owners where project_id=?",projectId))
            owners.put((UUID)owner.get("service_id"),owner);
        var result = new ArrayList<Map<String,Object>>();
        for (var operation : db.queryForList("""
            select object_id,operation,payload->>'apiId' as previous_api,proposed->>'targetApiId' as proposed_target
            from change_operations
            where project_id=? and change_set_id=? order by object_id
            """,projectId,set)) {
            UUID id = (UUID)operation.get("object_id");
            String kind = (String)operation.get("operation");
            Collection<Edge> direct = switch (kind) {
                case "ADD_API_VERSION" -> byApi.getOrDefault(UUID.fromString((String)operation.get("previous_api")),Set.of());
                case "DELETE_API_VERSION" -> byApi.getOrDefault(id,Set.of());
                case "REBIND_TARGET","UPDATE_MAPPING","DELETE_CONNECTION" -> byId.containsKey(id)
                    ? List.of(byId.get(id)) : List.of();
                default -> List.of();
            };
            var pending = new ArrayDeque<Path>();
            for (var edge : direct) {
                var services = new HashSet<>(List.of(edge.source(),edge.target()));
                pending.add(new Path(edge,List.of(edge.id()),services));
            }
            var visited = new HashSet<UUID>();
            while (!pending.isEmpty()) {
                var path = pending.remove();
                var edge = path.edge();
                if (!visited.add(edge.id())) continue;
                var item = new LinkedHashMap<String,Object>();
                item.put("proposal",id);
                item.put("connection",edge.id());
                item.put("environment",edge.environment());
                item.put("consumer",edge.consumer());
                item.put("dependency",path.connections().size()==1 ? "DIRECT" : "INDIRECT");
                item.put("assessment",path.connections().size()==1 ? "ACTIVE_BINDING" : "POTENTIAL_UPSTREAM");
                item.put("source_api",edge.sourceApi());
                item.put("target_api",edge.targetApi());
                item.put("operation",kind);
                item.put("proposed_target_api",path.connections().size()==1 ? operation.get("proposed_target") : null);
                item.put("mapping_rules",edge.mappings().size());
                var fields = json.createArrayNode();
                for (var mapping : edge.mappings()) {
                    if (!mapping.path("to").isTextual()) continue;
                    var field = fields.addObject().put("to",mapping.path("to").asText());
                    if (mapping.has("from")) field.set("from",mapping.path("from"));
                }
                item.put("mapping_fields",fields);
                item.put("path",path.connections().stream().map(byId::get).map(step->Map.of(
                    "connection",step.id(),"service",step.source(),"consumer",step.consumer(),"provider",step.provider())).toList());
                item.put("rfcs",path.connections().stream().flatMap(connection->references
                    .getOrDefault(connection,List.of()).stream()).distinct().toList());
                item.put("owners",path.services().stream().sorted().map(owners::get).filter(Objects::nonNull).toList());
                result.add(item);
                for (var upstream : byTarget.getOrDefault(new Endpoint(edge.source(),edge.environment()),List.of())) {
                    if (path.services().contains(upstream.source())) continue;
                    var lineage = new ArrayList<UUID>();
                    lineage.add(upstream.id());
                    lineage.addAll(path.connections());
                    var services = new HashSet<>(path.services());
                    services.add(upstream.source());
                    pending.add(new Path(upstream,lineage,services));
                }
            }
        }
        return result;
    }
}
