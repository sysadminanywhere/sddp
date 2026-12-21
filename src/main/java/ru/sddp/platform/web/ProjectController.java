package ru.sddp.platform.web;

import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import tools.jackson.databind.JsonNode;
import ru.sddp.platform.api.ApiModels;
import ru.sddp.platform.service.ProjectService;
import ru.sddp.platform.service.ProjectOverviewService;
import ru.sddp.platform.service.ServiceCatalogService;
import java.util.List;
import java.util.UUID;

@RestController @RequestMapping("/api/v1/projects")
public class ProjectController {
    private final ProjectService projects;
    private final ServiceCatalogService catalog;
    private final ru.sddp.platform.service.SnapshotImportService snapshots;
    private final ProjectOverviewService overview;

    public ProjectController(ProjectService projects, ServiceCatalogService catalog,
                             ru.sddp.platform.service.SnapshotImportService snapshots, ProjectOverviewService overview) {
        this.projects = projects;
        this.catalog = catalog;
        this.snapshots = snapshots;
        this.overview = overview;
    }

    @GetMapping
    public List<ApiModels.ProjectResponse> list(org.springframework.security.core.Authentication user) {
        var all = projects.list();
        if (!oidcEnabled) return all;
        var policy = new ru.sddp.platform.config.ProjectAccessPolicy();
        return all.stream().filter(project -> policy.hasPermission(user,project.id().toString(),"read")).toList();
    }

    @org.springframework.beans.factory.annotation.Value("${sddp.security.oidc.enabled:false}")
    private boolean oidcEnabled;

    @PostMapping @ResponseStatus(HttpStatus.CREATED)
    public ApiModels.ProjectResponse create(@Valid @RequestBody ApiModels.CreateProjectRequest request) { return projects.create(request); }

    @GetMapping("/{projectId}")
    public ApiModels.ProjectResponse get(@PathVariable UUID projectId) { return projects.get(projectId); }

    @org.springframework.beans.factory.annotation.Value("${sddp.specifications.enabled:false}")
    private boolean specificationsEnabled;

    @GetMapping("/{projectId}/overview")
    public ProjectOverviewService.Summary overview(@PathVariable UUID projectId, @RequestParam String environment) {
        return overview.summary(projectId, environment, specificationsEnabled, specificationsEnabled && oidcEnabled);
    }

    @GetMapping("/{projectId}/features")
    public java.util.Map<String, Boolean> features(@PathVariable UUID projectId,
            org.springframework.security.core.Authentication user) {
        projects.require(projectId);
        var policy = new ru.sddp.platform.config.ProjectAccessPolicy();
        return java.util.Map.of("specifications", specificationsEnabled,"reviews",specificationsEnabled && oidcEnabled,
            "build", !oidcEnabled || policy.hasPermission(user,projectId.toString(),"build"),
            "buildPlugins", !oidcEnabled || policy.isAdministrator(user),
            "design", !oidcEnabled || policy.hasPermission(user,projectId.toString(),"design"),
            "edit", !oidcEnabled || policy.hasPermission(user,projectId.toString(),"edit"),
            "publish", oidcEnabled && policy.hasPermission(user,projectId.toString(),"publish"));
    }

    @DeleteMapping("/{projectId}") @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(@PathVariable UUID projectId) { projects.delete(projectId); }

    @GetMapping("/{projectId}/apis")
    public List<ApiModels.ServiceApiResponse> apis(@PathVariable UUID projectId) { return catalog.listProjectApis(projectId); }

    @PostMapping("/import") @ResponseStatus(HttpStatus.CREATED)
    public ApiModels.ProjectResponse importSnapshot(@RequestBody JsonNode snapshot) { return snapshots.importSnapshot(snapshot); }
}
