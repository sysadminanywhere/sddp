package ru.sddp.platform.web;

import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import ru.sddp.platform.service.ResourceNotFoundException;
import java.time.Instant;

@RestControllerAdvice
public class ApiExceptionHandler {
    @ExceptionHandler(org.springframework.dao.DataAccessException.class)
    ResponseEntity<Problem> mandatoryRfc(org.springframework.dao.DataAccessException ex) {
        if (ex.getMostSpecificCause() instanceof java.sql.SQLException sql && "P0RFC".equals(sql.getSQLState()))
            return ResponseEntity.status(HttpStatus.CONFLICT).body(new Problem(409,"This project requires an approved RFC for architecture changes."));
        throw ex;
    }
    @ExceptionHandler(org.springframework.dao.CannotAcquireLockException.class)
    ResponseEntity<Problem> busy() {
        return ResponseEntity.status(HttpStatus.CONFLICT).body(new Problem(409,"The project is being updated. Retry the request."));
    }
    @ExceptionHandler(ResourceNotFoundException.class)
    ResponseEntity<Problem> notFound(ResourceNotFoundException ex) { return ResponseEntity.status(HttpStatus.NOT_FOUND).body(new Problem(404, ex.getMessage())); }
    @ExceptionHandler({IllegalArgumentException.class, org.springframework.web.bind.MethodArgumentNotValidException.class})
    ResponseEntity<Problem> badRequest(Exception ex) { return ResponseEntity.badRequest().body(new Problem(400, ex.getMessage())); }
    @ExceptionHandler(ru.sddp.platform.service.CompatibilityViolationException.class)
    ResponseEntity<Problem> incompatible(ru.sddp.platform.service.CompatibilityViolationException ex) { return ResponseEntity.badRequest().body(new Problem(400, ex.getMessage())); }
    @ExceptionHandler(ru.sddp.platform.service.ResourceInUseException.class)
    ResponseEntity<Problem> resourceInUse(ru.sddp.platform.service.ResourceInUseException ex) {
        return ResponseEntity.status(HttpStatus.CONFLICT).body(new Problem(409, ex.getMessage()));
    }
    @ExceptionHandler(ru.sddp.platform.service.ProtectedEnvironmentException.class)
    ResponseEntity<Problem> protectedEnvironment(ru.sddp.platform.service.ProtectedEnvironmentException ex) {
        return ResponseEntity.status(HttpStatus.CONFLICT).body(new Problem(409, ex.getMessage()));
    }
    @ExceptionHandler(ru.sddp.platform.service.PluginGenerationException.class)
    ResponseEntity<Problem> pluginFailure(ru.sddp.platform.service.PluginGenerationException ex) { return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body(new Problem(502, ex.getMessage())); }
    record Problem(int status, String detail, Instant timestamp) { Problem(int status, String detail) { this(status, detail, Instant.now()); } }
}
