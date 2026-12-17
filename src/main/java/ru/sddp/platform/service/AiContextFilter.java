package ru.sddp.platform.service;

import java.util.regex.Pattern;

public final class AiContextFilter {
    private AiContextFilter() {}
    private static final Pattern SENSITIVE=Pattern.compile(
        "(?im)(-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----)"
        +"|(^[ \\t]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)[ \\t]*[:=][^\\r\\n]*)"
        +"|(?:\\bBearer[ \\t]+[A-Za-z0-9._~+/-]+=*)"
        +"|(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,})");

    public record Filtered(String markdown,int matches) {}

    public static Filtered apply(String markdown) {
        var matcher=SENSITIVE.matcher(markdown);
        var result=new StringBuilder();
        int matches=0;
        while (matcher.find()) {
            matcher.appendReplacement(result,"[REDACTED]");
            matches++;
        }
        return new Filtered(matcher.appendTail(result).toString(),matches);
    }
}
