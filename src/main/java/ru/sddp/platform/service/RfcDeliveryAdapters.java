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
    public record Destination(String gitlab,String repository,String branch,String baseSha,String youtrack,String issueProject,
                              String gitProvider,String issueProvider) {}
    public record Target(String gitlab,String repository,String branch,String youtrack,String issueProject,
                         String gitProvider,String issueProvider) {}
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
    private final String gitProvider,issueProvider,jiraUser;

    public RfcDeliveryAdapters(ObjectMapper json,@Value("${sddp.delivery.project:}") String allowedProject,
        @Value("${sddp.delivery.gitlab-url:}") String gitlab,@Value("${sddp.delivery.gitlab-repository:}") String repository,
        @Value("${sddp.delivery.gitlab-branch:main}") String branch,@Value("${sddp.delivery.gitlab-token:}") String gitlabToken,
        @Value("${sddp.delivery.youtrack-url:}") String youtrack,@Value("${sddp.delivery.youtrack-project:}") String issueProject,
        @Value("${sddp.delivery.youtrack-token:}") String youtrackToken,
        @Value("${sddp.delivery.git-provider:GITLAB}") String gitProvider,
        @Value("${sddp.delivery.issue-provider:YOUTRACK}") String issueProvider,
        @Value("${sddp.delivery.jira-user:}") String jiraUser) {
        this.json=json;
        this.allowedProject=allowedProject;
        this.gitlab=base(gitlab);
        this.repository=repository;
        this.branch=branch;
        this.gitlabToken=gitlabToken;
        this.youtrack=base(youtrack);
        this.issueProject=issueProject;
        this.youtrackToken=youtrackToken;
        this.gitProvider=gitProvider;
        this.issueProvider=issueProvider;
        this.jiraUser=jiraUser;
        if (!Set.of("GITLAB","GITHUB").contains(gitProvider) || !Set.of("YOUTRACK","JIRA").contains(issueProvider))
            throw new IllegalArgumentException("Invalid delivery provider");
        if ("GITHUB".equals(gitProvider) && !repository.matches("[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+"))
            throw new IllegalArgumentException("GitHub repository requires owner/repository");
        if ("JIRA".equals(issueProvider) && !issueProject.matches("[A-Z][A-Z0-9]{1,39}"))
            throw new IllegalArgumentException("Invalid Jira project key");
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

    public Target target() { return new Target(gitlab,repository,branch,youtrack,issueProject,gitProvider,issueProvider); }

    public Destination destination(boolean publishGitLab) {
        String head=publishGitLab ? ("GITHUB".equals(gitProvider) ? githubHead(branch,false).path("object").path("sha").asText()
            : gitGet("/repository/branches/"+encode(branch),false).path("commit").path("id").asText("")) : "";
        if (publishGitLab && !head.matches("[0-9a-f]{40,64}"))
            throw new RemoteFailure("GitLab did not return a valid target SHA",true);
        return new Destination(gitlab,repository,branch,head,youtrack,issueProject,gitProvider,issueProvider);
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
        boolean github="GITHUB".equals(gitProvider);
        var file=github ? githubGet("/contents/openapi.yaml?ref="+encode(sha),false)
            : gitGet("/repository/files/openapi.yaml?ref="+encode(sha),false);
        String commit=file.path(github ? "sha" : "last_commit_id").asText();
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

    public Outcome github(JsonNode plan,String marker,boolean reconcileOnly,boolean resumeAfterCommit,Runnable beforePullRequest) {
        String source="sddp/"+marker;
        String base=plan.path("destination").path("branch").asText();
        String pinned=plan.path("destination").path("baseSha").asText();
        String owner=repository.substring(0,repository.indexOf('/'));
        var pulls=githubGet("/pulls?state=all&head="+encode(owner+":"+source)+"&base="+encode(base),false);
        if (!pulls.isArray()) throw new RemoteFailure("Unexpected GitHub pull request response",false);
        String evidence="SDDP delivery marker: "+marker;
        for (var pull : pulls) {
            if (pull.path("body").asText().lines().anyMatch(evidence::equals)) return pullRequest(pull);
        }
        if (!pulls.isEmpty()) throw new RemoteFailure("Unexpected GitHub pull request during reconciliation",false);
        var ref=githubHead(source,true);
        if (ref!=null) {
            var commit=githubGet("/git/commits/"+requiredSha(ref.path("object").path("sha")),false);
            if (!evidence.equals(commit.path("message").asText())
                || !pinned.equals(commit.path("parents").path(0).path("sha").asText()))
                throw new RemoteFailure("GitHub branch exists with different content",false);
        }
        if (reconcileOnly && (!resumeAfterCommit || ref==null)) return new Outcome(null,false);
        if (!pinned.equals(requiredSha(githubHead(base,false).path("object").path("sha"))))
            throw new RemoteFailure("GitHub target branch moved. Prepare a new delivery plan.",true);
        if (ref==null) {
            String baseTree=requiredSha(githubGet("/git/commits/"+pinned,false).path("tree").path("sha"));
            var entries=new ArrayList<Map<String,String>>();
            for (var file : plan.path("files")) entries.add(Map.of("path",file.path("path").asText(),
                "mode","100644","type","blob","content",file.path("content").asText()));
            String tree=requiredSha(githubPost("/git/trees",Map.of("base_tree",baseTree,"tree",entries)).path("sha"));
            String commit=requiredSha(githubPost("/git/commits",Map.of("tree",tree,"parents",List.of(pinned),
                "message",evidence)).path("sha"));
            githubPost("/git/refs",Map.of("ref","refs/heads/"+source,"sha",commit));
        }
        beforePullRequest.run();
        return pullRequest(githubPost("/pulls",Map.of("base",base,"head",source,"body",evidence,
            "title","SDDP RFC delivery")));
    }

    public Outcome jira(JsonNode action,String marker,boolean reconcileOnly) {
        if (!marker.matches("[a-z0-9-]{1,120}")) throw new RemoteFailure("Invalid Jira delivery marker",true);
        var response=jiraPost("/rest/api/3/search/jql",Map.of("jql","project = "+issueProject+" AND labels = \""+marker+"\"",
            "fields",List.of("labels","project"),"maxResults",20));
        var issues=response.path("issues");
        if (!issues.isArray() || response.hasNonNull("nextPageToken"))
            throw new RemoteFailure("Unexpected Jira reconciliation response",false);
        var matches=new ArrayList<JsonNode>();
        for (var issue : issues) {
            if (!issueProject.equals(issue.path("fields").path("project").path("key").asText())) continue;
            for (var label : issue.path("fields").path("labels")) {
                if (marker.equals(label.asText())) { matches.add(issue); break; }
            }
        }
        if (matches.size()>1) throw new RemoteFailure("Multiple Jira issues match the delivery marker",false);
        if (!matches.isEmpty()) return jiraIssue(matches.getFirst());
        if (reconcileOnly) return new Outcome(null,false);
        var paragraphs=new ArrayList<Object>();
        for (String line : action.path("description").asText().lines().filter(part->!part.isBlank()).toList())
            paragraphs.add(Map.of("type","paragraph","content",List.of(Map.of("type","text","text",line))));
        paragraphs.add(Map.of("type","paragraph","content",List.of(Map.of("type","text","text","SDDP delivery marker: "+marker))));
        return jiraIssue(jiraPost("/rest/api/3/issue",Map.of("fields",Map.of("summary",action.path("summary").asText(),
            "project",Map.of("key",issueProject),"issuetype",Map.of("name","Task"),"labels",List.of(marker),
            "description",Map.of("type","doc","version",1,"content",paragraphs)))));
    }

    private Outcome jiraIssue(JsonNode issue) {
        String key=issue.path("key").asText();
        if (!key.matches(java.util.regex.Pattern.quote(issueProject)+"-[0-9]+"))
            throw new RemoteFailure("Jira returned an unexpected issue key",false);
        return new Outcome(youtrack+"/browse/"+key,true);
    }

    private Outcome pullRequest(JsonNode pull) {
        String web="https://api.github.com".equals(gitlab) ? "https://github.com" : gitlab;
        String link=trustedLink(web,pull.path("html_url").asText());
        if (!URI.create(link).getPath().matches("/"+java.util.regex.Pattern.quote(repository)+"/pull/[0-9]+"))
            throw new RemoteFailure("GitHub returned an unexpected repository link",false);
        return new Outcome(link,true,requiredSha(pull.path("head").path("sha")));
    }

    private static String requiredSha(JsonNode value) {
        String sha=value.asText();
        if (!sha.matches("[0-9a-f]{40,64}")) throw new RemoteFailure("Invalid repository SHA",false);
        return sha;
    }

    private JsonNode githubHead(String branch,boolean missing) {
        return githubGet("/git/ref/heads/"+encode(branch).replace("%2F","/"),missing);
    }

    private JsonNode githubGet(String path,boolean missing) { return call(githubRoot()+path,gitlabToken,null,missing); }
    private JsonNode githubPost(String path,Object payload) { return call(githubRoot()+path,gitlabToken,payload,false); }
    private String githubRoot() { return gitlab+"/repos/"+repository; }

    private JsonNode jiraPost(String path,Object payload) {
        String auth=jiraUser.isBlank() ? "Bearer "+youtrackToken : "Basic "+Base64.getEncoder()
            .encodeToString((jiraUser+":"+youtrackToken).getBytes(StandardCharsets.UTF_8));
        return callAuthorized(youtrack+path,auth,payload,false);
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
        return callAuthorized(url,"Bearer "+token,payload,missing);
    }

    private JsonNode callAuthorized(String url,String authorization,Object payload,boolean missing) {
        HttpURLConnection connection=null;
        try {
            connection=(HttpURLConnection)URI.create(url).toURL().openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("Authorization",authorization);
            connection.setRequestProperty("Accept","application/json");
            connection.setRequestProperty("User-Agent","SDDP-delivery");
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
