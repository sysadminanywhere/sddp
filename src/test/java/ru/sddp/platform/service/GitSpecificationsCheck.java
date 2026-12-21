package ru.sddp.platform.service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.regex.Pattern;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class GitSpecificationsCheck {
    private static final Pattern FILE_NAME = Pattern.compile("(?:.*[.-])?(openapi|asyncapi)\\.(json|ya?ml)");
    private static final long MAX_BYTES = 10_000_000;
    private final JsonMapper json = JsonMapper.builder()
        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        .build();
    private final ApiSchemaValidator schemas = new ApiSchemaValidator();
    private final OpenApiImportService openApi = new OpenApiImportService(null, null, null, schemas, json);
    private final AsyncApiImportService asyncApi = new AsyncApiImportService(null, null, schemas);

    @TestFactory
    List<DynamicTest> gitSpecifications() throws IOException, InterruptedException {
        Path root = Path.of("").toRealPath();
        var git = new ProcessBuilder("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
            .directory(root.toFile())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
        String paths;
        try (var output = git.getInputStream()) {
            paths = new String(output.readAllBytes(), StandardCharsets.UTF_8);
        }
        assertEquals(0, git.waitFor(), "git ls-files failed");
        var specs = Arrays.stream(paths.split("\\x00")).filter(path -> !path.isEmpty()).distinct()
            .filter(path -> FILE_NAME.matcher(Path.of(path).getFileName().toString()).matches())
            .sorted()
            .map(path -> DynamicTest.dynamicTest(path, () -> assertDoesNotThrow(() -> validate(root, path), path)))
            .toList();
        assertFalse(specs.isEmpty(), "No OpenAPI or AsyncAPI specifications found");
        return specs;
    }

    private void validate(Path root, String file) throws IOException {
        Path path = root.resolve(file);
        assertTrue(Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) && path.toRealPath().startsWith(root),
            "Specification must be a regular file in the repository");
        assertTrue(Files.size(path) <= MAX_BYTES, "Specification exceeds 10 MB");
        var name = FILE_NAME.matcher(path.getFileName().toString());
        assertTrue(name.matches());
        String content = Files.readString(path);
        JsonNode document = name.group(2).equals("json") ? json.readTree(content) : OpenApiImportService.readYaml(content);
        assertTrue(document != null && document.isObject(), "Specification must be an object");
        if (name.group(1).equals("openapi")) {
            openApi.validateImportableDocument(document);
        } else {
            asyncApi.validateImportableDocument(document);
        }
    }
}
