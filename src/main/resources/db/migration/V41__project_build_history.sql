CREATE TABLE project_build_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    environment text NOT NULL,
    client_name text NOT NULL,
    version text NOT NULL,
    completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX ix_project_build_history_recent
    ON project_build_history(project_id, environment, completed_at DESC, id);
