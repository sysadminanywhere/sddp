CREATE TABLE service_owners (
    project_id UUID NOT NULL,
    service_id UUID NOT NULL,
    name TEXT NOT NULL,
    url TEXT,
    PRIMARY KEY (project_id, service_id),
    FOREIGN KEY (project_id, service_id) REFERENCES services(project_id, id) ON DELETE CASCADE
);

CREATE TABLE architecture_health_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL,
    change_set_id UUID NOT NULL,
    revision BIGINT NOT NULL,
    environment TEXT NOT NULL,
    candidate_hash TEXT NOT NULL,
    policy_version TEXT NOT NULL,
    checked_at TIMESTAMPTZ NOT NULL,
    report JSONB NOT NULL,
    FOREIGN KEY (project_id, change_set_id) REFERENCES change_sets(project_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_architecture_health_runs ON architecture_health_runs(project_id, change_set_id, checked_at DESC, id);
