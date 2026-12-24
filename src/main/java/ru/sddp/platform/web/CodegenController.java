package ru.sddp.platform.web;

import jakarta.validation.Valid;
import java.util.UUID;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.api.CodegenModels;
import ru.sddp.platform.config.ProjectAccessPolicy;
import ru.sddp.platform.service.JavaArtifactService;
import ru.sddp.platform.service.ProjectOverviewService;

@RestController
@RequestMapping("/api/v1/codegen")
public class CodegenController {
    private final ru.sddp.platform.service.CodeGenerationService codegen;
    private final JavaArtifactService artifacts;
    private final ru.sddp.platform.repository.CodegenPluginRepository plugins;
    private final ObjectProvider<ProjectAccessPolicy> permissions;
    private final ProjectOverviewService overview;
    public CodegenController(ru.sddp.platform.service.CodeGenerationService codegen,
                             ru.sddp.platform.repository.CodegenPluginRepository plugins, JavaArtifactService artifacts,
                             ObjectProvider<ProjectAccessPolicy> permissions, ProjectOverviewService overview) {
        this.codegen = codegen;
        this.plugins = plugins;
        this.artifacts = artifacts;
        this.permissions = permissions;
        this.overview = overview;
    }
    @GetMapping("/plugins")
    public java.util.List<ru.sddp.platform.domain.CodegenPlugin> plugins() { return plugins.findByActiveTrue(); }
    @PostMapping("/generate")
    public CodegenModels.GenerateResponse generate(@Valid @RequestBody CodegenModels.GenerateRequest request, Authentication auth) {
        requireBuild(request.projectId(), auth, request.plugin() != null);
        return codegen.generate(request);
    }
    @PostMapping(value = "/artifact", produces = "application/zip")
    public ResponseEntity<byte[]> artifact(@Valid @RequestBody CodegenModels.ArtifactRequest request, Authentication auth) {
        requireBuild(request.projectId(), auth, false);
        byte[] archive = artifacts.build(request);
        overview.recordBuild(request);
        String filename = request.clientName() + "-" + request.version() + ".zip";
        return ResponseEntity.ok().contentType(MediaType.parseMediaType("application/zip"))
            .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(filename).build().toString())
            .body(archive);
    }

    private void requireBuild(UUID projectId, Authentication auth, boolean externalPlugin) {
        var policy = permissions.getIfAvailable();
        if (policy == null || policy.isAdministrator(auth)) return;
        if (externalPlugin)
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Code generation administrator required for plugin execution");
        if (projectId == null || !policy.hasPermission(auth, projectId.toString(), "build"))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Project build permission required");
    }
}
