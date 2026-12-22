ALTER TABLE project_knowledge_embedding_locks
    ADD COLUMN generation BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN job_state TEXT NOT NULL DEFAULT 'IDLE' CHECK (job_state IN ('IDLE','RUNNING','FAILED')),
    ADD COLUMN available_at TIMESTAMPTZ NOT NULL DEFAULT now();
