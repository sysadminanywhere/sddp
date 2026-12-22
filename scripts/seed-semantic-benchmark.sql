-- psql -v size=1000 -f scripts/seed-semantic-benchmark.sql
-- Only for disposable PostgreSQL databases with migrations applied.
\set ON_ERROR_STOP on
BEGIN;
\if :{?dense}
-- Deterministic dense corpus for the two exact PostgreSQL rankers.
SELECT setseed(0.132) AS seed \gset
\endif
INSERT INTO projects(name) VALUES ('Semantic load ' || :'size' || ' ' || gen_random_uuid()) RETURNING id AS project \gset
INSERT INTO project_knowledge(project_id,slug,kind,title,content)
SELECT :'project','entry-'||i,'STANDARD','Title '||i,'Body '||i
FROM generate_series(1, :'size'::integer) i;
INSERT INTO project_knowledge_embeddings(project_id,embedding_key,embedding)
SELECT project_id,encode(sha256(convert_to(
    E'http://127.0.0.1:19474/v1/embeddings\nsemantic-fixture\n'||title||E'\n'||content,'UTF8')), 'hex'),
\if :{?dense}
    l2_normalize(ARRAY(SELECT (random()*2-1)::real FROM generate_series(1,1024) WHERE slug IS NOT NULL)::vector)::real[]
\else
    array_fill((1.0/32)::real, ARRAY[1024])
\endif
FROM (SELECT * FROM project_knowledge WHERE project_id=:'project' ORDER BY slug COLLATE "C") corpus;
COMMIT;
\echo :project
