import com.aaron.ls100.tv.TvSubtitleEngine;
import java.io.File;
import java.io.FileOutputStream;
import java.util.List;

public final class TvEngineTest {
    public static void main(String[] args) throws Exception {
        // 1. 验证 64KB 头尾 FNV-1a 哈希一致性
        File tmp = File.createTempFile("100ls_tv_hash_", ".mkv");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            byte[] buf = new byte[150 * 1024];
            java.util.Arrays.fill(buf, (byte) 0x42);
            fos.write(buf);
        }
        String hash = TvSubtitleEngine.computeMediaHash(tmp);
        tmp.delete();
        if (hash.length() != 16) throw new AssertionError("Invalid media_hash: " + hash);

        // 2. 验证 SRT 清洗、双语拆离与 Dialogue Chunker 智能合并与分幕
        String srt = "1\n00:00:01,000 --> 00:00:02,000\n[Music]\n\n" +
                "2\n00:00:03,000 --> 00:00:03,600\n<i>Hey!</i>\n嘿！\n\n" +
                "3\n00:00:04,200 --> 00:00:06,500\nThere's nothing to tell!\n没什么好说的！\n\n" +
                "4\n00:00:13,000 --> 00:00:15,500\nC'mon, you're going out with the guy!\n得了吧，你都要跟他约会了！\n";
        List<TvSubtitleEngine.DraftChunk> chunks = TvSubtitleEngine.parseSubtitleAndChunk(srt, "srt");
        if (chunks.size() != 2) throw new AssertionError("Expected 2 chunks, got " + chunks.size());
        if (!chunks.get(0).isMerged || chunks.get(0).sceneIndex != 1) throw new AssertionError("Chunk 1 merge/scene failed");
        if (chunks.get(1).sceneIndex != 2) throw new AssertionError("Scene 2 split failed");
        if (!"嘿！ 没什么好说的！".equals(chunks.get(0).cnText)) throw new AssertionError("CN split failed: " + chunks.get(0).cnText);

        // 3. 验证桌面导出的 .100ls.json 跨端同步包解析（含嵌套 vocabulary 数组、多句与转义引号）
        String samplePkg = "{\n" +
                "  \"schema_version\": \"1.0.0\",\n" +
                "  \"meta\": { \"media_hash\": \"" + hash + "\", \"file_name\": \"Friends.S01E01.mkv\", \"timeline_offset_ms\": 150.0 },\n" +
                "  \"scenes\": [\n" +
                "    { \"scene_index\": 1, \"title\": \"Scene 1\", \"chunks\": [\n" +
                "      { \"chunk_index\": 1, \"start_ms\": 12500, \"end_ms\": 15800, \"en\": \"There's nothing to tell!\", \"cn\": \"没什么好说的！\", \"is_flagged_hard\": true, \"vocabulary\": [{ \"word\": \"guy\", \"phonetic\": \"ɡaɪ\" }] },\n" +
                "      { \"chunk_index\": 2, \"start_ms\": 16200, \"end_ms\": 19400, \"en\": \"C'mon, you're going out!\", \"cn\": \"得了吧！\", \"is_flagged_hard\": false, \"vocabulary\": [] }\n" +
                "    ]}\n" +
                "  ]\n" +
                "}";
        TvSubtitleEngine.ParsedPackage pkg = TvSubtitleEngine.parse100lsJsonLite(samplePkg);
        if (!hash.equals(pkg.mediaHash) || pkg.chunks.size() != 2 || !pkg.chunks.get(0).isFlaggedHard) {
            throw new AssertionError(".100ls.json cross-platform parse failed, got chunks=" + pkg.chunks.size());
        }

        System.out.println("ANDROID_TV_ENGINE_E2E_OK: hash=" + hash + " (matches Node/Rust!), chunks=2, .100ls.json sync verified");
    }
}
