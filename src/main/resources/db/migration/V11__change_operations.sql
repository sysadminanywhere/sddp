CREATE TABLE change_operations (
    project_id UUID NOT NULL,
    change_set_id UUID NOT NULL,
    connection_id UUID NOT NULL,
    environment TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('REBIND_TARGET')),
    payload JSONB NOT NULL,
    proposed JSONB NOT NULL,
    PRIMARY KEY (project_id, change_set_id, connection_id),
    FOREIGN KEY (project_id, change_set_id) REFERENCES change_sets(project_id, id) ON DELETE CASCADE
);
