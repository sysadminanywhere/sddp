package ru.sddp.platform.service;

import java.io.IOException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import tools.jackson.databind.*;

/** GitLab and YouTrack API calls for an explicitly confirmed delivery plan. */
@Service
public class RfcDeliveryAdapters {
    public record Destination(String gitlab,String repository,String branch,String baseSha,String youtrack,String issueProject) {}
    public record Target(String gitlab,String repository,String branch,String youtrack,String issueProject) {}
    public record Outcome(String url, boolean found, String sourceSha) {
        Outcome(String url, boolean found) { this(url,found,null); }
    }
    public static final class RemoteFailure extends RuntimeException {
        private final boolean rejected;
        RemoteFailure(String message,boolean rejected) { super(message); this.rejected=rejected; }
        public boolean rejected() { return rejected; }
    }

    private final ObjectMapper json;
    private final String gitlab,repository,branch,gitlabToken,youtrack,issueProject,youtrackToken,allowedProject;

    public RfcDeliveryAdapters(ObjectMapper json,@Value("${sddp.delivery.project:}") String allowedProject,
        @Value("${sddp.delivery.gitlab-url:}") String gitlab,@Value("${sddp.delivery.gitlab-repository:}") String repository,
        @Value("${sddp.delivery.gitlab-branch:main}") String branch,@Value("${sddp.delivery.gitlab-token:}") String gitlabToken,
        @Value("${sddp.delivery.youtrack-url:}") String youtrack,@Value("${sddp.delivery.youtrack-project:}") String issueProject,
        @Value("${sddp.delivery.youtrack-token:}") String youtrackToken) {
        this.json=json;
        this.allowedProject=allowedProject;
        this.gitlab=base(gitlab);
        this.repository=repository;
        this.branch=branch;
        this.gitlabToken=gitlabToken;
        this.youtrack=base(youtrack);
        this.issueProject=issueProject;
        this.youtrackToken=youtrackToken;
    }

    private static String base(String raw) {
        if (raw.isBlank()) return "";
        var uri=URI.create(raw);
        if (!"https".equals(uri.getScheme()) || uri.getHost()==null || uri.getUserInfo()!=null
            || uri.getQuery()!=null || uri.getFragment()!=null) throw new IllegalArgumentException("Invalid delivery HTTPS endpoint");
        return raw.replaceAll("/+$","");
    }

    public boolean available(UUID project) {
        return project.toString().equals(allowedProject) && !gitlab.isBlank() && !repository.isBlank()
            && !branch.isBlank() && !gitlabToken.isBlank() && !youtrack.isBlank() && !issueProject.isBlank()
            && !youtrackToken.isBlank();
    }

    public Target target() { return new Target(gitlab,repository,branch,youtrack,issueProject); }

    public Destination destination(boolean publishGitLab) {
        String head=publishGitLab ? gitGet("/repository/branches/"+encode(branch),false)
            .path("commit").path("id").asText("") : "";
        if (publishGitLab && !head.matches("[0-9a-f]{40,64}"))
            throw new RemoteFailure("GitLab did not return a valid target SHA",true);
        return new Destination(gitlab,repository,branch,head,youtrack,issueProject);
    }

    public Outcome gitlab(JsonNode plan,String marker,boolean reconcileOnly,boolean resumeAfterCommit,Runnable beforeMergeRequest) {
        String source="sddp/"+marker;
        String target=plan.path("destination").path("branch").asText();
        String sha=plan.path("destination").path("baseSha").asText();
        var existing=gitGet("/merge_requests?scope=all&source_branch="+encode(source)+"&target_branch="+encode(target),false);
        for (var mr : existing) if (mr.path("description").asText().contains(marker))
            return mergeRequest(mr);
        if (!existing.isArray() || !existing.isEmpty()) throw new RemoteFailure("Unexpected merge request during reconciliation",false);
        var current=gitGet("/repository/branches/"+encode(source),true);
        if (current!=null && !current.path("commit").path("message").asText().contains(marker))
            throw new RemoteFailure("GitLab branch exists with different content",false);
        if (reconcileOnly && (!resumeAfterCommit || current==null)) return new Outcome(null,false);
        String currentBase=gitGet("/repository/branches/"+encode(target),false).path("commit").path("id").asText();
        if (!sha.equals(currentBase)) throw new RemoteFailure("GitLab target branch moved. Prepare a new delivery plan.",true);
        if (current==null) {
            var actions=new ArrayList<Map<String,String>>();
            for (var file : plan.path("files")) {
                var action=new LinkedHashMap<String,String>();
                action.put("action",file.has("before") ? "update" : "create");
                action.put("file_path",file.path("path").asText());
                action.put("content",file.path("content").asText());
                if (file.has("before")) action.put("last_commit_id",file.path("lastCommit").asText());
                actions.add(action);
            }
            call(gitRoot()+"/repository/commits",gitlabToken,Map.of("branch",source,"start_sha",sha,
                "commit_message","SDDP delivery "+marker,"actions",actions),false);
        }
        beforeMergeRequest.run();
        var mr=call(gitRoot()+"/merge_requests",gitlabToken,Map.of("source_branch",source,"target_branch",target,
            "title","SDDP RFC delivery","description","SDDP delivery marker: "+marker),false);
        return mergeRequest(mr);
    }

