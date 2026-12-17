CREATE TABLE ai_skill_versions (
    skill_key text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    title text NOT NULL,
    instruction text NOT NULL,
    PRIMARY KEY (skill_key,version)
);

INSERT INTO ai_skill_versions(skill_key,version,title,instruction) VALUES
('expand-requirements',1,'Expand requirements','Improve the supplied requirements block. Preserve its intent, clearly label assumptions and return Markdown only.'),
('draft-openapi',1,'Draft OpenAPI','Draft an OpenAPI YAML excerpt for the supplied requirements. Label assumptions and return Markdown only.'),
('impact-analysis',1,'Analyze potential impact','Identify plausible effects mentioned in the supplied text. Distinguish evidence from assumptions and return Markdown only.'),
('spec-to-tasks',1,'Draft implementation tasks','Convert the supplied specification block into testable implementation tasks. Return Markdown only.');
