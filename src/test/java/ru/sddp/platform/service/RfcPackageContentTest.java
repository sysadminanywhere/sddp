package ru.sddp.platform.service;

import java.util.TreeMap;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

class RfcPackageContentTest {
    @Test
    void extractsArtifactsAndIgnoresHeadingsInsideExamples() {
        String markdown="""
            ## Acceptance criteria

            - REQ-001

            ~~~example-yaml
            ## Example heading
            amount: 100
            ~~~

            ## Design
            ~~~mermaid
            sequenceDiagram
            ~~~
            """.replace('~',(char)96);
        var files=new TreeMap<String,String>();
        RfcPackageContent.extract(markdown,files);
        assertTrue(files.get("acceptance.md").contains("REQ-001"));
        assertFalse(files.get("acceptance.md").contains("## Design"));
        assertTrue(files.get("examples/1.yaml").contains("amount: 100"));
        assertEquals("sequenceDiagram\n",files.get("diagrams/1.mmd"));
    }

    @Test
    void flagsCredentialLiteralsAndAllowsPlaceholders() {
        assertTrue(RfcPackageContent.containsSecret("password: sample-only-value"));
        assertTrue(RfcPackageContent.containsSecret("-----BEGIN PRIVATE KEY-----"));
        assertFalse(RfcPackageContent.containsSecret("password: "+'$'+"{DB_PASSWORD}"));
        assertFalse(RfcPackageContent.containsSecret("password: REDACTED"));
    }
}
