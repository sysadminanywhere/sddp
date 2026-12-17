CREATE TABLE rfc_collaboration_updates (
    project_id uuid NOT NULL,
    spec_id uuid NOT NULL,
    version bigint NOT NULL,
    sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 2048),
    payload text NOT NULL CHECK (length(payload) <= 32768),
    PRIMARY KEY (project_id,spec_id,version,sequence),
    FOREIGN KEY (project_id,spec_id,version)
        REFERENCES spec_revisions(project_id,spec_id,version) ON DELETE CASCADE
);
