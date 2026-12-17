package ru.sddp.platform.service;

import java.util.Objects;
import java.util.Set;
import java.util.ArrayList;
import java.util.List;
import java.util.TreeSet;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;
import tools.jackson.dataformat.yaml.YAMLMapper;

@Service
public class DeliveryOpenApiMerge {
    private static final Pattern BLOCK = Pattern.compile("(?m)^\\x60{3}openapi[ \\t]*\\R([\\s\\S]*?)^\\x60{3}[ \\t]*$");
    private static final Set<String> METHODS = Set.of("get", "put", "post", "delete", "options", "head", "patch", "trace");
    private final YAMLMapper yaml = YAMLMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION).build();

    public boolean hasPatch(String markdown) {
        return BLOCK.matcher(markdown).find();
    }

    public String merge(String base, String markdown) {
        ObjectNode document = object(yaml.readTree(base), "OpenAPI document");
        String version = document.path("openapi").asText();
        if (!version.startsWith("3.")) throw new IllegalArgumentException("Expected an OpenAPI 3 document");
        ObjectNode paths = object(document.get("paths"), "OpenAPI paths");
        var blocks = BLOCK.matcher(markdown);
        while (blocks.find()) {
            ObjectNode patch = object(yaml.readTree(blocks.group(1)), "OpenAPI patch");
            if (patch.size() != 1 || !patch.has("paths")) throw new IllegalArgumentException("OpenAPI patch must contain only paths");
            object(patch.get("paths"), "Patch paths").properties().forEach(path -> {
                if (!path.getKey().startsWith("/")) throw new IllegalArgumentException("Invalid OpenAPI path");
                ObjectNode target = paths.has(path.getKey()) ? object(paths.get(path.getKey()), path.getKey()) : paths.putObject(path.getKey());
                if (target.has("$ref")) throw new IllegalArgumentException("Cannot patch a referenced path item: " + path.getKey());
                object(path.getValue(), path.getKey()).properties().forEach(operation -> {
                    String method = operation.getKey();
                    String label = method + " " + path.getKey();
                    if (!METHODS.contains(method)) throw new IllegalArgumentException("Expected HTTP operation: " + label);
                    ObjectNode next = object(operation.getValue(), label).deepCopy();
                    JsonNode expected = next.remove("x-sddp-previous");
                    object(next.get("responses"), "Operation responses: " + label);
                    JsonNode current = target.get(method);
                    if (next.equals(current)) return;
                    if (!Objects.equals(current, expected)) throw new IllegalArgumentException("OpenAPI conflict at " + label);
                    target.set(method, next);
                });
            });
        }
        JsonNode original = yaml.readTree(base);
        return document.equals(original) ? base : yaml.writeValueAsString(document);
    }

    public List<String> differences(String approved,String built) {
        var differences=new ArrayList<String>();
        compare("",object(yaml.readTree(approved),"Approved OpenAPI"),
            object(yaml.readTree(built),"Build OpenAPI"),differences);
        return List.copyOf(differences);
    }

    private static void compare(String path,JsonNode before,JsonNode after,List<String> differences) {
        if (differences.size()>=100 || Objects.equals(before,after)) return;
        if (before!=null && after!=null && before.isObject() && after.isObject()) {
            var keys=new TreeSet<>(before.propertyNames());
            keys.addAll(after.propertyNames());
            for (String key : keys) compare(path+"/"+key.replace("~","~0").replace("/","~1"),
                before.get(key),after.get(key),differences);
        } else if (before!=null && after!=null && before.isArray() && after.isArray()) {
            for (int i=0;i<Math.max(before.size(),after.size()) && differences.size()<100;i++)
                compare(path+"/"+i,before.get(i),after.get(i),differences);
        } else differences.add(path);
    }

    private static ObjectNode object(JsonNode node, String label) {
        if (node instanceof ObjectNode object) return object;
        throw new IllegalArgumentException("Expected a mapping for " + label);
    }
}
