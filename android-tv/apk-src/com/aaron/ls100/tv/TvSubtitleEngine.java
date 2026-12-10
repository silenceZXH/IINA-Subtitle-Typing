package com.aaron.ls100.tv;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class TvSubtitleEngine {
    private static final int SAMPLE_WINDOW = 64 * 1024;
    private static final long FNV_OFFSET = 0xcbf29ce484222325L;
    private static final long FNV_PRIME = 0x100000001b3L;

    public static final class RawCue {
        public final long startMs;
        public final long endMs;
        public final String enText;
        public final String cnText;

        public RawCue(long startMs, long endMs, String enText, String cnText) {
            this.startMs = startMs;
            this.endMs = endMs;
            this.enText = enText;
            this.cnText = cnText;
        }
    }

    public static final class DraftChunk {
        public int sceneIndex;
        public int chunkIndex;
        public long startMs;
        public long endMs;
        public String enText;
        public String cnText;
        public boolean isMerged;
        public boolean isFlaggedHard;
    }

    public static final class ParsedPackage {
        public String mediaHash;
        public String fileName;
        public double timelineOffsetMs;
        public List<DraftChunk> chunks = new ArrayList<>();
    }

    public static String computeMediaHash(File file) throws IOException {
        long len = file.length();
        long hash = FNV_OFFSET;
        long sizeBits = len;
        for (int i = 0; i < 8; i++) {
            hash = (hash ^ (sizeBits & 0xffL)) * FNV_PRIME;
            sizeBits >>>= 8;
        }
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            int headLen = (int) Math.min(len, SAMPLE_WINDOW);
            byte[] head = new byte[headLen];
            raf.readFully(head);
            for (byte b : head) {
                hash = (hash ^ (b & 0xffL)) * FNV_PRIME;
            }
            if (len > SAMPLE_WINDOW) {
                raf.seek(len - SAMPLE_WINDOW);
                byte[] tail = new byte[SAMPLE_WINDOW];
                int n = raf.read(tail);
                for (int i = 0; i < n; i++) {
                    hash = (hash ^ (tail[i] & 0xffL)) * FNV_PRIME;
                }
            }
        }
        String hex = Long.toUnsignedString(hash, 16);
        while (hex.length() < 16) hex = "0" + hex;
        return hex;
    }

    public static Long parseTimestampMs(String raw) {
        if (raw == null) return null;
        String[] parts = raw.trim().replace(',', '.').split(":");
        if (parts.length < 2 || parts.length > 3) return null;
        double sec = 0.0;
        try {
            for (String p : parts) {
                sec = sec * 60.0 + Double.parseDouble(p);
            }
        } catch (NumberFormatException e) {
            return null;
        }
        return Math.round(sec * 1000.0);
    }

    public static String cleanDialogueLine(String line) {
        if (line == null) return "";
        String s = line.replace("\\h", " ")
                .replaceAll("\\{[^}]*\\}", "")
                .replaceAll("<[^>]+>", "")
                .replaceAll("(?i)[\\[【(（]\\s*(music|applause|laughter|sighs?|groans?|音效|音乐|掌声)[^\\]】)）]*[\\]】)）]", "")
                .replaceAll("[♪♫♬]+", "")
                .replaceAll("\\s+", " ")
                .trim();
        if (s.isEmpty() || s.matches("^[\\[【(（][^\\]】)）]{1,32}[\\]】)）]$")) return "";
        boolean hasAlnum = false;
        for (int i = 0; i < s.length(); i++) {
            if (Character.isLetterOrDigit(s.charAt(i))) {
                hasAlnum = true;
                break;
            }
        }
        return hasAlnum ? s : "";
    }

    public static String[] splitBilingual(List<String> rawLines) {
        List<String> en = new ArrayList<>();
        List<String> cn = new ArrayList<>();
        for (String raw : rawLines) {
            String expanded = raw.replace("\\N", "\n").replace("\\n", "\n");
            for (String sub : expanded.split("\n")) {
                String cleaned = cleanDialogueLine(sub);
                if (cleaned.isEmpty()) continue;
                boolean hasCjk = false;
                boolean hasLatin = false;
                for (int i = 0; i < cleaned.length(); i++) {
                    char ch = cleaned.charAt(i);
                    if (ch >= '\u4e00' && ch <= '\u9fff') hasCjk = true;
                    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) hasLatin = true;
                }
                if (hasCjk && !hasLatin) cn.add(cleaned);
                else en.add(cleaned);
            }
        }
        if (en.isEmpty() && cn.isEmpty()) return null;
        if (en.isEmpty()) {
            String fallback = String.join(" ", cn);
            return new String[]{fallback, fallback};
        }
        return new String[]{String.join(" ", en), cn.isEmpty() ? null : String.join(" ", cn)};
    }

    public static List<DraftChunk> parseSubtitleAndChunk(String raw, String extHint) {
        if (raw == null) return Collections.emptyList();
        String content = raw.replace("\uFEFF", "").replace("\r\n", "\n").replace('\r', '\n');
        if (content.trim().isEmpty()) return Collections.emptyList();
        String lower = extHint == null ? "" : extHint.toLowerCase();
        List<RawCue> cues = (lower.endsWith("ass") || lower.endsWith("ssa") || content.contains("[Events]"))
                ? parseAss(content)
                : parseSrtOrVtt(content);
        cues.sort(Comparator.comparingLong(a -> a.startMs));
        return buildDialogueChunks(cues);
    }

    private static List<RawCue> parseSrtOrVtt(String content) {
        String body = content.replaceFirst("(?i)^WEBVTT[^\\n]*\\n+", "");
        Pattern timeRe = Pattern.compile("(\\d{1,2}:\\d{2}:\\d{2}[,.]\\d{1,3}|\\d{1,2}:\\d{2}[,.]\\d{1,3})\\s*-->\\s*(\\d{1,2}:\\d{2}:\\d{2}[,.]\\d{1,3}|\\d{1,2}:\\d{2}[,.]\\d{1,3})");
        List<RawCue> out = new ArrayList<>();
        for (String block : body.split("\\n\\s*\\n")) {
            String[] rawLines = block.split("\n");
            List<String> lines = new ArrayList<>();
            for (String l : rawLines) {
                String t = l.trim();
                if (!t.isEmpty()) lines.add(t);
            }
            if (lines.size() < 2) continue;
            int tIdx = -1;
            for (int i = 0; i < Math.min(3, lines.size()); i++) {
                if (lines.get(i).contains("-->")) {
                    tIdx = i;
                    break;
                }
            }
            if (tIdx == -1) continue;
            Matcher m = timeRe.matcher(lines.get(tIdx));
            if (!m.find()) continue;
            Long sMs = parseTimestampMs(m.group(1));
            Long eMs = parseTimestampMs(m.group(2));
            if (sMs == null || eMs == null || eMs <= sMs) continue;
            String[] split = splitBilingual(lines.subList(tIdx + 1, lines.size()));
            if (split != null) {
                out.add(new RawCue(sMs, eMs, split[0], split[1]));
            }
        }
        return out;
    }

    private static List<RawCue> parseAss(String content) {
        String[] cols = new String[]{"layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"};
        List<RawCue> out = new ArrayList<>();
        for (String rawLine : content.split("\n")) {
            String line = rawLine.trim();
            if (line.regionMatches(true, 0, "Format:", 0, 7)) {
                String[] rawCols = line.substring(7).split(",");
                cols = new String[rawCols.length];
                for (int i = 0; i < rawCols.length; i++) cols[i] = rawCols[i].trim().toLowerCase();
                continue;
            }
            if (!line.regionMatches(true, 0, "Dialogue:", 0, 9)) continue;
            String payload = line.substring(9).trim();
            int sIdx = -1, eIdx = -1, tIdx = -1;
            for (int i = 0; i < cols.length; i++) {
                if ("start".equals(cols[i])) sIdx = i;
                else if ("end".equals(cols[i])) eIdx = i;
                else if ("text".equals(cols[i])) tIdx = i;
            }
            if (sIdx == -1 || eIdx == -1 || tIdx == -1) continue;

            List<String> parts = new ArrayList<>();
            int cursor = 0;
            for (int c = 0; c < cols.length - 1; c++) {
                int comma = payload.indexOf(',', cursor);
                if (comma == -1) break;
                parts.add(payload.substring(cursor, comma));
                cursor = comma + 1;
            }
            parts.add(payload.substring(cursor));
            if (parts.size() < cols.length) continue;

            Long sMs = parseTimestampMs(parts.get(sIdx));
            Long eMs = parseTimestampMs(parts.get(eIdx));
            if (sMs == null || eMs == null || eMs <= sMs) continue;
            String[] split = splitBilingual(Collections.singletonList(parts.get(tIdx)));
            if (split != null) out.add(new RawCue(sMs, eMs, split[0], split[1]));
        }
        return out;
    }

    public static List<DraftChunk> buildDialogueChunks(List<RawCue> cues) {
        if (cues.isEmpty()) return Collections.emptyList();
        List<DraftChunk> out = new ArrayList<>();
        int scene = 1;
        int chunkNum = 0;
        int i = 0;
        while (i < cues.size()) {
            if (i > 0 && cues.get(i).startMs - cues.get(i - 1).endMs >= 5000L) {
                scene++;
            }
            long start = Math.max(0L, cues.get(i).startMs);
            long end = cues.get(i).endMs;
            List<String> enList = new ArrayList<>();
            List<String> cnList = new ArrayList<>();
            enList.add(cues.get(i).enText);
            if (cues.get(i).cnText != null) cnList.add(cues.get(i).cnText);
            int count = 1;

            while (i + 1 < cues.size()) {
                RawCue prev = cues.get(i);
                RawCue next = cues.get(i + 1);
                long gap = next.startMs - prev.endMs;
                if (gap >= 5000L) break;

                boolean isShort = (prev.endMs - prev.startMs) < 800L;
                if (!isShort && gap > 2200L) break;
                if (next.endMs - start > 18000L || count + 1 > 4) break;
                String trimmed = prev.enText.trim();
                boolean term = trimmed.endsWith(".") || trimmed.endsWith("?") || trimmed.endsWith("!");
                if (count >= 2 && !isShort && term && gap > 1100L) break;

                i++;
                end = Math.max(end, next.endMs);
                enList.add(next.enText);
                if (next.cnText != null) cnList.add(next.cnText);
                count++;
            }

            chunkNum++;
            DraftChunk d = new DraftChunk();
            d.sceneIndex = scene;
            d.chunkIndex = chunkNum;
            d.startMs = start;
            d.endMs = end;
            d.enText = String.join(" ", enList);
            d.cnText = cnList.isEmpty() ? null : String.join(" ", cnList);
            d.isMerged = count > 1;
            d.isFlaggedHard = false;
            out.add(d);
            i++;
        }
        return out;
    }

    /** 平衡括号状态机解析 .100ls.json（正确处理嵌套 vocabulary 数组与转义字符，零第三方依赖） */
    public static ParsedPackage parse100lsJsonLite(String json) {
        ParsedPackage pkg = new ParsedPackage();
        pkg.mediaHash = extractJsonString(json, "media_hash", "imported_hash");
        pkg.fileName = extractJsonString(json, "file_name", "Imported.100ls.mp4");
        pkg.timelineOffsetMs = extractJsonDouble(json, "timeline_offset_ms", 0.0);

        int scenesKeyIdx = json.indexOf("\"scenes\"");
        if (scenesKeyIdx < 0) return pkg;
        int scenesArrStart = json.indexOf('[', scenesKeyIdx);
        if (scenesArrStart < 0) return pkg;
        int scenesArrEnd = findMatchingBracket(json, scenesArrStart, '[', ']');
        if (scenesArrEnd < 0) return pkg;

        String scenesBody = json.substring(scenesArrStart + 1, scenesArrEnd);
        for (String sceneObj : splitTopLevelObjects(scenesBody)) {
            int sIdx = (int) extractJsonDouble(sceneObj, "scene_index", 1);
            int chunksKey = sceneObj.indexOf("\"chunks\"");
            if (chunksKey < 0) continue;
            int chunksArrStart = sceneObj.indexOf('[', chunksKey);
            if (chunksArrStart < 0) continue;
            int chunksArrEnd = findMatchingBracket(sceneObj, chunksArrStart, '[', ']');
            if (chunksArrEnd < 0) continue;

            String chunksBody = sceneObj.substring(chunksArrStart + 1, chunksArrEnd);
            for (String obj : splitTopLevelObjects(chunksBody)) {
                DraftChunk d = new DraftChunk();
                d.sceneIndex = sIdx;
                d.chunkIndex = (int) extractJsonDouble(obj, "chunk_index", pkg.chunks.size() + 1);
                d.startMs = (long) extractJsonDouble(obj, "start_ms", 0);
                d.endMs = (long) extractJsonDouble(obj, "end_ms", 1000);
                d.enText = extractJsonString(obj, "en", "");
                String cn = extractJsonString(obj, "cn", "");
                d.cnText = cn.isEmpty() ? null : cn;
                d.isFlaggedHard = extractJsonBool(obj, "is_flagged_hard");
                if (!d.enText.isEmpty()) pkg.chunks.add(d);
            }
        }
        return pkg;
    }

    private static int findMatchingBracket(String s, int openIdx, char openCh, char closeCh) {
        int depth = 0;
        boolean inStr = false;
        for (int i = openIdx; i < s.length(); i++) {
            char c = s.charAt(i);
            if (inStr) {
                if (c == '\\') { i++; continue; }
                if (c == '"') inStr = false;
            } else {
                if (c == '"') inStr = true;
                else if (c == openCh) depth++;
                else if (c == closeCh) {
                    depth--;
                    if (depth == 0) return i;
                }
            }
        }
        return -1;
    }

    private static List<String> splitTopLevelObjects(String body) {
        List<String> out = new ArrayList<>();
        int i = 0;
        while (i < body.length()) {
            int start = body.indexOf('{', i);
            if (start < 0) break;
            int end = findMatchingBracket(body, start, '{', '}');
            if (end < 0) break;
            out.add(body.substring(start, end + 1));
            i = end + 1;
        }
        return out;
    }

    private static String extractJsonString(String src, String key, String def) {
        Matcher m = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"").matcher(src);
        if (!m.find()) return def;
        return m.group(1).replace("\\\"", "\"").replace("\\n", "\n").replace("\\\\", "\\");
    }

    private static double extractJsonDouble(String src, String key, double def) {
        Matcher m = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)").matcher(src);
        if (!m.find()) return def;
        try { return Double.parseDouble(m.group(1)); } catch (Exception e) { return def; }
    }

    private static boolean extractJsonBool(String src, String key) {
        Matcher m = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*(true|false)").matcher(src);
        return m.find() && "true".equals(m.group(1));
    }
}
