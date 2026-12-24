package ru.sddp.platform.service;

import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ContractEvolutionTest {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void nestedArrayDomainsAreDirectionalWithoutTruncatingIssues() {
        var old = json.createObjectNode().put("type","array");
        var next = json.createObjectNode().put("type","array");
        var oldFields = old.putObject("items").put("type","object").putObject("properties");
        var nextFields = next.putObject("items").put("type","object").putObject("properties");
        for (int i=0;i<60;i++) {
            oldFields.putObject("field"+i).putArray("enum").add("old").add("new");
            nextFields.putObject("field"+i).putArray("enum").add("new");
        }
        var oldArray = json.createObjectNode().put("type","array").set("items",old);
        var newArray = json.createObjectNode().put("type","array").set("items",next);
        var findings = ContractEvolution.compare(oldArray,newArray,oldArray,newArray);
        assertEquals(60,findings.size());
        assertTrue(findings.contains(new ContractEvolution.Issue("ENUM_DOMAIN","/request/items/items/properties/field59/enum")));
        assertTrue(findings.stream().noneMatch(issue->issue.path().startsWith("/response")));
    }

    @Test
    void changedReferencesAndArrayConstraintsRequireReview() {
        var before = json.readTree("""
            {"$ref":"#/$defs/Item","$defs":{"Item":{"type":"string"}},"contains":{"type":"string"}}
            """);
        var after = json.readTree("""
            {"$ref":"#/$defs/Item","$defs":{"Item":{"type":"integer"}},"contains":{"type":"integer"}}
            """);
        var findings = ContractEvolution.compare(before,after,null,null);
        assertTrue(findings.contains(new ContractEvolution.Issue("SCHEMA_REVIEW","/request/$defs")));
        assertTrue(findings.contains(new ContractEvolution.Issue("SCHEMA_REVIEW","/request/contains")));
    }
}
