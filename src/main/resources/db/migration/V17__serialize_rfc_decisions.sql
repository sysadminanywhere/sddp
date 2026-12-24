ALTER TABLE rfc_collaboration_updates ADD COLUMN decision_id uuid;
CREATE UNIQUE INDEX uq_rfc_collaboration_decision ON rfc_collaboration_updates(project_id,spec_id,decision_id)
    WHERE decision_id IS NOT NULL;
