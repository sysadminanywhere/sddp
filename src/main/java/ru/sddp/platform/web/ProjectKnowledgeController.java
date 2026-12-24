package ru.sddp.platform.web;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
import ru.sddp.platform.config.ProjectAccessPolicy;
import ru.sddp.platform.service.ProjectSemanticSearch;
import ru.sddp.platform.service.ProjectService;
import ru.sddp.platform.service.ResourceNotFoundException;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/knowledge")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class ProjectKnowledgeController {
    public enum Kind { GLOSSARY, STANDARD }
    public enum SearchMode { TEXT, SEMANTIC }
    public record Entry(@NotNull Kind kind,@NotBlank @Size(max=240) String title,@NotBlank @Size(max=12000) String content) {}
    public record SourceOption(String slug,Kind kind,String title) {}
    private final JdbcTemplate db;
    private final ProjectService projects;
    private final ProjectSemanticSearch semantic;
    private final ObjectProvider<ProjectAccessPolicy> permissions;

    public ProjectKnowledgeController(JdbcTemplate db,ProjectService projects,ProjectSemanticSearch semantic,
            ObjectProvider<ProjectAccessPolicy> permissions) {
        this.db=db;
        this.projects=projects;
        this.semantic=semantic;
        this.permissions=permissions;
    }

    @PutMapping("/{slug}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void put(@PathVariable UUID projectId,@PathVariable String slug,@Valid @RequestBody Entry entry) {
        projects.require(projectId);
        if (!slug.matches("[a-z0-9][a-z0-9-]{0,79}")) throw new IllegalArgumentException("Invalid knowledge entry slug");
        db.update("""
            insert into project_knowledge(project_id,slug,kind,title,content) values (?,?,?,?,?)
            on conflict(project_id,slug) do update set kind=excluded.kind,title=excluded.title,content=excluded.content
            """,projectId,slug,entry.kind().name(),entry.title(),entry.content());
    }

    @GetMapping("/{slug}")
    public Map<String,Object> entry(@PathVariable UUID projectId,@PathVariable String slug) {
        var rows=db.queryForList("""
            select slug,kind,title,content from project_knowledge where project_id=? and slug=?
            """,projectId,slug);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Knowledge entry not found");
        return rows.getFirst();
    }

    @GetMapping
    public List<SourceOption> sourceOptions(@PathVariable UUID projectId,@RequestParam(defaultValue="") String q) {
        projects.require(projectId);
        String query=q.strip();
        if (query.length()>120) throw new IllegalArgumentException("Search text must be at most 120 characters");
        return db.query("""
            select slug,kind,title from project_knowledge
            where project_id=? and strpos(lower(title),lower(?))>0
            order by title,slug limit 40
            """,(row,index)->new SourceOption(row.getString("slug"),Kind.valueOf(row.getString("kind")),
                row.getString("title")),projectId,query);
    }

    @GetMapping("/search")
    public List<Map<String,Object>> search(@PathVariable UUID projectId,@RequestParam String q,
            @RequestParam(defaultValue="TEXT") SearchMode mode) {
        projects.require(projectId);
        String query=q.strip();
        if (query.length()<2 || query.length()>120) throw new IllegalArgumentException("Search text must be 2–120 characters");
        if (mode==SearchMode.SEMANTIC) return semantic.search(projectId,query);
        return db.queryForList("""
            with terms as (select cast(? as uuid) p,lower(cast(? as text)) q),
            matches as (
                select k.kind,k.slug as id,k.title,substring(k.content from greatest(1,strpos(lower(k.content),q)-45) for 180) excerpt,
                    null::text as service_id
                from project_knowledge k,terms where k.project_id=p and (strpos(lower(k.title),q)>0 or strpos(lower(k.content),q)>0)
                union all
                select 'SERVICE',s.id::text,s.name,coalesce(s.description,''),s.id::text from services s,terms
                where s.project_id=p and (strpos(lower(s.name),q)>0 or strpos(lower(coalesce(s.description,'')),q)>0)
                union all
                select 'API',a.id::text,a.name||' v'||a.version,s.name,s.id::text
                from service_apis a join services s on s.id=a.service_id,terms
                where s.project_id=p and strpos(lower(a.name||' v'||a.version),q)>0
                union all
                select 'CONNECTION',c.id::text,s.name||' → '||t.name,c.environment,null::text
                from topology_connections c join services s on s.id=c.source_service_id
                join services t on t.id=c.target_service_id,terms
                where c.project_id=p and strpos(lower(s.name||' → '||t.name),q)>0
            )
            select * from matches order by title,kind,id limit 40
            """,projectId,query);
    }

    @GetMapping("/semantic")
    public Map<String,Object> semanticStatus(@PathVariable UUID projectId,Authentication auth) {
        projects.require(projectId);
        var status=semantic.status(projectId);
        var policy=permissions.getIfAvailable();
        return Map.of("jobState",semantic.jobState(projectId),"enabled",status.enabled(),"pending",status.pending(),"total",status.total(),
            "canRefresh",status.enabled() && (policy==null || policy.hasPermission(auth,projectId.toString(),"design")));
    }

    @PostMapping("/semantic")
    public ProjectSemanticSearch.Status refreshSemantic(@PathVariable UUID projectId,
            @RequestParam(defaultValue="REFRESH") ProjectSemanticSearch.Action action) {
        projects.require(projectId);
        return semantic.refresh(projectId,action);
    }
}
