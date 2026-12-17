package ru.sddp.platform.service;

import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.assertEquals;

class SmartMappingTest {
    @Test
    void suggestsAliasesConcatenationAndConstantsWithoutGuessingAmbiguousFields() {
        var json=JsonMapper.builder().build();
        var source=json.readTree("""
            {"required":["first_name","lastName"],"properties":{
                "first_name":{"type":"string"},"lastName":{"type":"string"},
                "order_id":{"type":"integer"},"zip_code":{"type":"string"},"zipcode":{"type":"string"}
            }}
            """);
        var target=json.readTree("""
            {"properties":{"fullName":{"type":"string"},"orderId":{"type":"integer","description":"Customer order"},
                "zipCode":{"type":"string"},"currency":{"type":"string","const":"RUB"}}}
            """);
        assertEquals(List.of(
            new SmartMapping.Constant("HARDCODED_VALUE",json.readTree("\"RUB\""),"$.currency"),
            new SmartMapping.Concatenate("CONCATENATE",List.of("$.first_name","$.lastName")," ","$.fullName"),
            new SmartMapping.Copy("DIRECT_COPY","$.order_id","$.orderId")
        ),SmartMapping.match(source,target));
    }
}
