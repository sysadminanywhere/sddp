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

@RestController
@RequestMapping("/api/v1/projects/{projectId}/specifications")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class RfcAiController {
    public record Skill(String key,int version,String title) {}
    public record Request(@NotNull UUID block,@Min(1) long revision,
                          @NotBlank @Size(max=60) String skill,@Min(1) int version,boolean allowRemote) {}
    public record Proposal(UUID block,long revision,String skill,int version,String markdown) {}
    private final JdbcTemplate db;
    private final RfcAiProvider provider;

    public RfcAiController(JdbcTemplate db,RfcAiProvider provider) {
        this.db=db;
        this.provider=provider;
    }

    @GetMapping("/ai-skills")
    public Map<String,Object> skills(@PathVariable UUID projectId) {
        if (db.queryForList("select id from projects where id=?",UUID.class,projectId).isEmpty())
            throw new ResourceNotFoundException("Project not found");
        return Map.of("provider",provider.status(),"skills",db.query("""
            select skill_key,version,title from ai_skill_versions order by skill_key,version desc
            """,(row,index)->new Skill(row.getString(1),row.getInt(2),row.getString(3))));
    }

    @PostMapping("/{id}/ai-proposals")
    public Proposal propose(@PathVariable UUID projectId,@PathVariable UUID id,@Valid @RequestBody Request request) {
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
        try {
            return new Proposal(request.block(),request.revision(),request.skill(),request.version(),
                provider.propose(skill.getFirst(),input.getFirst()));
        } catch (IllegalStateException ex) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"AI provider did not return a usable proposal");
        }
    }
}
