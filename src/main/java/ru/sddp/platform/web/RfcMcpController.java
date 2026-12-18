package ru.sddp.platform.web;

import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import tools.jackson.databind.*;

/** Stateless JSON mode of MCP Streamable HTTP. Only approved RFC revisions are visible. */
@RestController
@RequestMapping("/api/v1/projects/{projectId}/mcp")
@ConditionalOnProperty(name={"sddp.mcp.server-enabled","sddp.security.oidc.enabled"},havingValue="true")
public class RfcMcpController {
    private final JdbcTemplate db;
    private final ObjectMapper json;

    public RfcMcpController(JdbcTemplate db,ObjectMapper json) {
        this.db=db;
        this.json=json;
    }

    @PostMapping
    public ResponseEntity<?> message(@PathVariable UUID projectId,@RequestBody JsonNode request) {
        var id=request.get("id");
        String method=request.path("method").asText("");
        if (!"2.0".equals(request.path("jsonrpc").asText()) || (id!=null && !id.isTextual() && !id.isIntegralNumber()))
            return failure(null,-32600,"Invalid request");
        if (id==null) return "notifications/initialized".equals(method)
            ? ResponseEntity.accepted().build() : failure(null,-32600,"Unsupported notification");
        return switch (method) {
            case "initialize" -> success(id,Map.of("protocolVersion","2025-03-26","capabilities",Map.of("tools",Map.of()),
                "serverInfo",Map.of("name","SDDP","version","1")));
            case "ping" -> success(id,Map.of());
            case "tools/list" -> success(id,Map.of("tools",List.of(
                tool("get_approved_rfc","Read an approved RFC revision within this project.","specification"),
                tool("get_approved_contracts","Read contracts from the pinned applied architecture.","review"),
                tool("get_approved_dependencies","Read dependencies from the pinned applied architecture.","review"),
                tool("get_approved_decisions","Read decisions for an approved review.","review"))));
            case "tools/call" -> read(projectId,id,request.path("params"));
            default -> failure(id,-32601,"Method not found");
        };
    }

    private ResponseEntity<?> read(UUID projectId,JsonNode id,JsonNode params) {
        String toolName=params.path("name").asText();
        if (!"get_approved_rfc".equals(toolName)) return readReviewData(projectId,id,toolName,params.path("arguments"));
        UUID specification;
        try { specification=UUID.fromString(params.path("arguments").path("specification").asText()); }
        catch (IllegalArgumentException ex) { return failure(id,-32602,"Invalid specification"); }
        var rows=db.queryForList("""
            select s.title,r.revision,r.candidate_hash,r.policy_version,(v.document->'blocks')::text as blocks
            from rfc_reviews r
            join specifications s on s.project_id=r.project_id and s.id=r.specification_id
            join spec_revisions v on v.project_id=r.project_id and v.spec_id=r.specification_id and v.version=r.revision
            where r.project_id=? and r.specification_id=? and r.status='APPROVED'
            order by r.revision desc,r.submitted_at desc limit 1
            """,projectId,specification);
        if (rows.isEmpty()) return unavailable(id,"Approved RFC not found");
        var data=new LinkedHashMap<>(rows.getFirst());
        data.put("blocks",json.readTree((String)data.get("blocks")));
        return content(id,data);
    }

    private ResponseEntity<?> readReviewData(UUID projectId,JsonNode id,String toolName,JsonNode arguments) {
        String section=switch (toolName) {
            case "get_approved_contracts" -> "apis";
            case "get_approved_dependencies" -> "connections";
            case "get_approved_decisions" -> "decisions";
            default -> null;
        };
        if (section==null) return failure(id,-32602,"Unknown tool");
        UUID review;
        try { review=UUID.fromString(arguments.path("review").asText()); }
        catch (IllegalArgumentException ex) { return failure(id,-32602,"Invalid review"); }
        var rows=db.queryForList("""
            select r.revision,r.environment,r.candidate_hash,r.policy_version,a.model->cast(? as text) as data
            from rfc_reviews r left join architecture_revisions a on a.project_id=r.project_id
              and a.id=(r.application_result->>'architectureRevision')::uuid
            where r.project_id=? and r.id=? and r.status='APPROVED'
            """,section,projectId,review);
        if (rows.isEmpty()) return unavailable(id,"Approved review not found");
        var data=new LinkedHashMap<>(rows.getFirst());
        if ("decisions".equals(section)) {
            data.remove("data");
            data.put(section,db.queryForList("""
                select reviewer_role,actor,accepted,reason from rfc_review_decisions
                where review_id=? order by reviewer_role
                """,review));
        } else {
            var value=data.remove("data");
            if (value==null) return unavailable(id,"Applied architecture revision not found");
            data.put(section,json.readTree(value.toString()));
        }
        return content(id,data);
    }

    private Map<String,Object> tool(String name,String description,String parameter) {
        return Map.of("name",name,"description",description,"inputSchema",Map.of("type","object",
            "properties",Map.of(parameter,Map.of("type","string","format","uuid")),
            "required",List.of(parameter),"additionalProperties",false));
    }

    private ResponseEntity<?> content(JsonNode id,Object data) {
        String encoded=json.writeValueAsString(data);
        if (encoded.length()>65536) return unavailable(id,"Approved data is too large for this tool");
        return success(id,Map.of("content",List.of(Map.of("type","text","text",encoded))));
    }

    private ResponseEntity<?> unavailable(JsonNode id,String message) {
        return success(id,Map.of("isError",true,"content",List.of(Map.of("type","text","text",message))));
    }

    private ResponseEntity<?> success(JsonNode id,Object data) {
        return ResponseEntity.ok(Map.of("jsonrpc","2.0","id",id,"result",data));
    }

    private ResponseEntity<?> failure(JsonNode id,int code,String message) {
        return ResponseEntity.ok(Map.of("jsonrpc","2.0","id",id==null ? json.nullNode() : id,
            "error",Map.of("code",code,"message",message)));
    }
}
