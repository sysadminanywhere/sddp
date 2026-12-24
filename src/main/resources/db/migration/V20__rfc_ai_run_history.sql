CREATE TABLE rfc_ai_runs (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL,
    specification_id uuid NOT NULL,
    revision bigint NOT NULL,
    block_id uuid NOT NULL,
    skill_key text NOT NULL,
    skill_version integer NOT NULL,
    provider_mode text NOT NULL,
    provider_model text NOT NULL,
    redactions integer NOT NULL CHECK (redactions >= 0),
    status text NOT NULL CHECK (status IN ('RUNNING','PREVIEW','FAILED','STALE')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (project_id,specification_id,revision)
        REFERENCES spec_revisions(project_id,spec_id,version) ON DELETE CASCADE,
    FOREIGN KEY (skill_key,skill_version) REFERENCES ai_skill_versions(skill_key,version)
);

CREATE INDEX ix_rfc_ai_runs_spec ON rfc_ai_runs(project_id,specification_id,created_at DESC);
