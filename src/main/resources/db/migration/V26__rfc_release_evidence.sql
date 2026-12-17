CREATE TABLE rfc_release_evidence (
    plan_id uuid NOT NULL,
    run_id text NOT NULL,
    deployment_id text NOT NULL,
    payload jsonb NOT NULL,
    reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (plan_id, deployment_id),
    FOREIGN KEY (plan_id, run_id) REFERENCES rfc_delivery_ci(plan_id, run_id) ON DELETE CASCADE
);