    private Outcome mergeRequest(JsonNode mr) {
        String sha=mr.path("sha").asText(mr.path("diff_refs").path("head_sha").asText());
        return new Outcome(trustedLink(gitlab,mr.path("web_url").asText()),true,
            sha.matches("(?:[a-f0-9]{40}|[a-f0-9]{64})") ? sha : null);
    }

    public record RepositoryFile(String content,String lastCommit) {}

    public RepositoryFile openApiAt(String sha) {
        var file=gitGet("/repository/files/openapi.yaml?ref="+encode(sha),false);
        String commit=file.path("last_commit_id").asText();
        if (!"base64".equals(file.path("encoding").asText()) || !commit.matches("[0-9a-f]{40,64}"))
            throw new RemoteFailure("GitLab did not return valid OpenAPI file metadata",true);
        try {
            return new RepositoryFile(new String(Base64.getMimeDecoder().decode(file.path("content").asText()),
                StandardCharsets.UTF_8),commit);
        } catch (IllegalArgumentException ex) {
            throw new RemoteFailure("GitLab returned invalid file content",true);
        }
    }

    public Outcome youtrack(JsonNode action,String marker,boolean reconcileOnly) {
        var results=call(youtrack+"/api/issues?fields=id,idReadable,description,project(id)&query="+encode(marker),youtrackToken,null,false);
        if (!results.isArray()) throw new RemoteFailure("Unexpected YouTrack search response",false);
        for (var issue : results) if (issueProject.equals(issue.path("project").path("id").asText())
                && issue.path("description").asText().lines().anyMatch(("SDDP delivery marker: "+marker)::equals))
            return new Outcome(issueLink(issue),true);
        if (reconcileOnly) return new Outcome(null,false);
        var issue=call(youtrack+"/api/issues?fields=id,idReadable",youtrackToken,Map.of(
            "project",Map.of("id",issueProject),"summary",action.path("summary").asText(),
            "description",action.path("description").asText()+"\n\nSDDP delivery marker: "+marker),false);
        return new Outcome(issueLink(issue),true);
    }

    private String issueLink(JsonNode issue) {
        String id=issue.path("idReadable").asText();
        if (!id.matches("[A-Za-z0-9_.-]{1,120}")) throw new RemoteFailure("YouTrack returned an invalid issue ID",false);
        return youtrack+"/issue/"+id;
    }

    private static String trustedLink(String base,String link) {
        try {
            var target=URI.create(link);
            var origin=URI.create(base);
            if ("https".equals(target.getScheme()) && origin.getAuthority().equals(target.getAuthority())
                && target.getUserInfo()==null) return link;
        } catch (IllegalArgumentException ignored) { /* Remote value is not a trusted link. */ }
        throw new RemoteFailure("GitLab returned an unexpected merge request URL",false);
    }

    private String gitRoot() { return gitlab+"/api/v4/projects/"+encode(repository); }
    private JsonNode gitGet(String path,boolean missing) { return call(gitRoot()+path,gitlabToken,null,missing); }
    private static String encode(String text) { return URLEncoder.encode(text,StandardCharsets.UTF_8); }

    private JsonNode call(String url,String token,Object payload,boolean missing) {
        HttpURLConnection connection=null;
        try {
            connection=(HttpURLConnection)URI.create(url).toURL().openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("Authorization","Bearer "+token);
            connection.setRequestProperty("Accept","application/json");
            if (payload!=null) {
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type","application/json");
                byte[] bytes=json.writeValueAsString(payload).getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(bytes.length);
                try (var body=connection.getOutputStream()) {
                    body.write(bytes);
                }
            }
            int status=connection.getResponseCode();
            if (missing && status==404) return null;
            if (status/100!=2) throw new RemoteFailure("Delivery endpoint returned HTTP "+status,
                payload==null || Set.of(400,401,403,404,422,429).contains(status));
            try (var input=connection.getInputStream()) {
                byte[] bytes=input.readNBytes(262145);
                if (bytes.length>262144) throw new IOException("Delivery response exceeded limit");
                return json.readTree(bytes);
            }
        } catch (IOException | tools.jackson.core.JacksonException ex) {
            throw new RemoteFailure("Delivery endpoint unavailable or returned invalid JSON",payload==null);
        } finally { if (connection!=null) connection.disconnect(); }
    }
}
