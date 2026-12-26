package ru.sddp.platform.service;

import jakarta.annotation.PostConstruct;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ProjectSemanticSearch {
    private static final int CHUNK_SIZE = 1200;
    private static final int REFRESH_BATCH = 4;
    private static final String CORPUS = """
        select 'SPECIFICATION' as kind,s.id::text,s.title,b.item->>'markdown' as body,
               null::text as service_id,null::text as environment
        from specifications s
        join spec_revisions r on r.project_id=s.project_id and r.spec_id=s.id and r.version=s.version
        left join lateral jsonb_array_elements(r.document->'blocks') as b(item) on true
        where s.project_id=?
        union all
        select kind,slug,title,content,null,null from project_knowledge where project_id=?
        union all
        select 'SERVICE',id::text,name,description,id::text,null from services where project_id=?
        union all
        select 'API',a.id::text,a.name||' v'||a.version,concat_ws(E'\n',s.name,a.description),s.id::text,null
        from service_apis a join services s on s.id=a.service_id where s.project_id=?
        union all
        select 'CONNECTION',c.id::text,s.name||' → '||t.name,
               concat_ws(' ',c.environment,c.transport_type),null,c.environment
        from topology_connections c join services s on s.id=c.source_service_id
        join services t on t.id=c.target_service_id where c.project_id=?
        order by kind,id,body
        """;

    public record Status(boolean enabled, int pending, int total) {}
    private record Passage(String kind, String id, String title, String body, String serviceId, String environment, int offset) {
        String identity() {
            return kind + "/" + id;
        }

        String input() {
            return title + "\n" + body;
        }
    }

    public enum Ranking { ARRAY, PGVECTOR }

    // Interpolate only fixed SQL fragments. The provider normalizes both vectors.
    // Paired target-list SRFs stream components through ProjectSet, without materializing
    // two FunctionScan tuplestores for every embedding. Cardinalities are checked below.
    private static final String ARRAY_SCORE = """
        (select sum(x::double precision * y::double precision)
         from (select unnest(e.embedding) as x, unnest(q.v) as y) component)
        """;
    private static final String VECTOR_SCORE = "-(e.embedding::vector <#> q.v::vector)";
    private static final String TOP_MATCHES = """
        with best as (
            select %s p.object_no, p.pos,
                   e.embedding_key is null as missing,
                   case when cardinality(e.embedding) = cardinality(q.v) then %s end as score
            from unnest(?::text[], ?::integer[]) with ordinality as p(key,object_no,pos)
            cross join (select ?::real[] as v) q
            left join project_knowledge_embeddings e on e.project_id=? and e.embedding_key=p.key
            %s
        )
        select pos, missing, score from best order by score desc nulls first, object_no limit 40
        """;

    private record Candidate(String key, String identity, Passage passage) {}

    private final Ranking ranking;
    private final JdbcTemplate db;
    private final KnowledgeEmbeddingProvider provider;

    private final TransactionTemplate tx;
    private final AtomicBoolean busy = new AtomicBoolean();

    public ProjectSemanticSearch(JdbcTemplate db, KnowledgeEmbeddingProvider provider,
                                 PlatformTransactionManager manager,
                                 @Value("${sddp.knowledge.ranking:ARRAY}") Ranking ranking) {
        this.ranking = ranking;
        this.tx = new TransactionTemplate(manager);
        this.db = db;
        this.provider = provider;
    }

    @PostConstruct
    void verifyRanking() {
        if (provider.enabled() && ranking == Ranking.PGVECTOR && !Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from pg_extension where extname='vector')
                   and to_regtype('vector') is not null
                """, Boolean.class)))
            throw new IllegalStateException("PGVECTOR ranking requires the vector extension on the database search path");
    }

    public Status status(UUID projectId) {
        if (!provider.enabled()) return new Status(false, 0, 0);
        var inputs = inputs(projectId);
        return new Status(true, missing(inputs, cachedKeys(projectId)).size(), inputs.size());
    }

    public enum Action { REFRESH, START, REBUILD, CANCEL }

    public String jobState(UUID id) {
        return db.queryForObject("select coalesce((select job_state from project_knowledge_embedding_locks where project_id=?),'IDLE')",
            String.class, id);
    }

    private long lock(UUID id) {
        db.update("insert into project_knowledge_embedding_locks(project_id) values (?) on conflict do nothing", id);
        return db.queryForObject("select generation from project_knowledge_embedding_locks where project_id=? for update",
            Long.class, id);
    }

    public Status refresh(UUID id, Action action) {
        requireEnabled();
        if (action == Action.REFRESH) {
            long generation = tx.execute(ignored -> lock(id));
            return batch(id, generation, false);
        }
        tx.executeWithoutResult(ignored -> {
            lock(id);
            if (action == Action.START && jobState(id).equals("RUNNING")) return;
            if (action == Action.REBUILD)
                db.update("delete from project_knowledge_embeddings where project_id=?", id);
            db.update("""
                update project_knowledge_embedding_locks set generation=generation+1, job_state=?, available_at=now()
                where project_id=?
                """, action == Action.CANCEL ? "IDLE" : "RUNNING", id);
        });
        return status(id);
    }

    private record Job(UUID id, long generation) {}

    @Scheduled(fixedDelay = 500)
    public void dispatch() {
        if (!provider.enabled() || !busy.compareAndSet(false, true)) return;
        Thread.startVirtualThread(() -> {
            try {
                while (!Thread.currentThread().isInterrupted()) {
                    // A crashed worker releases its claim after the lease expires.
                    var jobs = db.query("""
                        update project_knowledge_embedding_locks
                        set available_at=now()+interval '90 seconds', generation=generation+1
                        where project_id=(select project_id from project_knowledge_embedding_locks
                            where job_state='RUNNING' and available_at<=now()
                            order by available_at limit 1 for update skip locked)
                        returning project_id,generation
                        """, (rs,n) -> new Job(rs.getObject(1,UUID.class),rs.getLong(2)));
                    if (jobs.isEmpty()) return;
                    Job job = jobs.getFirst();
                    try {
                        batch(job.id(), job.generation(), true);
                    } catch (RuntimeException error) {
                        org.slf4j.LoggerFactory.getLogger(ProjectSemanticSearch.class)
                            .warn("Semantic job {} stopped ({})", job.id(), error.getClass().getSimpleName());
                        db.update("update project_knowledge_embedding_locks set job_state='FAILED' where project_id=? and generation=?",
                            job.id(), job.generation());
                    }
                }
            } finally {
                busy.set(false);
            }
        });
    }

    private Status batch(UUID projectId, long generation, boolean background) {
        var inputs = inputs(projectId);
        var known = cachedKeys(projectId);
        var missing = missing(inputs, known);
        var obsolete = known.stream().filter(key -> !inputs.containsKey(key)).map(key -> new Object[]{projectId, key}).toList();
        int offset = 0;
        do {
            int end = Math.min(offset + REFRESH_BATCH, missing.size());
            var batch = missing.subList(offset, end);
            List<Float[]> vectors = batch.isEmpty() ? List.of() : provider.embed(batch.stream().map(inputs::get).toList());
            saveBatch(projectId, generation, background, batch, vectors, offset == 0 ? obsolete : List.of(), end == missing.size());
            offset = end;
        } while (background && offset < missing.size());
        return new Status(true, missing.size() - offset, inputs.size());
    }

    private void saveBatch(UUID projectId, long generation, boolean background, List<String> batch,
                           List<Float[]> vectors, List<Object[]> obsolete, boolean finished) {
        tx.executeWithoutResult(ignored -> {
            if (lock(projectId) != generation)
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Index refresh superseded");
            for (int i = 0; i < batch.size(); i++) {
                String key = batch.get(i);
                Float[] vector = vectors.get(i);
                db.update(connection -> {
                    var statement = connection.prepareStatement("""
                        insert into project_knowledge_embeddings(project_id,embedding_key,embedding) values (?,?,?)
                        on conflict do nothing
                        """);
                    statement.setObject(1, projectId);
                    statement.setString(2, key);
                    statement.setArray(3, connection.createArrayOf("real", vector));
                    return statement;
                });
            }
            if (!obsolete.isEmpty())
                db.batchUpdate("delete from project_knowledge_embeddings where project_id=? and embedding_key=?", obsolete);
            if (background)
                db.update("""
                    update project_knowledge_embedding_locks set job_state=?,available_at=now()+interval '90 seconds'
                    where project_id=?
                    """, finished ? "IDLE" : "RUNNING", projectId);
        });
    }

    public List<Map<String,Object>> search(UUID projectId, String query) {
        requireEnabled();
        var candidates = new ArrayList<Candidate>();
        forEachPassage(projectId, (key, item) -> candidates.add(new Candidate(key, item.identity(), item)));
        if (candidates.isEmpty()) return List.of();
        var known = new java.util.HashSet<>(cachedKeys(projectId));
        for (var candidate : candidates)
            if (!known.contains(candidate.key())) throw stale();
        Float[] queryVector = provider.embed(List.of(query)).getFirst();
        // A key may belong to multiple objects. Assign stable ordinals using the Java API's tie order,
        // independent of the database collation and the order in which the join returns rows.
        candidates.sort(Comparator.comparing(Candidate::identity)
            .thenComparingInt(item -> item.passage().offset()).thenComparing(item -> item.passage().body()));
        String[] keys = new String[candidates.size()];
        Integer[] objects = new Integer[keys.length];
        int number = 0;
        String previous = null;
        for (int i = 0; i < keys.length; i++) {
            var candidate = candidates.get(i);
            String identity = candidate.identity();
            if (!identity.equals(previous)) number++;
            previous = identity;
            keys[i] = candidate.key();
            objects[i] = number;
        }
        // The bounded top-N shortcut only helped ARRAY in the paired REST benchmark.
        boolean grouped = ranking == Ranking.PGVECTOR || number != candidates.size();
        String sql = TOP_MATCHES.formatted(grouped ? "distinct on (p.object_no)" : "",
            ranking == Ranking.PGVECTOR ? VECTOR_SCORE : ARRAY_SCORE,
            grouped ? "order by p.object_no, score desc nulls first, p.pos" : "");
        return db.query(connection -> {
            var statement = connection.prepareStatement(sql);
            statement.setArray(1, connection.createArrayOf("text", keys));
            statement.setArray(2, connection.createArrayOf("integer", objects));
            statement.setArray(3, connection.createArrayOf("real", queryVector));
            statement.setObject(4, projectId);
            return statement;
        }, (row, index) -> {
            // NULLS FIRST in both sorts keeps missing or incompatible rows visible even outside the top 40.
            if (row.getBoolean("missing")) throw stale();
            double score = row.getDouble("score");
            if (row.wasNull())
                throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "Rebuild the semantic index for the new model");
            return result(candidates.get(row.getInt("pos") - 1).passage(), score);
        });
    }

    private static ResponseStatusException stale() {
        return new ResponseStatusException(HttpStatus.CONFLICT, "Refresh the project's semantic index");
    }

    private static Map<String,Object> result(Passage passage, double score) {
        var row = new LinkedHashMap<String,Object>();
        row.put("kind", passage.kind());
        row.put("id", passage.id());
        row.put("title", passage.title());
        row.put("excerpt", passage.environment() == null ? prefix(passage.body(), 180) : passage.environment());
        row.put("service_id", passage.serviceId());
        row.put("score", score);
        return row;
    }

    private Map<String,String> inputs(UUID projectId) {
        Map<String,String> inputs = new LinkedHashMap<>();
        forEachPassage(projectId, (key, item) -> inputs.putIfAbsent(key, item.input()));
        return inputs;
    }

    private List<String> cachedKeys(UUID projectId) {
        return db.queryForList("select embedding_key from project_knowledge_embeddings where project_id=?",
            String.class, projectId);
    }

    private static List<String> missing(Map<String,String> inputs, List<String> known) {
        var keys = new java.util.LinkedHashSet<>(inputs.keySet());
        keys.removeAll(new java.util.HashSet<>(known));
        return List.copyOf(keys);
    }

    private void forEachPassage(UUID projectId, BiConsumer<String, Passage> consumer) {
        // digest() resets its state. Keep one instance per scan, never shared across requests.
        MessageDigest hash;
        try {
            hash = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
        byte[] prefix = (provider.identity() + "\n").getBytes(StandardCharsets.UTF_8);
        db.query(CORPUS, row -> {
            String body = java.util.Objects.requireNonNullElse(row.getString("body"), "");
            int offset = 0;
            do {
                int end = offset;
                for (int n = 0; n < CHUNK_SIZE && end < body.length(); n++)
                    end += Character.charCount(body.codePointAt(end));
                String chunk = body.substring(offset, end);
                var passage = new Passage(row.getString("kind"), row.getString("id"), row.getString("title"),
                    chunk, row.getString("service_id"), row.getString("environment"), offset);
                hash.update(prefix);
                String key = HexFormat.of().formatHex(hash.digest(passage.input().getBytes(StandardCharsets.UTF_8)));
                consumer.accept(key, passage);
                offset += chunk.length();
            } while (offset < body.length());
        }, projectId, projectId, projectId, projectId, projectId);
    }

    private static String prefix(String text, int limit) {
        return text.substring(0, text.offsetByCodePoints(0, Math.min(limit, text.codePointCount(0, text.length()))));
    }

    private void requireEnabled() {
        if (!provider.enabled()) throw new ResponseStatusException(HttpStatus.CONFLICT, "Semantic search is disabled");
    }
}
