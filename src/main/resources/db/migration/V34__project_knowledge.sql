CREATE TABLE project_knowledge (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('GLOSSARY','STANDARD')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (project_id, slug)
);
