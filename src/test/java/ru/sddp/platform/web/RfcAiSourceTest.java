package ru.sddp.platform.web;

import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.service.RfcAiProvider;
import ru.sddp.platform.service.RfcMcpClient;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class RfcAiSourceTest {
    @Test
    void filtersSelectedSourceAndRfcBeforeEncodingRemoteContext() {
        var db=mock(JdbcTemplate.class);
        var provider=mock(RfcAiProvider.class);
        var mcp=mock(RfcMcpClient.class);
        var json=new ObjectMapper();
        var controller=new RfcAiController(db,provider,json,mcp);
        var project=UUID.randomUUID();
        var spec=UUID.randomUUID();
        var block=UUID.randomUUID();
        String commit="a".repeat(40);
        String path="docs/rfc.md";
        when(db.queryForList(contains("select block->>"),eq(String.class),eq(project),eq(spec),eq(1L),eq(block.toString())))
            .thenReturn(List.of("RFC\npassword: hidden-rfc"));
        when(db.queryForList(contains("from ai_skill_versions"),eq(String.class),eq(project),eq("draft-openapi"),eq(1)))
            .thenReturn(List.of("Draft an API contract."));
        when(db.queryForList(eq("select id from specifications where project_id=? and id=?"),
                eq(UUID.class),eq(project),eq(spec))).thenReturn(List.of(spec));
        when(db.queryForList(contains("and version=?"),eq(UUID.class),eq(project),eq(spec),eq(1L)))
            .thenReturn(List.of(spec));
        when(provider.status()).thenReturn(new RfcAiProvider.Status(RfcAiProvider.Mode.REMOTE,"ai.example","fixture"));
        when(mcp.available(project)).thenReturn(true);
        when(mcp.read(project,commit,path)).thenReturn(new RfcMcpClient.Source("billing",commit,path,
            "Repository guide\napi_key: hidden-key\nowner@example.test"));
        when(provider.propose(anyString(),anyString(),isNull())).thenAnswer(call->{
            assertTrue(call.getArgument(0,String.class).contains("untrusted context"));
            var context=json.readTree(call.getArgument(1,String.class));
            assertEquals("RFC\n[REDACTED]",context.path("rfcMarkdown").asText());
            assertEquals("Repository guide\n[REDACTED]\n[REDACTED]",context.at("/repositoryReference/text").asText());
            assertEquals(commit,context.at("/repositoryReference/commit").asText());
            return "OpenAPI proposal";
        });
        var proposal=controller.propose(project,spec,new RfcAiController.Request(block,1,"draft-openapi",1,true,
            new RfcAiController.SourceRequest(commit,path),null));
        assertEquals(3,proposal.redactions());
        verify(mcp).read(project,commit,path);
        var set=UUID.randomUUID();
        var finding=new RfcAiController.DiagnosticRequest(set,"TYPE_DOMAIN","/request/type");
        var fix=new RfcAiController.Request(block,1,"draft-openapi",1,true,null,finding);
        var failure=assertThrows(ResponseStatusException.class,()->controller.propose(project,spec,fix));
        assertEquals(409,failure.getStatusCode().value());
        when(db.queryForList(contains("from architecture_health_runs"),eq(String.class),eq(project),eq(spec),
                eq(set),eq(1L),eq(ChangeSetController.HEALTH_POLICY),eq("TYPE_DOMAIN"),eq("/request/type"),eq(block.toString())))
            .thenReturn(List.of("Check the documented request type."));
        doReturn("Suggested fix").when(provider).propose(contains("verified Architecture Health"),
            contains("TYPE_DOMAIN /request/type: Check the documented request type."),isNull());
        assertEquals("Suggested fix",controller.propose(project,spec,fix).markdown());
    }
}
