package ru.sddp.platform.web;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.Principal;
import java.util.HexFormat;
import java.util.UUID;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.LinkedHashMap;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import jakarta.validation.constraints.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.service.RfcPackageContent;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/specifications")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class RfcArchiveController {
    private static final java.util.regex.Pattern ARCHITECTURE=java.util.regex.Pattern.compile(
        "/(service|openapi|architecture|mapping)\\s+([0-9a-fA-F-]{36})\\s+([0-9a-fA-F-]{36})\\s+([A-Za-z0-9][A-Za-z0-9._-]{0,79})");
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final Validator validator;
    private final ChangeSetController changeSets;

    public record Revision(@Min(1) long version,@NotNull @Size(max=2097152) String document,
                           @NotNull @Pattern(regexp="[a-f0-9]{64}") String sha256) {}
    public record Archive(@Min(1) @Max(1) int schemaVersion,@NotNull UUID sourceProject,@NotNull UUID sourceSpecification,
                          @NotNull JsonNode metadata,@NotEmpty @Size(max=200) List<@NotNull @Valid Revision> revisions,
                          @NotNull JsonNode reviewHistory,@Size(max=2000) Map<UUID,@NotNull UUID> architectureIds) {}

    public RfcArchiveController(JdbcTemplate db,ObjectMapper json,Validator validator,ChangeSetController changeSets) {
        this.db=db;
        this.json=json;
        this.validator=validator;
        this.changeSets=changeSets;
    }

    @GetMapping("/{specification}/archive")
    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public ObjectNode export(@PathVariable UUID projectId,@PathVariable UUID specification) {
        var metadata=db.queryForList("""
            select title,template_version,version from specifications where project_id=? and id=?
            """,projectId,specification);
        if (metadata.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"RFC not found");
        var archive=json.createObjectNode().put("schemaVersion",1).put("sourceProject",projectId.toString())
            .put("sourceSpecification",specification.toString());
        archive.set("metadata",json.valueToTree(metadata.getFirst()));
        var revisions=archive.putArray("revisions");
        for (var row : db.queryForList("""
            select version,(document-'discussions')::text as document from spec_revisions
            where project_id=? and spec_id=? order by version
            """,projectId,specification)) {
            String document=(String)row.get("document");
            if (json.readTree(document).path("blocks").valueStream()
                .anyMatch(block->RfcPackageContent.containsSecret(block.path("markdown").asText())))
                throw new ResponseStatusException(HttpStatus.CONFLICT,"Possible credential in RFC revision "+row.get("version"));
            revisions.addObject().put("version",(Long)row.get("version")).put("document",document)
                .put("sha256",checksum(document));
        }
        archive.set("reviewHistory",json.valueToTree(db.queryForList("""
            select id,revision,environment,candidate_hash,status,submitted_at,applied_at from rfc_reviews
            where project_id=? and specification_id=? order by revision,submitted_at,id
            """,projectId,specification)));
        return archive;
    }

    @PostMapping("/archive")
    @Transactional
    public Map<String,Object> importArchive(@PathVariable UUID projectId,@Valid @RequestBody Archive archive,Principal user) {
        String title=archive.metadata().path("title").asText().strip();
        String template=archive.metadata().path("template_version").asText();
        if (title.isBlank() || title.length()>240 || !template.matches("(feature-rfc|adr|integration|change-request)@1")
            || !archive.reviewHistory().isArray() || archive.reviewHistory().size()>500
            || archive.revisions().stream().mapToLong(revision->revision.document().length()).sum()>8_000_000L)
            throw invalid("Invalid RFC archive metadata");
        var documents=new ArrayList<SpecificationController.Document>();
        long version=0;
        for (var revision : archive.revisions()) {
            if (revision.version()!=++version || !revision.sha256().equals(checksum(revision.document())))
                throw invalid("Invalid revision order or checksum");
            documents.add(portableDocument(revision.document()));
        }
        if (archive.metadata().path("version").asLong(-1)!=version) throw invalid("Archive head differs from revision history");
        var checkedHistory=json.createArrayNode();
        for (var historical : archive.reviewHistory()) {
            var entry=checkedHistory.addObject().put("revision",historical.path("revision").asLong(-1))
                .put("candidate_hash",historical.path("candidate_hash").asText())
                .put("status",historical.path("status").asText());
            if (entry.path("revision").asLong()<1 || entry.path("revision").asLong()>version
                || !entry.path("candidate_hash").asText().matches("[a-f0-9]{64}")
                || !entry.path("status").asText().matches("IN_REVIEW|APPROVED|REJECTED"))
                throw invalid("Invalid historical review reference");
        }
        if (db.queryForList("select id from projects where id=? for update",UUID.class,projectId).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Destination project not found");
        UUID id=UUID.randomUUID();
        var provenance=json.createObjectNode().put("sourceProject",archive.sourceProject().toString())
            .put("sourceSpecification",archive.sourceSpecification().toString());
        provenance.set("reviewHistory",checkedHistory);
        Map<UUID,UUID> architectureIds=archive.architectureIds()==null ? Map.of() : archive.architectureIds();
        provenance.set("architectureIds",json.valueToTree(architectureIds));
        var destinationModel=architectureIds.isEmpty() ? json.createObjectNode()
            : json.readTree(db.queryForObject("select sddp_architecture(?)::text",String.class,projectId));
        var used=new HashSet<UUID>();
        var baselines=new LinkedHashMap<Long,UUID>();
        db.update("""
            insert into specifications(id,project_id,title,template_version,version,import_provenance)
            values (?,?,?,?,?,cast(? as jsonb))
            """,id,projectId,title,template,version,json.writeValueAsString(provenance));
        for (int i=0;i<documents.size();i++) {
            long revision=i+1L;
            var document=documents.get(i);
            db.update("""
                insert into spec_revisions(project_id,spec_id,version,author,document)
                values (?,?,?,?,cast(? as jsonb))
                """,projectId,id,revision,user==null ? "archive-import" : user.getName(),json.writeValueAsString(document));
            UUID baseline=null;
            var blocks=new ArrayList<SpecificationController.Block>();
            for (var block : document.blocks()) {
                var match=ARCHITECTURE.matcher(block.markdown().strip());
                if (!match.matches()) {
                    blocks.add(block);
                    continue;
                }
                UUID source=parseId(match.group(3));
                UUID destination=architectureIds.get(source);
                String markdown="> Source architecture reference: "+block.markdown().strip();
                if (destination!=null) {
                    String collection=switch (match.group(1)) {
                        case "service" -> "services";
                        case "openapi" -> "apis";
                        default -> "connections";
                    };
                    var target=destinationModel.path(collection).path(destination.toString());
                    if (target.isMissingNode() || ("mapping".equals(match.group(1)) && !target.path("mapping_rules").isObject()))
                        throw invalid("Architecture target is missing or has the wrong type in the destination project");
                    if (baseline==null) {
                        baseline=(UUID)changeSets.captureRevision(projectId,id,revision).get("id");
                        baselines.put(revision,baseline);
                    }
                    used.add(source);
                    markdown="/"+match.group(1)+" "+baseline+" "+destination+" "+match.group(4);
                }
                blocks.add(new SpecificationController.Block(block.id(),markdown));
            }
            if (!blocks.equals(document.blocks())) db.update("""
                update spec_revisions set document=cast(? as jsonb) where project_id=? and spec_id=? and version=?
                """,json.writeValueAsString(new SpecificationController.Document(1,blocks,List.of())),projectId,id,revision);
        }
        if (used.size()!=architectureIds.size()) throw invalid("Architecture mapping contains unused source IDs");
        return Map.of("id",id,"version",version,"provenance",provenance,
            "specificationIds",Map.of(archive.sourceSpecification(),id),"architectureBaselines",baselines);
    }

    private SpecificationController.Document portableDocument(String source) {
        SpecificationController.Document document;
        try {
            document=json.readValue(source,SpecificationController.Document.class);
        } catch (tools.jackson.core.JacksonException ex) {
            throw invalid("Invalid archived RFC document");
        }
        if (document==null || !validator.validate(document).isEmpty()) throw invalid("Invalid archived RFC document");
        var seen=new HashSet<UUID>();
        for (var block : document.blocks()) {
            if (!seen.add(block.id()) || RfcPackageContent.containsSecret(block.markdown()))
                throw invalid("Duplicate block ID or possible credential in archived RFC");
        }
        return new SpecificationController.Document(1,document.blocks(),List.of());
    }

    private static UUID parseId(String text) {
        try {
            return UUID.fromString(text);
        } catch (IllegalArgumentException ex) {
            throw invalid("Invalid architecture object ID");
        }
    }

    private static ResponseStatusException invalid(String message) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST,message);
    }

    private static String checksum(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
    }
}
