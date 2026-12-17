ALTER TABLE rfc_delivery_actions ADD COLUMN source_sha text;

CREATE TABLE rfc_delivery_ci (
    plan_id uuid NOT NULL REFERENCES rfc_delivery_plans(id) ON DELETE CASCADE,
    run_id text NOT NULL,
    source_sha text NOT NULL,
    payload_digest text NOT NULL,
    result jsonb NOT NULL,
    reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (plan_id, run_id)
);
