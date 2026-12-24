CREATE TABLE project_knowledge_embeddings (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    embedding_key TEXT NOT NULL,
    embedding REAL[] NOT NULL CHECK (cardinality(embedding) BETWEEN 1 AND 4096),
    PRIMARY KEY (project_id, embedding_key)
);

CREATE TABLE project_knowledge_embedding_locks (
    project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);
