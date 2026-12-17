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
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final Validator validator;

    public record Revision(@Min(1) long version,@NotNull @Size(max=2097152) String document,
                           @NotNull @Pattern(regexp="[a-f0-9]{64}") String sha256) {}
    public record Archive(@Min(1) @Max(1) int schemaVersion,@NotNull UUID sourceProject,@NotNull UUID sourceSpecification,
                          @NotNull JsonNode metadata,@NotEmpty @Size(max=200) List<@NotNull @Valid Revision> revisions,
                          @NotNull JsonNode reviewHistory) {}

    public RfcArchiveController(JdbcTemplate db,ObjectMapper json,Validator validator) {
        this.db=db;
        this.json=json;
        this.validator=validator;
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
        var documents=new ArrayList<String>();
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
        if (!Boolean.TRUE.equals(db.queryForObject("select exists(select 1 from projects where id=?)",Boolean.class,projectId)))
            throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Destination project not found");
        UUID id=UUID.randomUUID();
        var provenance=json.createObjectNode().put("sourceProject",archive.sourceProject().toString())
            .put("sourceSpecification",archive.sourceSpecification().toString());
        provenance.set("reviewHistory",checkedHistory);
        db.update("""
            insert into specifications(id,project_id,title,template_version,version,import_provenance)
            values (?,?,?,?,?,cast(? as jsonb))
            """,id,projectId,title,template,version,json.writeValueAsString(provenance));
        for (int i=0;i<documents.size();i++)
            db.update("""
                insert into spec_revisions(project_id,spec_id,version,author,document)
                values (?,?,?,?,cast(? as jsonb))
                """,projectId,id,i+1,user==null ? "archive-import" : user.getName(),documents.get(i));
        return Map.of("id",id,"version",version,"provenance",provenance,
            "specificationIds",Map.of(archive.sourceSpecification(),id));
    }

    private String portableDocument(String source) {
        SpecificationController.Document document;
        try {
            document=json.readValue(source,SpecificationController.Document.class);
        } catch (tools.jackson.core.JacksonException ex) {
            throw invalid("Invalid archived RFC document");
        }
        if (document==null || !validator.validate(document).isEmpty()) throw invalid("Invalid archived RFC document");
        var seen=new HashSet<UUID>();
        var blocks=new ArrayList<SpecificationController.Block>();
        for (var block : document.blocks()) {
            if (!seen.add(block.id()) || RfcPackageContent.containsSecret(block.markdown()))
                throw invalid("Duplicate block ID or possible credential in archived RFC");
            String markdown=block.markdown();
            if (markdown.strip().matches("/(?:service|openapi|architecture|mapping)\\s+\\S+\\s+\\S+\\s+\\S+"))
                markdown="> Source architecture reference: "+markdown.strip();
            blocks.add(new SpecificationController.Block(block.id(),markdown));
        }
        return json.writeValueAsString(new SpecificationController.Document(1,blocks,List.of()));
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
