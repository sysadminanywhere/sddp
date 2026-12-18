CREATE TABLE project_ai_skill_overrides (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    skill_key TEXT NOT NULL,
    version INTEGER NOT NULL,
    instruction TEXT NOT NULL,
    PRIMARY KEY (project_id, skill_key, version),
    FOREIGN KEY (skill_key, version) REFERENCES ai_skill_versions(skill_key, version)
);
ALTER TABLE rfc_ai_runs ADD COLUMN skill_instruction_hash TEXT;
