package ru.sddp.platform.service;

import java.util.*;
import tools.jackson.databind.JsonNode;

/** Directional diagnostics for a documented subset of JSON Schema. */
public final class ContractEvolution {
    private ContractEvolution() {}

    public record Issue(String code,String path) {}

    public static List<Issue> compareHttp(JsonNode previous, JsonNode next) {
        var result=new ArrayList<Issue>();
        if (previous.equals(next) || (!previous.isObject() && !next.isObject())) return result;
        if (!previous.isObject() || !next.isObject()) return List.of(new Issue("SCHEMA_REVIEW","/http"));
        for (String key : List.of("method","path","requestBody","bodyContentType","responseStatus")) {
            if (!previous.path(key).equals(next.path(key))) result.add(new Issue("HTTP_OPERATION_CHANGED","/http/"+key));
        }
        if (!previous.path("bodyRequired").asBoolean() && next.path("bodyRequired").asBoolean())
            result.add(new Issue("HTTP_BODY_REQUIRED","/http/bodyRequired"));
        var old=parameters(previous);
        var updated=parameters(next);
        for (var entry : updated.entrySet()) {
            var param=entry.getValue();
            var original=old.get(entry.getKey());
            String path="/http/parameters/"+escape(entry.getKey());
            if (param.path("required").asBoolean() && (original==null || !original.path("required").asBoolean()))
                result.add(new Issue("HTTP_PARAMETER_REQUIRED",path));
            if (original!=null) {
                if (!param.path("encoding").equals(original.path("encoding")))
                    result.add(new Issue("HTTP_PARAMETER_ENCODING",path));
                inspect(original.path("schema"),param.path("schema"),path+"/schema",false,result);
            }
        }
        for (String key : old.keySet())
            if (!updated.containsKey(key)) result.add(new Issue("HTTP_PARAMETER_REMOVED","/http/parameters/"+escape(key)));
        return result;
    }

    private static Map<String,JsonNode> parameters(JsonNode operation) {
        var result=new TreeMap<String,JsonNode>();
        for (var parameter : operation.path("parameters")) {
            var in=parameter.path("in").asText();
            var name=parameter.path("name").asText();
            result.put(in+":"+("header".equals(in) ? name.toLowerCase(Locale.ROOT) : name),parameter);
        }
        return result;
    }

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
        for (String key : List.of("$ref","$defs","definitions","oneOf","anyOf","allOf","not","if","then","else",
                "pattern","format","additionalProperties","patternProperties","unevaluatedProperties",
                "propertyNames","minProperties","maxProperties","dependentSchemas","dependentRequired",
                "minimum","maximum","exclusiveMinimum","exclusiveMaximum","minLength","maxLength","multipleOf","const",
                "minItems","maxItems","prefixItems","contains","minContains","maxContains","uniqueItems")) {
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
