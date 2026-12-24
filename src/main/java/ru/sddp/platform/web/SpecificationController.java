package ru.sddp.platform.web;

import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.security.Principal;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.service.ProjectService;
import ru.sddp.platform.service.ResourceNotFoundException;
import tools.jackson.databind.ObjectMapper;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/specifications")
@ConditionalOnProperty(name = "sddp.specifications.enabled", havingValue = "true")
public class SpecificationController {
    public record Create(@NotBlank @Size(max=240) String title, Boolean russian, String template) {}
    public record Block(@NotNull UUID id, @NotNull @Size(max=200000) String markdown) {}
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public record Discussion(@NotNull UUID id,@NotNull UUID block,@Min(0) int start,@Min(0) int end,
                             @NotNull @Size(max=8000) String quote,@NotNull @Size(max=8000) String text,
                             @Pattern(regexp="comment|pending|accepted|rejected") @NotNull String state,
                             UUID parent,@Size(max=512) @Pattern(regexp="(?:/(?:[^~/]|~[01])*)+") String pointer,
                             UUID aiRun) {}
    public record Document(@Min(1) @Max(1) int format, @NotEmpty @Size(max=500) List<@NotNull @Valid Block> blocks,
        @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_EMPTY)
        @Size(max=500) List<@NotNull @Valid Discussion> discussions) {}

    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final ProjectService projects;
    @org.springframework.beans.factory.annotation.Value("${sddp.specifications.collaboration-enabled:false}")
    private boolean collaborationEnabled;

    public SpecificationController(JdbcTemplate db, ObjectMapper json, ProjectService projects) {
        this.db = db;
        this.json = json;
        this.projects = projects;
    }

    @GetMapping
    public List<Map<String,Object>> list(@PathVariable UUID projectId) {
        projects.require(projectId);
        return db.queryForList("select id,title,version,template_version from specifications where project_id=? order by title,id", projectId);
    }

    @GetMapping("/search")
    public List<Map<String,Object>> search(@PathVariable UUID projectId,@RequestParam String q) {
        projects.require(projectId);
        String query=q.strip();
        if (query.length()<2 || query.length()>120) throw new IllegalArgumentException("Search text must be 2–120 characters");
        return db.queryForList("""
            select s.id,s.title,s.template_version,s.version,match.block_id,match.excerpt
            from specifications s join spec_revisions r on r.project_id=s.project_id and r.spec_id=s.id and r.version=s.version
            left join lateral (
                select item->>'id' block_id,substring(item->>'markdown' from greatest(1,
                    strpos(lower(item->>'markdown'),lower(?))-45) for 180) excerpt
                from jsonb_array_elements(r.document->'blocks') with ordinality as blocks(item,position)
                where strpos(lower(item->>'markdown'),lower(?))>0 order by position limit 1
            ) match on true
            where s.project_id=? and (match.block_id is not null or strpos(lower(s.title),lower(?))>0)
            order by s.title,s.id limit 30
            """,query,query,projectId,query);
    }

    @PostMapping
    @Transactional
    public ResponseEntity<?> create(@PathVariable UUID projectId, @Valid @RequestBody Create input, Principal user) {
        UUID id=createDraft(projectId,input,user,null);
        return read(projectId,id,1L);
    }

    UUID createDraft(UUID projectId,Create input,Principal user,String goal) {
        projects.require(projectId);
        UUID id = UUID.randomUUID();
        String template = Objects.requireNonNullElse(input.template(), "feature-rfc");
        var headings = switch (template) {
            case "feature-rfc" -> Boolean.TRUE.equals(input.russian())
                ? List.of("Бизнес-цель","Пользовательский сценарий","API-контракты","Нефункциональные требования","Критерии приёмки")
                : List.of("Business goal","User flow","API contracts","Non-functional requirements","Acceptance criteria");
            case "adr" -> Boolean.TRUE.equals(input.russian())
                ? List.of("Контекст","Варианты","Решение","Последствия")
                : List.of("Context","Options","Decision","Consequences");
            case "integration" -> Boolean.TRUE.equals(input.russian())
                ? List.of("Участники","Контракты","Маппинг","Обработка ошибок","Приёмка")
                : List.of("Participants","Contracts","Mapping","Error handling","Acceptance");
            case "change-request" -> Boolean.TRUE.equals(input.russian())
                ? List.of("Причина","Изменения","Влияние","План отката")
                : List.of("Reason","Changes","Impact","Rollback plan");
            default -> throw new IllegalArgumentException("Unknown specification template");
        };
        var blocks = new ArrayList<Block>();
        for (String heading : headings) {
            blocks.add(new Block(UUID.randomUUID(),"## "+heading+"\n\n"+(blocks.isEmpty() && goal!=null ? goal : "")));
        }
        db.update("insert into specifications(id,project_id,title,template_version) values (?,?,?,?)",
            id,projectId,input.title().strip(),template + "@1");
        append(projectId,id,1,new Document(1,blocks,List.of()),user);
        return id;
    }

    @GetMapping("/{id}/revisions")
    public List<Map<String,Object>> history(@PathVariable UUID projectId, @PathVariable UUID id) {
        return db.queryForList("""
            select version,author,created_at from spec_revisions
            where project_id=? and spec_id=? order by version desc
            """,projectId,id);
    }

    @GetMapping("/{id}")
    public ResponseEntity<?> read(@PathVariable UUID projectId, @PathVariable UUID id,
                                  @RequestParam(required=false) Long version) {
        var rows = db.queryForList("""
            select s.id,s.title,r.version,r.document::text as document,
                coalesce((select review.status from rfc_reviews review where review.project_id=s.project_id
                    and review.specification_id=s.id and review.revision=r.version
                    order by (review.status='APPROVED') desc,review.submitted_at desc limit 1),'DRAFT') as status
            from specifications s
            join spec_revisions r on r.project_id=s.project_id and r.spec_id=s.id
            where s.project_id=? and s.id=? and r.version=coalesce(?,s.version)
            """,projectId,id,version);
        if (rows.isEmpty()) throw new ResourceNotFoundException("Specification revision not found");
        var row = rows.getFirst();
        row.put("document",json.readTree((String)row.get("document")));
        row.put("collaboration",collaborationEnabled);
        return ResponseEntity.ok().eTag(tag(id,(Long)row.get("version"))).body(row);
    }

    @PatchMapping("/{id}")
    @Transactional
    public ResponseEntity<?> save(@PathVariable UUID projectId, @PathVariable UUID id,
                                  @RequestHeader("If-Match") String expected,
                                  @RequestHeader(value="X-RFC-Sequence",required=false) Long sequence,
                                  @Valid @RequestBody Document document, Principal user) {
        if (document.blocks().stream().map(Block::id).distinct().count() != document.blocks().size())
            throw new IllegalArgumentException("Duplicate block ID");
        validateDiscussions(projectId,id,document);
        var versions = db.queryForList("""
            select version from specifications where project_id=? and id=? for update
            """,Long.class,projectId,id);
        if (versions.isEmpty()) throw new ResourceNotFoundException("Specification not found");
        long current = versions.getFirst();
        if (!tag(id,current).equals(expected))
            throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED);
        long journal = db.queryForObject("""
            select coalesce(max(sequence),0) from rfc_collaboration_updates
            where project_id=? and spec_id=? and version=?
            """,Long.class,projectId,id,current);
        if ((sequence != null || journal != 0) && !Objects.equals(sequence,journal))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Reload the live draft before checkpointing");
        db.update("update specifications set version=version+1 where project_id=? and id=?",projectId,id);
        append(projectId,id,current+1,document,user);
        return read(projectId,id,current+1);
    }

    private void validateDiscussions(UUID projectId, UUID id, Document document) {
        if (document.discussions()==null) return;
        var index=new HashMap<UUID,Discussion>();
        for (var item : document.discussions()) {
            if (index.putIfAbsent(item.id(),item)!=null || item.start()>item.end())
                throw new IllegalArgumentException("Invalid discussion anchor");
            if ("comment".equals(item.state()) && item.text().isBlank())
                throw new IllegalArgumentException("Empty comment");
            if (item.aiRun()!=null && ("comment".equals(item.state()) || !Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from rfc_ai_runs where project_id=? and specification_id=?
                    and id=? and block_id=? and status='PREVIEW')
                """,Boolean.class,projectId,id,item.aiRun(),item.block()))))
                throw new IllegalArgumentException("AI run does not belong to this RFC block");
        }
        for (var item : document.discussions()) {
            var seen=new HashSet<UUID>();
            var child=item;
            while (child.parent()!=null) {
                var parent=index.get(child.parent());
                if (parent==null || !parent.block().equals(item.block()) || !seen.add(parent.id()) || seen.size()>32)
                    throw new IllegalArgumentException("Invalid discussion thread");
                child=parent;
            }
        }
    }

    private static String tag(UUID id,long version) {
        return "\"" + id + "-" + version + "\"";
    }

    private void append(UUID project, UUID id, long version, Document document, Principal user) {
        db.update("""
            insert into spec_revisions(project_id,spec_id,version,author,document)
            values (?,?,?,?,cast(? as jsonb))
            """,project,id,version,user == null ? "local" : user.getName(),json.writeValueAsString(document));
    }
}
