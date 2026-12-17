package ru.sddp.platform.service;

import java.util.*;
import tools.jackson.databind.JsonNode;

/** Directional diagnostics for a documented subset of JSON Schema. */
public final class ContractEvolution {
    private ContractEvolution() {}

    public record Issue(String code,String path) {}

    public static List<Issue> compare(JsonNode oldRequest,JsonNode newRequest,JsonNode oldResponse,JsonNode newResponse) {
        var issues=new ArrayList<Issue>();
        inspect(node(oldRequest),node(newRequest),"/request",false,issues);
        inspect(node(oldResponse),node(newResponse),"/response",true,issues);
        return List.copyOf(issues);
    }

    private static JsonNode node(JsonNode value) {
        return value==null ? tools.jackson.databind.node.MissingNode.getInstance() : value;
    }

    private static Set<JsonNode> elements(JsonNode value) {
        var result=new HashSet<JsonNode>();
        if (value.isArray()) value.forEach(result::add);
        else if (!value.isMissingNode()) result.add(value);
        return result;
    }

    private static void inspect(JsonNode old,JsonNode next,String path,boolean response,List<Issue> issues) {
        if (old.equals(next)) return;
        if (!old.isObject() || !next.isObject()) {
            issues.add(new Issue("SCHEMA_REVIEW",path));
            return;
        }
        JsonNode narrower=response ? old : next;
        JsonNode wider=response ? next : old;
        for (String key : List.of("type","enum")) {
            var before=elements(narrower.path(key));
            var after=elements(wider.path(key));
            if (!before.isEmpty() && (after.isEmpty() || !before.containsAll(after)))
                issues.add(new Issue(key.equals("type") ? "TYPE_DOMAIN" : "ENUM_DOMAIN",path+"/"+key));
        }
        var required=new HashSet<>(elements(narrower.path("required")));
        required.removeAll(elements(wider.path("required")));
        required.stream().map(JsonNode::asText).sorted().forEach(name->
            issues.add(new Issue(response ? "RESPONSE_NO_LONGER_REQUIRED" : "REQUEST_NEW_REQUIRED",
                path+"/properties/"+escape(name))));
        for (String key : List.of("$ref","oneOf","anyOf","allOf","not","pattern","format","additionalProperties",
                "minimum","maximum","minLength","maxLength","minItems","maxItems","multipleOf","const")) {
            if (!old.path(key).equals(next.path(key))) issues.add(new Issue("SCHEMA_REVIEW",path+"/"+key));
        }
        var oldFields=old.path("properties");
        var nextFields=next.path("properties");
        for (String key : new TreeSet<>(oldFields.propertyNames())) {
            String child=path+"/properties/"+escape(key);
            if (nextFields.has(key)) inspect(oldFields.path(key),nextFields.path(key),child,response,issues);
            else if (response) issues.add(new Issue("RESPONSE_FIELD_REMOVED",child));
        }
        if (old.has("items") || next.has("items")) inspect(old.path("items"),next.path("items"),path+"/items",response,issues);
    }

    private static String escape(String key) { return key.replace("~","~0").replace("/","~1"); }
}
