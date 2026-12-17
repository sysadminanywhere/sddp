CREATE TABLE rfc_reviews (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL,
    specification_id uuid NOT NULL,
    revision bigint NOT NULL,
    change_set_id uuid NOT NULL,
    environment text NOT NULL,
    candidate_hash text NOT NULL,
    policy_version text NOT NULL,
    status text NOT NULL CHECK (status IN ('IN_REVIEW','APPROVED','CHANGES_REQUESTED')),
    submitted_by text NOT NULL,
    submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (project_id,specification_id,revision)
        REFERENCES spec_revisions(project_id,spec_id,version) ON DELETE CASCADE,
    FOREIGN KEY (project_id,change_set_id) REFERENCES change_sets(project_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_rfc_review_active ON rfc_reviews(project_id,specification_id,revision,change_set_id,environment)
    WHERE status='IN_REVIEW';

CREATE TABLE rfc_review_decisions (
    review_id uuid NOT NULL REFERENCES rfc_reviews(id) ON DELETE CASCADE,
    reviewer_role text NOT NULL CHECK (reviewer_role IN ('ANALYST','TECH_LEAD')),
    actor text NOT NULL,
    accepted boolean NOT NULL,
    reason text NOT NULL,
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (review_id,reviewer_role),
    UNIQUE (review_id,actor)
);
