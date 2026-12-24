\set ON_ERROR_STOP on
\timing on

-- Run in a new disposable PostgreSQL database with pgvector available.
\if :{?rows}
\else
  \set rows 100000
\endif

CREATE EXTENSION vector;
SELECT version(), extversion FROM pg_extension WHERE extname = 'vector';
SET jit = off;
SET max_parallel_workers_per_gather = 0;
SET maintenance_work_mem = '1GB';

CREATE TABLE passages (
    id integer PRIMARY KEY,
    project_id integer NOT NULL,
    organization_id integer NOT NULL,
    embedding vector(1024) NOT NULL
);
CREATE INDEX passages_project ON passages (project_id);
CREATE INDEX passages_organization ON passages (organization_id);

SELECT setseed(0.2718);
CREATE TEMP TABLE centers AS
SELECT cluster, l2_normalize(array_agg((random() - 0.5)::real ORDER BY dimension)::vector)::real[] AS weights
FROM generate_series(0, 511) AS cluster CROSS JOIN generate_series(1, 1024) AS dimension
GROUP BY cluster;

-- Cluster membership and project membership vary independently.
INSERT INTO passages
SELECT source.id, (source.id - 1) / 1000, (source.id - 1) / 10000,
       l2_normalize(ARRAY(
           SELECT (weight + 0.14 * (random() - 0.5))::real
           FROM unnest(centers.weights) AS weight
       )::vector)
FROM generate_series(1, :rows) AS source(id)
JOIN centers ON centers.cluster = source.id % 509;
ANALYZE passages;

CREATE TEMP TABLE queries AS
SELECT n, id, project_id, organization_id,
       l2_normalize(ARRAY(
           SELECT (weight + 0.045 * (random() - 0.5))::real
           FROM unnest(embedding::real[]) AS weight
       )::vector) AS embedding
FROM generate_series(1, 45) AS n
JOIN passages ON id = 1 + ((n * 7919) % :rows);

CREATE TEMP TABLE observations (
    method text NOT NULL,
    scope text NOT NULL,
    query_id integer NOT NULL,
    expected_id integer NOT NULL,
    found integer[] NOT NULL,
    milliseconds double precision NOT NULL
);
CREATE TEMP TABLE plans (method text, scope text, plan json);

CREATE FUNCTION pg_temp.measure(method_name text, scope_name text, required_index text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    query record;
    sql text;
    scope_id integer;
    result integer[];
    started timestamptz;
    elapsed double precision;
    plan json;
BEGIN
    sql := 'SELECT id FROM passages ' || CASE scope_name
        WHEN 'project' THEN 'WHERE project_id = $2 '
        WHEN 'organization' THEN 'WHERE organization_id = $2 '
        ELSE ''
    END || 'ORDER BY embedding <=> $1 LIMIT 10';

    FOR query IN SELECT * FROM queries ORDER BY n LOOP
        scope_id := CASE scope_name WHEN 'project' THEN query.project_id ELSE query.organization_id END;
        IF query.n = 1 THEN
            EXECUTE 'EXPLAIN (FORMAT JSON, COSTS OFF) ' || sql INTO plan USING query.embedding, scope_id;
            IF required_index IS NOT NULL AND position(required_index IN plan::text) = 0 THEN
                RAISE EXCEPTION '%/% did not use %: %', method_name, scope_name, required_index, plan;
            END IF;
            INSERT INTO plans VALUES (method_name, scope_name, plan);
        END IF;
        started := clock_timestamp();
        EXECUTE 'SELECT ARRAY(' || sql || ')' INTO result USING query.embedding, scope_id;
        elapsed := extract(epoch FROM clock_timestamp() - started) * 1000;
        IF query.n > 5 THEN
            INSERT INTO observations VALUES (method_name, scope_name, query.n, query.id, result, elapsed);
        END IF;
    END LOOP;
END;
$$;

SELECT pg_temp.measure('exact', 'global');
SELECT pg_temp.measure('exact', 'organization');
SELECT pg_temp.measure('exact', 'project');
SELECT pg_table_size('passages') AS table_bytes, pg_total_relation_size('passages') AS bytes_before_hnsw;

CREATE INDEX passages_hnsw ON passages USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);
SELECT pg_relation_size('passages_hnsw') AS hnsw_bytes;
ANALYZE passages;

SET hnsw.ef_search = 40;
SET hnsw.iterative_scan = off;
SELECT pg_temp.measure('hnsw_40', 'global', 'passages_hnsw');
SET hnsw.ef_search = 100;
SELECT pg_temp.measure('hnsw_100', 'global', 'passages_hnsw');

-- Compare the normal planner to an explicitly selected filtered HNSW plan.
SET hnsw.iterative_scan = strict_order;
SELECT pg_temp.measure('planner_100_iterative', 'organization');
SELECT pg_temp.measure('planner_100_iterative', 'project');
SET enable_sort = off;
SET hnsw.ef_search = 40;
SET hnsw.iterative_scan = off;
SELECT pg_temp.measure('hnsw_40', 'project', 'passages_hnsw');
SET hnsw.ef_search = 100;
SET hnsw.iterative_scan = strict_order;
SELECT pg_temp.measure('hnsw_100_iterative', 'organization', 'passages_hnsw');
SELECT pg_temp.measure('hnsw_100_iterative', 'project', 'passages_hnsw');
RESET enable_sort;

SELECT measured.scope, measured.method, count(*) AS samples,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY measured.milliseconds)::numeric, 2) AS p50_ms,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY measured.milliseconds)::numeric, 2) AS p95_ms,
       round(avg((SELECT count(*) FROM unnest(measured.found) AS item WHERE item = ANY(exact.found))
           / cardinality(exact.found)::numeric), 4) AS recall_at_10,
       round(avg((measured.expected_id = ANY(measured.found))::integer), 4) AS source_hit_at_10,
       count(*) FILTER (WHERE cardinality(measured.found) < 10) AS short_results
FROM observations AS measured
JOIN observations AS exact USING (scope, query_id)
WHERE exact.method = 'exact'
GROUP BY measured.scope, measured.method
ORDER BY measured.scope, measured.method;

SELECT scope, method, jsonb_path_query_array(plan::jsonb, '$.**."Index Name"') AS indexes
FROM plans ORDER BY scope, method;

SELECT count(*) AS out_of_scope_results
FROM observations AS observation
JOIN queries ON queries.n = observation.query_id
CROSS JOIN LATERAL unnest(observation.found) AS found(id)
JOIN passages ON passages.id = found.id
WHERE (observation.scope = 'project' AND passages.project_id <> queries.project_id)
   OR (observation.scope = 'organization' AND passages.organization_id <> queries.organization_id);
