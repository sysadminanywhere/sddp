package ru.sddp.platform.service;

import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

public final class RfcPackageContent {
    private static final Pattern HEADING=Pattern.compile("(?m)^#{1,6}\\s+(.+)[ \\t]*$");
    private static final Pattern FENCE=Pattern.compile("(?m)^\\x60{3}([\\w-]*)[ \\t]*\\R([\\s\\S]*?)^\\x60{3}[ \\t]*$");
    private static final Set<String> ACCEPTANCE=Set.of("acceptance criteria","acceptance","критерии приёмки","приёмка");
    private static final Pattern SECRETS=Pattern.compile(
        "(?im)-----BEGIN [A-Z ]*PRIVATE KEY-----|\\b(?:glpat-|ghp_|github_pat_|xox[baprs]-|perm:)[A-Za-z0-9._-]{12,}"
        +"|\\bBearer\\s+[A-Za-z0-9_.=/-]{16,}"
        +"|\\b(?:password|client[_-]?secret|access[_-]?token|api[_-]?key)[\"']?\\s*[:=]\\s*[\"']?(?!\\$\\{|<|\\*{3}|REDACTED\\b)[A-Za-z0-9_][^\\s\"',}]{5,}");

    private RfcPackageContent() {}

    public static boolean containsSecret(String content) {
        return SECRETS.matcher(content).find();
    }

    public static void extract(String markdown,Map<String,String> files) {
        var fenced=FENCE.matcher(markdown);
        int diagrams=0,examples=0;
        while (fenced.find()) {
            switch (fenced.group(1)) {
                case "mermaid" -> files.put("diagrams/"+(++diagrams)+".mmd",fenced.group(2));
                case "example-json" -> files.put("examples/"+(++examples)+".json",fenced.group(2));
                case "example-yaml" -> files.put("examples/"+(++examples)+".yaml",fenced.group(2));
                default -> { }
            }
        }
        var headings=HEADING.matcher(FENCE.matcher(markdown).replaceAll(match->match.group().replaceAll("[^\\r\\n]"," ")));
        var criteria=new StringBuilder();
        int start=-1;
        while (headings.find()) {
            if (start>=0) criteria.append(markdown,start,headings.start()).append('\n');
            start=ACCEPTANCE.contains(headings.group(1).strip().toLowerCase(Locale.ROOT)) ? headings.start() : -1;
        }
        if (start>=0) criteria.append(markdown.substring(start));
        if (!criteria.isEmpty()) files.put("acceptance.md",criteria.toString());
    }
}
