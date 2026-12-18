ALTER TABLE change_operations ADD COLUMN ai_run_id UUID REFERENCES rfc_ai_runs(id) ON DELETE SET NULL;
