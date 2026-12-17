package ru.sddp.platform.service;

import java.util.*;
import tools.jackson.databind.JsonNode;

public final class SmartMapping {
    private SmartMapping() {}

    public record Copy(String type,String from,String to) {}

    public static List<Copy> match(JsonNode source,JsonNode target) {
        var matches=new ArrayList<Copy>();
        collect(source,target,"$",matches);
        return List.copyOf(matches);
    }

    private static void collect(JsonNode source,JsonNode target,String path,List<Copy> matches) {
        var input=source.path("properties");
        var output=target.path("properties");
        for (String name : new TreeSet<>(output.propertyNames())) {
            if (!name.matches("[A-Za-z_][A-Za-z0-9_]*") || !input.has(name)) continue;
            var from=input.path(name);
            var to=output.path(name);
            String field=path+"."+name;
            if (from.path("properties").isObject() && to.path("properties").isObject()) {
                collect(from,to,field,matches);
            } else if (Set.of("string","integer","number","boolean").contains(from.path("type").asText())
                && from.path("type").equals(to.path("type"))
                && from.equals(to)) {
                matches.add(new Copy("DIRECT_COPY",field,field));
            }
        }
    }
}
