CREATE TABLE rfc_delivery_plans (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    review_id uuid NOT NULL REFERENCES rfc_reviews(id) ON DELETE CASCADE,
    digest text NOT NULL,
    payload jsonb NOT NULL,
    confirmed_at timestamptz,
    confirmed_by text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (project_id,review_id,digest)
);
CREATE UNIQUE INDEX uq_rfc_confirmed_delivery ON rfc_delivery_plans(review_id) WHERE confirmed_at IS NOT NULL;

CREATE TABLE rfc_delivery_actions (
    plan_id uuid NOT NULL REFERENCES rfc_delivery_plans(id) ON DELETE CASCADE,
    action_no integer NOT NULL,
    marker text NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('GITLAB','YOUTRACK')),
    payload jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING','RUNNING','SUCCEEDED','FAILED','UNKNOWN')),
    attempts integer NOT NULL DEFAULT 0,
    claimed_at timestamptz,
    external_url text,
    diagnostic text,
    PRIMARY KEY (plan_id,action_no)
);
