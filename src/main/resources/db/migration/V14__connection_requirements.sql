ALTER TABLE topology_connections ADD UNIQUE (project_id,id);
CREATE TABLE connection_requirements (
    project_id uuid NOT NULL,
    connection_id uuid NOT NULL,
    spec_id uuid NOT NULL,
    requirement_key text NOT NULL CHECK (requirement_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
    PRIMARY KEY (project_id, connection_id, spec_id, requirement_key),
    FOREIGN KEY (project_id,spec_id) REFERENCES specifications(project_id,id) ON DELETE CASCADE,
    FOREIGN KEY (project_id,connection_id) REFERENCES topology_connections(project_id,id) ON DELETE CASCADE
);
