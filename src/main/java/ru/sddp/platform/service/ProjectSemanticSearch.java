package ru.sddp.platform.service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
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
    private record Passage(String kind, String id, String title, String body, String serviceId, String environment) {
        String identity() {
            return kind + "/" + id;
        }

        String input() {
            return title + "\n" + body;
        }
    }

    private record Scored(Passage passage, double score) {}

    private final JdbcTemplate db;
    private final KnowledgeEmbeddingProvider provider;

    public ProjectSemanticSearch(JdbcTemplate db, KnowledgeEmbeddingProvider provider) {
        this.db = db;
        this.provider = provider;
    }

    public Status status(UUID projectId) {
        if (!provider.enabled()) return new Status(false, 0, 0);
        var inputs = inputs(projectId);
        return new Status(true, missing(inputs, cachedKeys(projectId)).size(), inputs.size());
    }

    @Transactional
    public Status refresh(UUID projectId) {
        requireEnabled();
        // Serialize refreshes for this project without taking the architecture write lock.
        db.update("insert into project_knowledge_embedding_locks(project_id) values (?) on conflict do nothing", projectId);
        db.queryForObject("select project_id from project_knowledge_embedding_locks where project_id=? for update",
            UUID.class, projectId);
        var inputs = inputs(projectId);
        var known = cachedKeys(projectId);
        var missing = missing(inputs, known);
        var batch = missing.stream().limit(REFRESH_BATCH).toList();
        if (!batch.isEmpty()) {
            var vectors = provider.embed(batch.stream().map(inputs::get).toList());
            for (int i = 0; i < batch.size(); i++) {
                String key = batch.get(i);
                Float[] vector = vectors.get(i);
                db.update(connection -> {
                    var statement = connection.prepareStatement("""
                        insert into project_knowledge_embeddings(project_id,embedding_key,embedding) values (?,?,?)
                        """);
                    statement.setObject(1, projectId);
                    statement.setString(2, key);
                    statement.setArray(3, connection.createArrayOf("real", vector));
                    return statement;
                });
            }
        }
        db.batchUpdate("delete from project_knowledge_embeddings where project_id=? and embedding_key=?",
            known.stream().filter(key -> !inputs.containsKey(key)).map(key -> new Object[]{projectId, key}).toList());
        return new Status(true, missing.size() - batch.size(), inputs.size());
    }

    public List<Map<String,Object>> search(UUID projectId, String query) {
        requireEnabled();
        var passages = passages(projectId);
        if (passages.isEmpty()) return List.of();
        Map<String,Float[]> vectors = new HashMap<>();
        db.query("select embedding_key,embedding from project_knowledge_embeddings where project_id=?",
            row -> { vectors.put(row.getString(1), (Float[])row.getArray(2).getArray()); }, projectId);
        if (!vectors.keySet().containsAll(passages.keySet()))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Refresh the project's semantic index");
        Float[] queryVector = provider.embed(List.of(query)).getFirst();
        Map<String,Scored> matches = new HashMap<>();
        for (var entry : passages.entrySet()) {
            Float[] vector = vectors.get(entry.getKey());
            double score = similarity(queryVector, vector);
            for (Passage passage : entry.getValue()) {
                matches.merge(passage.identity(), new Scored(passage, score),
                    (first, second) -> first.score() >= second.score() ? first : second);
            }
        }
        return matches.values().stream().sorted(Comparator.comparingDouble(Scored::score).reversed()
            .thenComparing(item -> item.passage().identity())).limit(40).map(ProjectSemanticSearch::result).toList();
    }

    private static double similarity(Float[] query, Float[] document) {
        if (query.length != document.length)
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Configure a new model name and refresh the semantic index");
        double score = 0;
        for (int i = 0; i < query.length; i++) score += (double)query[i] * document[i];
        return score;
    }

    private static Map<String,Object> result(Scored match) {
        Passage passage = match.passage();
        var row = new LinkedHashMap<String,Object>();
        row.put("kind", passage.kind());
        row.put("id", passage.id());
        row.put("title", passage.title());
        row.put("excerpt", passage.environment() == null ? prefix(passage.body(), 180) : passage.environment());
        row.put("service_id", passage.serviceId());
        row.put("score", match.score());
        return row;
    }

    private Map<String,String> inputs(UUID projectId) {
        Map<String,String> inputs = new LinkedHashMap<>();
        passages(projectId).forEach((key, items) -> inputs.put(key, items.getFirst().input()));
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

    private Map<String,List<Passage>> passages(UUID projectId) {
        Map<String,List<Passage>> passages = new LinkedHashMap<>();
        db.query(CORPUS, row -> {
            String body = java.util.Objects.requireNonNullElse(row.getString("body"), "");
            int offset = 0;
            do {
                String chunk = prefix(body.substring(offset), CHUNK_SIZE);
                var passage = new Passage(row.getString("kind"), row.getString("id"), row.getString("title"),
                    chunk, row.getString("service_id"), row.getString("environment"));
                passages.computeIfAbsent(key(passage.input()), ignored -> new ArrayList<>()).add(passage);
                offset += chunk.length();
            } while (offset < body.length());
        }, projectId, projectId, projectId, projectId, projectId);
        return passages;
    }

    private String key(String input) {
        try {
            var hash = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(hash.digest((provider.identity() + "\n" + input).getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static String prefix(String text, int limit) {
        return text.substring(0, text.offsetByCodePoints(0, Math.min(limit, text.codePointCount(0, text.length()))));
    }

    private void requireEnabled() {
        if (!provider.enabled()) throw new ResponseStatusException(HttpStatus.CONFLICT, "Semantic search is disabled");
    }
}
