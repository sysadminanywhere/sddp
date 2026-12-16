package ru.sddp.platform.web;

import java.util.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.transaction.annotation.Isolation;
import ru.sddp.platform.api.TopologyRequests;
import ru.sddp.platform.service.TopologyWriteService;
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

    public ChangeSetController(JdbcTemplate db, ObjectMapper json, TopologyWriteService topology) {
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

    public record Rebind(@NotNull UUID connectionId,
                         @Valid @NotNull TopologyRequests.RebindTargetVersionRequest rebind) {}

    @PostMapping("/change-sets/{id}/operations")
    @Transactional(isolation=Isolation.REPEATABLE_READ)
    public Object propose(@PathVariable UUID projectId, @PathVariable UUID id,
                          @Valid @RequestBody Rebind operation) {
        var bases = db.queryForList("""
            select b.model=sddp_architecture(c.project_id) as fresh,
                   b.model->'connections'->cast(? as text)->>'environment' as env
            from change_sets c join architecture_revisions b on b.project_id=c.project_id and b.id=c.base_id
            where c.project_id=? and c.id=?
            """,operation.connectionId(),projectId,id);
        if (bases.isEmpty()) throw new ResourceNotFoundException("Change set not found");
        var base = bases.getFirst();
        if (!Boolean.TRUE.equals(base.get("fresh")))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Architecture changed. Compare with the baseline first.");
        if (base.get("env") == null) throw new ResourceNotFoundException("Connection not found in baseline");
        var proposed = topology.previewRebind(projectId,operation.connectionId(),operation.rebind());
        int added = db.update("""
            insert into change_operations(project_id,change_set_id,connection_id,environment,operation,payload,proposed)
            values (?,?,?,?,'REBIND_TARGET',cast(? as jsonb),cast(? as jsonb))
            on conflict do nothing
            """,projectId,id,operation.connectionId(),base.get("env"),
            json.writeValueAsString(operation.rebind()),json.writeValueAsString(proposed));
        if (added == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Connection already has a proposed change");
        return proposed;
    }

    @DeleteMapping("/change-sets/{id}/operations/{connectionId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void discard(@PathVariable UUID projectId,@PathVariable UUID id,@PathVariable UUID connectionId) {
        int count = db.update("""
            delete from change_operations where project_id=? and change_set_id=? and connection_id=?
            """,projectId,id,connectionId);
        if (count != 1) throw new ResourceNotFoundException("Proposed operation not found");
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
            select proposed::text from change_operations where project_id=? and change_set_id=?
            and environment=coalesce(?,environment) order by connection_id
            """,String.class,projectId,id,environment);
        return Map.of("stale",stale,"changes",changes,"proposals",proposals.stream().map(json::readTree).toList());
    }
}
