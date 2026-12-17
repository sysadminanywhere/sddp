package ru.sddp.platform.config;

import java.time.Instant;
import java.sql.Timestamp;
import java.util.*;
import java.util.concurrent.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.socket.*;
import org.springframework.web.socket.config.annotation.*;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import tools.jackson.databind.ObjectMapper;

@Configuration
@EnableWebSocket
@ConditionalOnProperty(name={"sddp.specifications.enabled","sddp.specifications.collaboration-enabled"},havingValue="true")
public class RfcCollaborationConfiguration implements WebSocketConfigurer {
    private final Journal handler;

    public RfcCollaborationConfiguration(JdbcTemplate db,TransactionTemplate transactions,ObjectMapper json,
            @Value("${sddp.security.oidc.enabled:false}") boolean oidc) {
        this.handler = new Journal(db,transactions,json,oidc);
    }

    @Override public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(handler,"/api/v1/projects/*/specifications/*/collaboration/*")
            .addInterceptors(new org.springframework.web.socket.server.HandshakeInterceptor() {
                @Override public boolean beforeHandshake(org.springframework.http.server.ServerHttpRequest request,
                        org.springframework.http.server.ServerHttpResponse response,WebSocketHandler target,Map<String,Object> attributes) {
                    if (request instanceof org.springframework.http.server.ServletServerHttpRequest servlet) {
                        var session=servlet.getServletRequest().getSession(false);
                        if (session!=null) attributes.put("rfcSession",session);
                    }
                    return true;
                }
                @Override public void afterHandshake(org.springframework.http.server.ServerHttpRequest request,
                        org.springframework.http.server.ServerHttpResponse response,WebSocketHandler target,Exception error) {}
            });
    }

    private record Room(UUID project,UUID specification,long version) {}
    private record Peer(Room room,WebSocketSession socket) {}
    private record Update(long sequence,String update) {}

    private static final class Journal extends TextWebSocketHandler {
        private final JdbcTemplate db;
        private final TransactionTemplate transactions;
        private final ObjectMapper json;
        private final boolean oidc;
        private final ProjectAccessPolicy policy = new ProjectAccessPolicy();
        private final Map<String,Peer> peers = new ConcurrentHashMap<>();

        Journal(JdbcTemplate db,TransactionTemplate transactions,ObjectMapper json,boolean oidc) {
            this.db=db;
            this.transactions=transactions;
            this.json=json;
            this.oidc=oidc;
        }

        private boolean permitted(Peer peer) {
            if (!oidc) return true;
            if (!(peer.socket().getAttributes().get("rfcSession") instanceof jakarta.servlet.http.HttpSession session)) return false;
            try { session.getCreationTime(); }
            catch (IllegalStateException expired) { return false; }
            if (!(peer.socket().getPrincipal() instanceof Authentication auth)
                || !policy.hasPermission(auth,peer.room().project().toString(),"edit")) return false;
            if (!(auth.getPrincipal() instanceof OidcUser user)) return false;
            var token = user.getIdToken();
            if (token.getIssuedAt()==null || token.getIssuer()==null || token.getExpiresAt()==null
                || !token.getExpiresAt().isAfter(Instant.now())) return false;
            return !Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from browser_session_revocations where issuer=? and subject=? and revoked_at>=?)
                """,Boolean.class,token.getIssuer().toString(),user.getSubject(),Timestamp.from(token.getIssuedAt())));
        }

        private long current(Room room,boolean lock) {
            return db.queryForList("select version from specifications where project_id=? and id=?"
                +(lock ? " for update" : ""),Long.class,room.project(),room.specification()).stream()
                .findFirst().orElse(0L);
        }

        @Override public synchronized void afterConnectionEstablished(WebSocketSession socket) throws Exception {
            socket.setTextMessageSizeLimit(32768);
            Room room;
            try {
                var parts=socket.getUri().getPath().split("/");
                int last=parts.length-1;
                room=new Room(UUID.fromString(parts[last-4]),UUID.fromString(parts[last-2]),Long.parseLong(parts[last]));
            } catch (RuntimeException invalid) {
                socket.close(CloseStatus.BAD_DATA);
                return;
            }
            var peer=new Peer(room,socket);
            if (!permitted(peer) || current(room,false)!=room.version()) {
                socket.close(CloseStatus.POLICY_VIOLATION);
                return;
            }
            for (var update : db.query("""
                select sequence,payload from rfc_collaboration_updates
                where project_id=? and spec_id=? and version=? order by sequence
                """,(row,index)->new Update(row.getLong(1),row.getString(2)),room.project(),room.specification(),room.version()))
                send(socket,update);
            peers.put(socket.getId(),peer);
            send(socket,Map.of("ready",true,"peer",socket.getId()));
            publishPresence(peer,null);
        }

        @Override protected synchronized void handleTextMessage(WebSocketSession socket,TextMessage message) throws Exception {
            var peer=peers.get(socket.getId());
            if (peer==null || !permitted(peer)) {
                socket.close(CloseStatus.POLICY_VIOLATION);
                return;
            }
            var room=peer.room();
            String payload=message.getPayload();
            if ("ping".equals(payload)) {
                if (current(room,false)!=room.version()) socket.close(new CloseStatus(4001,"Checkpoint saved"));
                else send(socket,Map.of("pong",true));
                return;
            }
            if (payload.startsWith("presence:")) {
                if (payload.length()>2048 || current(room,false)!=room.version()) return;
                var cursor=json.readTree(payload.substring("presence:".length()));
                if (cursor.isObject() || cursor.isNull()) publishPresence(peer,cursor);
                return;
            }
            String encoded=payload;
            UUID decision=null;
            long expected=-1;
            if (payload.startsWith("decision:")) {
                var fields=payload.split(":",4);
                try {
                    if (fields.length!=4) throw new IllegalArgumentException();
                    decision=UUID.fromString(fields[1]);
                    expected=Long.parseLong(fields[2]);
                    if (expected<0) throw new IllegalArgumentException();
                    encoded=fields[3];
                } catch (IllegalArgumentException ex) { socket.close(CloseStatus.BAD_DATA); return; }
            }
            try { Base64.getDecoder().decode(encoded); }
            catch (IllegalArgumentException ex) { socket.close(CloseStatus.BAD_DATA); return; }
            final UUID decisionId=decision;
            final long expectedSequence=expected;
            final String content=encoded;
            var update=transactions.execute(status->{
                if (current(room,true)!=room.version() || !permitted(peer)) return null;
                long sequence=db.queryForObject("""
                    select coalesce(max(sequence),0)+1 from rfc_collaboration_updates
                    where project_id=? and spec_id=? and version=?
                    """,Long.class,room.project(),room.specification(),room.version());
                if (sequence>2048) return null;
                if (decisionId!=null && expectedSequence!=sequence-1) return new Update(0,content);
                int inserted=db.update("""
                    insert into rfc_collaboration_updates(project_id,spec_id,version,sequence,payload,decision_id)
                    values (?,?,?,?,?,?) on conflict do nothing
                    """,room.project(),room.specification(),room.version(),sequence,content,decisionId);
                return new Update(inserted==1 ? sequence : 0,content);
            });
            if (update==null) { socket.close(new CloseStatus(4001,"Checkpoint required")); return; }
            if (update.sequence()==0) {
                send(socket,Map.of("rejected",content));
                return;
            }
            for (var recipient : peers.values()) {
                if (!room.equals(recipient.room()) || !recipient.socket().isOpen()) continue;
                try {
                    if (permitted(recipient)) send(recipient.socket(),update);
                    else recipient.socket().close(CloseStatus.POLICY_VIOLATION);
                } catch (java.io.IOException disconnected) { peers.remove(recipient.socket().getId()); }
            }
        }

        private void send(WebSocketSession socket,Object payload) throws java.io.IOException {
            socket.sendMessage(new TextMessage(json.writeValueAsString(payload)));
        }

        private void publishPresence(Peer source,Object cursor) {
            var message=new LinkedHashMap<String,Object>();
            message.put("peer",source.socket().getId());
            message.put("name",source.socket().getPrincipal()==null ? "Local" : source.socket().getPrincipal().getName());
            message.put("cursor",cursor);
            message.put("present",source.socket().isOpen());
            for (var peer : peers.values()) {
                if (peer==source || !peer.room().equals(source.room()) || !peer.socket().isOpen()) continue;
                try {
                    if (permitted(peer)) send(peer.socket(),message);
                } catch (java.io.IOException disconnected) { peers.remove(peer.socket().getId()); }
            }
        }

        @Override public synchronized void afterConnectionClosed(WebSocketSession socket,CloseStatus status) {
            var peer=peers.remove(socket.getId());
            if (peer!=null) publishPresence(peer,null);
        }
    }
}
