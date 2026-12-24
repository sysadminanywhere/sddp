CREATE TABLE specifications (
    id UUID PRIMARY KEY,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title VARCHAR(240) NOT NULL,
    template_version VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL DEFAULT 1,
    UNIQUE(project_id,id)
);

CREATE TABLE spec_revisions (
    project_id UUID NOT NULL,
    spec_id UUID NOT NULL,
    version BIGINT NOT NULL,
    author TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    document JSONB NOT NULL,
    PRIMARY KEY(project_id,spec_id,version),
    FOREIGN KEY(project_id,spec_id) REFERENCES specifications(project_id,id) ON DELETE CASCADE
);
