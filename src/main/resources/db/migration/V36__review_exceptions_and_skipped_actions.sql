CREATE TABLE rfc_review_exceptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    review_id UUID NOT NULL REFERENCES rfc_reviews(id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL,
    candidate_hash TEXT NOT NULL,
    policy_version TEXT NOT NULL,
    finding JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ix_rfc_review_exceptions ON rfc_review_exceptions(review_id,created_at);

ALTER TABLE rfc_delivery_actions DROP CONSTRAINT rfc_delivery_actions_status_check;
ALTER TABLE rfc_delivery_actions ADD CONSTRAINT rfc_delivery_actions_status_check
    CHECK (status IN ('PENDING','RUNNING','SUCCEEDED','FAILED','UNKNOWN','SKIPPED'));
ALTER TABLE rfc_delivery_actions ADD COLUMN skipped_by TEXT;
ALTER TABLE rfc_delivery_actions ADD COLUMN skipped_at TIMESTAMPTZ;
