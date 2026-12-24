package ru.sddp.platform.web;

import jakarta.persistence.EntityManager;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.security.Principal;
import java.util.UUID;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import ru.sddp.platform.api.ApiModels.CreateProjectRequest;
import ru.sddp.platform.service.DevIntegrationDesigner;
import ru.sddp.platform.service.ProjectService;
import ru.sddp.platform.service.RfcAiProvider;
import tools.jackson.databind.JsonNode;

@RestController
@RequestMapping("/api/v1/project-designs")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class NewProjectDesignController {
    public record Prompt(@NotBlank @Size(max=4000) String prompt, Boolean allowRemote,
                         @Size(max=4000) String clarification) {}
    public record Confirmation(@NotNull @Valid DevIntegrationDesigner.NewProject proposal,
                               @NotNull @AssertTrue Boolean confirmed, Boolean russian) {}
    public record Created(UUID projectId,UUID specificationId,UUID changeSetId) {}

    private final DevIntegrationDesigner designer;
    private final ProjectService projects;
    private final SpecificationController specifications;
    private final ChangeSetController sets;
    private final EntityManager persistence;

    public NewProjectDesignController(DevIntegrationDesigner designer,ProjectService projects,
                                      SpecificationController specifications,ChangeSetController sets,
                                      EntityManager persistence) {
        this.designer=designer;
        this.projects=projects;
        this.specifications=specifications;
        this.sets=sets;
        this.persistence=persistence;
    }

    @GetMapping
    public RfcAiProvider.Status status() {
        return designer.status();
    }

    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<ApiExceptionHandler.Problem> designProblem(ResponseStatusException failure) {
        return ResponseEntity.status(failure.getStatusCode()).body(
            new ApiExceptionHandler.Problem(failure.getStatusCode().value(),failure.getReason()));
    }

    @PostMapping("/preview")
    public JsonNode preview(@Valid @RequestBody Prompt input) {
        return designer.suggestProject(input.prompt(),Boolean.TRUE.equals(input.allowRemote()),input.clarification());
    }

    @PostMapping("/confirm")
    @ResponseStatus(HttpStatus.CREATED)
    @Transactional(isolation=Isolation.REPEATABLE_READ)
    public Created confirm(@Valid @RequestBody Confirmation input,Principal user) {
        var proposal=input.proposal();
        var name=proposal.name().strip();
        UUID projectId;
        try {
            projectId=projects.create(new CreateProjectRequest(name)).id();
            persistence.flush();
        } catch (RuntimeException failure) {
            for (Throwable cause=failure; cause!=null; cause=cause.getCause()) {
                if (cause instanceof org.hibernate.exception.ConstraintViolationException constraint
                        && "projects_name_key".equals(constraint.getConstraintName()))
                    throw new ResponseStatusException(HttpStatus.CONFLICT,"A project with that name already exists",failure);
            }
            throw failure;
        }
        UUID specification=specifications.createDraft(projectId,
            new SpecificationController.Create(name,input.russian(),"feature-rfc"),user,proposal.purpose().strip());
        UUID set=(UUID)sets.capture(projectId,specification,1).get("id");
        var health=sets.stageDesign(projectId,set,new ChangeSetController.DesignDraft(1,proposal.integration()));
        if (health.blocksReview())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"The proposed integration failed Architecture Health");
        return new Created(projectId,specification,set);
    }
}
