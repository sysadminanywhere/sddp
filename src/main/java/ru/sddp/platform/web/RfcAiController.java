package ru.sddp.platform.web;

import java.util.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.service.ResourceNotFoundException;
import ru.sddp.platform.service.RfcAiProvider;
import ru.sddp.platform.service.AiContextFilter;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;
import tools.jackson.databind.ObjectMapper;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/specifications")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class RfcAiController {
    public record Skill(String key,int version,String title) {}
    public record Request(@NotNull UUID block,@Min(1) long revision,
                          @NotBlank @Size(max=60) String skill,@Min(1) int version,boolean allowRemote) {}
    public record Proposal(UUID run,UUID block,long revision,String skill,int version,String markdown,int redactions) {}
    private final JdbcTemplate db;
    private final RfcAiProvider provider;
    private final ObjectMapper json;
    private final ru.sddp.platform.service.RfcMcpClient mcp;

    public RfcAiController(JdbcTemplate db,RfcAiProvider provider,ObjectMapper json,ru.sddp.platform.service.RfcMcpClient mcp) {
        this.db=db;
        this.provider=provider;
        this.json=json;
        this.mcp=mcp;
    }

    public record SourceRequest(@Pattern(regexp="[0-9a-f]{40}") @NotNull String commit,
                                @NotBlank @Size(max=240) String path) {}

    @PostMapping("/{id}/mcp-source")
    public ru.sddp.platform.service.RfcMcpClient.Source source(@PathVariable UUID projectId,@PathVariable UUID id,
            @Valid @RequestBody SourceRequest source) {
        if (!mcp.available(projectId) || db.queryForList(
                "select id from specifications where project_id=? and id=?",UUID.class,projectId,id).isEmpty())
            throw new ResourceNotFoundException("MCP source is not enabled for this RFC");
        try {
            return mcp.read(projectId,source.commit(),source.path());
        } catch (IllegalStateException ex) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"MCP repository source unavailable");
        }
    }

    @GetMapping("/ai-skills")
    public Map<String,Object> skills(@PathVariable UUID projectId) {
        if (db.queryForList("select id from projects where id=?",UUID.class,projectId).isEmpty())
            throw new ResourceNotFoundException("Project not found");
        return Map.of("provider",provider.status(),"mcpSource",mcp.available(projectId),
            "contextFilter",provider.status().mode()==RfcAiProvider.Mode.REMOTE
            ? "KNOWN_SECRET_PATTERNS_AND_EMAIL" : "NONE","skills",db.query("""
            select skill_key,version,title from ai_skill_versions order by skill_key,version desc
            """,(row,index)->new Skill(row.getString(1),row.getInt(2),row.getString(3))));
    }

    @GetMapping("/{id}/ai-runs")
    public List<Map<String,Object>> runs(@PathVariable UUID projectId,@PathVariable UUID id) {
        if (db.queryForList("select id from specifications where project_id=? and id=?",UUID.class,projectId,id).isEmpty())
            throw new ResourceNotFoundException("RFC not found");
        return db.queryForList("""
            select id,revision,block_id,skill_key,skill_version,provider_mode,provider_model,redactions,status,created_at
            from rfc_ai_runs where project_id=? and specification_id=? order by created_at desc,id limit 20
            """,projectId,id);
    }

    @PostMapping("/{id}/ai-proposals")
    public Proposal propose(@PathVariable UUID projectId,@PathVariable UUID id,@Valid @RequestBody Request request) {
        return generate(projectId,id,request,prepare(projectId,id,request),null);
    }

    @PostMapping(value="/{id}/ai-stream",produces="text/event-stream")
    public org.springframework.http.ResponseEntity<StreamingResponseBody> stream(
            @PathVariable UUID projectId,@PathVariable UUID id,@Valid @RequestBody Request request,
            jakarta.servlet.http.HttpServletResponse servletResponse) {
        var prepared=prepare(projectId,id,request);
        StreamingResponseBody stream=output->{
            java.util.function.BiConsumer<String,Object> send=(event,value)->{
                try {
                    output.write(("event: "+event+"\ndata: "+json.writeValueAsString(value)+"\n\n")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    output.flush();
                    servletResponse.flushBuffer();
                } catch (java.io.IOException ex) { throw new java.io.UncheckedIOException(ex); }
            };
            try {
                // Padding keeps intermediaries with small initial buffers from
                // holding the response until the model has completed.
                output.write((":"+ " ".repeat(2048)+"\n\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                send.accept("ready",Map.of("run",prepared.run()));
                var result=generate(projectId,id,request,prepared,piece->send.accept("delta",piece));
                send.accept("proposal",result);
            } catch (java.io.UncheckedIOException ex) {
                recordStatus(projectId,prepared.run(),"FAILED");
            } catch (ResponseStatusException ex) {
                try { send.accept("failed",Map.of("message",ex.getReason())); }
                catch (java.io.UncheckedIOException ignored) { /* Browser canceled or disconnected. */ }
            }
        };
        return org.springframework.http.ResponseEntity.ok().contentType(org.springframework.http.MediaType.TEXT_EVENT_STREAM)
            .header("Cache-Control","no-store")
            .header("X-Accel-Buffering","no").body(stream);
    }

    private record Prepared(UUID run,String instruction,AiContextFilter.Filtered context) {}

    private Prepared prepare(UUID projectId,UUID id,Request request) {
        var mode=provider.status().mode();
        if (mode==RfcAiProvider.Mode.DISABLED)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"AI provider is disabled");
        if (mode==RfcAiProvider.Mode.REMOTE && !request.allowRemote())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Select remote processing for this block");
        var input=db.queryForList("""
            select block->>'markdown' from specifications s
            join spec_revisions r on r.project_id=s.project_id and r.spec_id=s.id and r.version=s.version
            cross join lateral jsonb_array_elements(r.document->'blocks') as block
            where s.project_id=? and s.id=? and s.version=? and block->>'id'=?
            """,String.class,projectId,id,request.revision(),request.block().toString());
        if (input.isEmpty()) throw new ResponseStatusException(HttpStatus.CONFLICT,"The RFC revision or block changed");
        if (input.getFirst().length()>12000) throw new IllegalArgumentException("AI input exceeds 12000 characters");
        var skill=db.queryForList("select instruction from ai_skill_versions where skill_key=? and version=?",
            String.class,request.skill(),request.version());
        if (skill.isEmpty()) throw new ResourceNotFoundException("Skill version not found");
        var context=mode==RfcAiProvider.Mode.REMOTE ? AiContextFilter.apply(input.getFirst())
            : new AiContextFilter.Filtered(input.getFirst(),0);
        UUID run=UUID.randomUUID();
        db.update("""
            insert into rfc_ai_runs(id,project_id,specification_id,revision,block_id,skill_key,skill_version,
                provider_mode,provider_model,redactions,status) values (?,?,?,?,?,?,?,?,?,?,'RUNNING')
            """,run,projectId,id,request.revision(),request.block(),request.skill(),request.version(),
            mode.name(),provider.status().model(),context.matches());
        return new Prepared(run,skill.getFirst(),context);
    }

    private Proposal generate(UUID projectId,UUID id,Request request,Prepared prepared,
                              java.util.function.Consumer<String> delta) {
        UUID run=prepared.run();
        String markdown;
        try {
            markdown=provider.propose(prepared.instruction(),prepared.context().markdown(),delta);
        } catch (IllegalStateException ex) {
            recordStatus(projectId,run,"FAILED");
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"AI provider did not return a usable proposal");
        }
        if (db.queryForList("select id from specifications where project_id=? and id=? and version=?",
                UUID.class,projectId,id,request.revision()).isEmpty()) {
            recordStatus(projectId,run,"STALE");
            throw new ResponseStatusException(HttpStatus.CONFLICT,"The RFC changed while AI was processing");
        }
        recordStatus(projectId,run,"PREVIEW");
        return new Proposal(run,request.block(),request.revision(),request.skill(),request.version(),markdown,prepared.context().matches());
    }

    private void recordStatus(UUID projectId,UUID run,String status) {
        db.update("update rfc_ai_runs set status=? where project_id=? and id=?",status,projectId,run);
    }
}
