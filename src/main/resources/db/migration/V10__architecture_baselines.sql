-- Keep identifiers, including connection IDs which snapshot v1 does not transfer.
CREATE TABLE architecture_revisions (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    digest TEXT NOT NULL,
    model JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, digest)
);

CREATE TABLE change_sets (
    project_id UUID NOT NULL,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    spec_id UUID NOT NULL,
    spec_version BIGINT NOT NULL,
    base_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, spec_id, spec_version, base_id),
    FOREIGN KEY (project_id, spec_id, spec_version)
        REFERENCES spec_revisions(project_id, spec_id, version) ON DELETE CASCADE,
    FOREIGN KEY (project_id, base_id) REFERENCES architecture_revisions(project_id, id) ON DELETE CASCADE
);

-- A single statement reads a consistent view of all four collections.
CREATE FUNCTION sddp_architecture(pid UUID) RETURNS JSONB LANGUAGE SQL STABLE AS $$
    SELECT jsonb_build_object(
        'services', COALESCE((SELECT jsonb_object_agg(s.id, to_jsonb(s) - ARRAY['position_x','position_y','created_at'])
                              FROM services s WHERE s.project_id=pid), '{}'),
        'apis', COALESCE((SELECT jsonb_object_agg(a.id, to_jsonb(a) - 'created_at')
                          FROM service_apis a JOIN services s ON s.id=a.service_id WHERE s.project_id=pid), '{}'),
        'environments', COALESCE((SELECT jsonb_object_agg(e.id, to_jsonb(e) - 'created_at')
                                  FROM project_environments e WHERE e.project_id=pid), '{}'),
        'connections', COALESCE((SELECT jsonb_object_agg(c.id, to_jsonb(c) - 'updated_at')
                                 FROM topology_connections c WHERE c.project_id=pid), '{}')
    )
$$;
