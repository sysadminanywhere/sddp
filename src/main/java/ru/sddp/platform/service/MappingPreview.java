package ru.sddp.platform.service;

import java.util.ArrayList;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** Evaluates the supported REST mapping rules against a sample JSON request. */
public final class MappingPreview {
    private MappingPreview() {}

    public static ObjectNode evaluate(ObjectMapper mapper,JsonNode input,JsonNode mapping) {
        var result=mapper.createObjectNode();
        for (var rule : mapping.path("transformations")) {
            JsonNode value=switch (rule.path("type").asText()) {
                case "DIRECT_COPY" -> read(input,rule.path("from").asText());
                case "HARDCODED_VALUE" -> rule.get("value");
                case "CONCATENATE" -> {
                    var parts=new ArrayList<String>();
                    for (var path : rule.path("from")) parts.add(read(input,path.asText()).asText());
                    yield mapper.getNodeFactory().textNode(String.join(rule.path("separator").asText(),parts));
                }
                case "RUBLES_TO_KOPECKS" -> {
                    var amount=read(input,rule.path("from").asText());
                    if (!amount.isNumber()) throw new IllegalArgumentException("Expected numeric ruble amount");
                    try {
                        yield mapper.getNodeFactory().numberNode(amount.decimalValue().movePointRight(2)
                            .setScale(0,java.math.RoundingMode.HALF_UP).longValueExact());
                    } catch (ArithmeticException ex) { throw new IllegalArgumentException("Kopeck amount outside signed 64-bit range",ex); }
                }
                default -> throw new IllegalArgumentException("Unsupported mapping rule");
            };
            String[] path=rule.path("to").asText().substring(2).split("\\.");
            ObjectNode parent=result;
            for (int i=0;i<path.length-1;i++) {
                if (!parent.has(path[i])) parent.putObject(path[i]);
                if (!(parent.get(path[i]) instanceof ObjectNode child))
                    throw new IllegalArgumentException("Mapping destination conflicts with another rule");
                parent=child;
            }
            parent.set(path[path.length-1],value.deepCopy());
        }
        return result;
    }

    private static JsonNode read(JsonNode source,String path) {
        for (String part : path.substring(2).split("\\.")) source=source.path(part);
        if (source.isMissingNode()) throw new IllegalArgumentException("Missing mapping source: "+path);
        return source;
    }
}
