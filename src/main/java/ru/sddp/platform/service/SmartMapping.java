package ru.sddp.platform.service;

import java.util.*;
import tools.jackson.databind.JsonNode;

public final class SmartMapping {
    private SmartMapping() {}

    public record Copy(String type,String from,String to) {}
    public record Constant(String type,JsonNode value,String to) {}
    public record Concatenate(String type,List<String> from,String separator,String to) {}

    public static List<Object> match(JsonNode source,JsonNode target) {
        var matches=new ArrayList<>();
        collect(source,target,"$","$",matches);
        return List.copyOf(matches);
    }

    private static void collect(JsonNode source,JsonNode target,String sourcePath,String targetPath,List<Object> matches) {
        var input=source.path("properties");
        var output=target.path("properties");
        for (String name : new TreeSet<>(output.propertyNames())) {
            if (!valid(name)) continue;
            var to=output.path(name);
            String field=targetPath+"."+name;
            String candidate=input.has(name) ? name : unique(input,name);
            var from=candidate==null ? tools.jackson.databind.node.MissingNode.getInstance() : input.path(candidate);
            if (from.path("properties").isObject() && to.path("properties").isObject()) {
                collect(from,to,sourcePath+"."+candidate,field,matches);
            } else if (Set.of("string","integer","number","boolean").contains(from.path("type").asText())
                && from.path("type").equals(to.path("type"))
                && constraints(from).equals(constraints(to))) {
                matches.add(new Copy("DIRECT_COPY",sourcePath+"."+candidate,field));
            } else if (candidate==null && scalarConstant(to)) {
                matches.add(new Constant("HARDCODED_VALUE",to.get("const"),field));
            } else if (candidate==null && "fullname".equals(normalize(name))
                && unconstrainedString(to)) {
                String first=unique(input,"firstName");
                String last=unique(input,"lastName");
                if (first!=null && last!=null && required(source,first) && required(source,last)
                    && "string".equals(input.path(first).path("type").asText())
                    && "string".equals(input.path(last).path("type").asText()))
                    matches.add(new Concatenate("CONCATENATE",List.of(sourcePath+"."+first,sourcePath+"."+last)," ",field));
            }
        }
    }

    private static boolean scalarConstant(JsonNode schema) {
        var value=schema.path("const");
        return switch (schema.path("type").asText()) {
            case "string" -> value.isTextual();
            case "integer" -> value.isIntegralNumber();
            case "number" -> value.isNumber();
            case "boolean" -> value.isBoolean();
            default -> false;
        };
    }

    private static JsonNode constraints(JsonNode schema) {
        var copy=(tools.jackson.databind.node.ObjectNode)schema.deepCopy();
        copy.remove(List.of("title","description","examples","default"));
        return copy;
    }

    private static boolean unconstrainedString(JsonNode schema) {
        return "string".equals(schema.path("type").asText()) && constraints(schema).size()==1;
    }

    private static boolean required(JsonNode schema,String field) {
        for (var item:schema.path("required")) if (item.asText().equals(field)) return true;
        return false;
    }

    private static String unique(JsonNode properties,String target) {
        var names=properties.propertyNames().stream().filter(SmartMapping::valid)
            .filter(name->normalize(name).equals(normalize(target))).limit(2).toList();
        return names.size()==1 ? names.getFirst() : null;
    }

    private static String normalize(String name) { return name.replace("_","").toLowerCase(Locale.ROOT); }
    private static boolean valid(String name) { return name.matches("[A-Za-z_][A-Za-z0-9_]*"); }
}
