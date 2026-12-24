ALTER TABLE rfc_reviews ADD COLUMN application_result jsonb;
ALTER TABLE rfc_reviews ADD COLUMN applied_by text;
ALTER TABLE rfc_reviews ADD COLUMN applied_at timestamptz;
