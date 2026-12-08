package com.aaron.ls100.tv;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import java.util.ArrayList;
import java.util.List;

public final class Ls100TvDb extends SQLiteOpenHelper {
    private static final String DB_NAME = "100ls_tv.sqlite3";
    private static final int DB_VER = 1;

    public static final class ChunkItem {
        public long id;
        public int sceneIndex;
        public int chunkIndex;
        public long startMs;
        public long endMs;
        public String enText;
        public String cnText;
        public boolean isMerged;
        public int playCount;
        public boolean isFlaggedHard;

        public long playStartMs() { return Math.max(0L, startMs - 400L); }
        public long playEndMs() { return endMs + 600L; }
    }

    public Ls100TvDb(Context ctx) {
        super(ctx, DB_NAME, null, DB_VER);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS media_records (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "media_hash TEXT NOT NULL UNIQUE," +
                "file_name TEXT NOT NULL," +
                "file_size INTEGER NOT NULL," +
                "duration_ms INTEGER NOT NULL," +
                "timeline_offset_ms REAL DEFAULT 0.0," +
                "last_played_chunk_id INTEGER," +
                "created_at INTEGER NOT NULL," +
                "updated_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS subtitle_chunks (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "media_hash TEXT NOT NULL," +
                "scene_index INTEGER NOT NULL," +
                "chunk_index INTEGER NOT NULL," +
                "start_time_ms INTEGER NOT NULL," +
                "end_time_ms INTEGER NOT NULL," +
                "en_text TEXT NOT NULL," +
                "cn_text TEXT," +
                "is_merged INTEGER DEFAULT 0," +
                "FOREIGN KEY(media_hash) REFERENCES media_records(media_hash) ON DELETE CASCADE)");

        db.execSQL("CREATE TABLE IF NOT EXISTS sentence_stats (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "chunk_id INTEGER NOT NULL UNIQUE," +
                "play_count INTEGER DEFAULT 0," +
                "backspace_count INTEGER DEFAULT 0," +
                "is_mastered INTEGER DEFAULT 0," +
                "is_flagged_hard INTEGER DEFAULT 0," +
                "last_practiced_at INTEGER," +
                "FOREIGN KEY(chunk_id) REFERENCES subtitle_chunks(id) ON DELETE CASCADE)");

        db.execSQL("CREATE TABLE IF NOT EXISTS vocabulary_notes (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "chunk_id INTEGER NOT NULL," +
                "word TEXT NOT NULL," +
                "phonetic TEXT," +
                "definition TEXT," +
                "context_sentence TEXT," +
                "created_at INTEGER NOT NULL," +
                "FOREIGN KEY(chunk_id) REFERENCES subtitle_chunks(id) ON DELETE CASCADE)");

        db.execSQL("CREATE INDEX IF NOT EXISTS idx_chunks_media ON subtitle_chunks(media_hash, scene_index)");
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_stats_weak ON sentence_stats(is_flagged_hard, is_mastered)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {}

    public synchronized List<ChunkItem> upsertSession(
            String mediaHash, String fileName, long fileSize, double offsetMs, List<TvSubtitleEngine.DraftChunk> drafts) {
        SQLiteDatabase db = getWritableDatabase();
        long now = System.currentTimeMillis() / 1000L;
        long durationMs = drafts.isEmpty() ? 0L : drafts.get(drafts.size() - 1).endMs;

        db.beginTransaction();
        try {
            ContentValues mv = new ContentValues();
            mv.put("media_hash", mediaHash);
            mv.put("file_name", fileName);
            mv.put("file_size", fileSize);
            mv.put("duration_ms", durationMs);
            mv.put("timeline_offset_ms", offsetMs);
            mv.put("created_at", now);
            mv.put("updated_at", now);
            db.insertWithOnConflict("media_records", null, mv, SQLiteDatabase.CONFLICT_IGNORE);

            Cursor cnt = db.rawQuery("SELECT COUNT(1) FROM subtitle_chunks WHERE media_hash = ?", new String[]{mediaHash});
            int existing = 0;
            if (cnt.moveToFirst()) existing = cnt.getInt(0);
            cnt.close();

            if (existing == 0) {
                for (TvSubtitleEngine.DraftChunk d : drafts) {
                    ContentValues cv = new ContentValues();
                    cv.put("media_hash", mediaHash);
                    cv.put("scene_index", d.sceneIndex);
                    cv.put("chunk_index", d.chunkIndex);
                    cv.put("start_time_ms", d.startMs);
                    cv.put("end_time_ms", d.endMs);
                    cv.put("en_text", d.enText);
                    if (d.cnText != null) cv.put("cn_text", d.cnText);
                    cv.put("is_merged", d.isMerged ? 1 : 0);
                    long cid = db.insert("subtitle_chunks", null, cv);

                    ContentValues sv = new ContentValues();
                    sv.put("chunk_id", cid);
                    sv.put("play_count", 0);
                    sv.put("backspace_count", 0);
                    sv.put("is_mastered", 0);
                    sv.put("is_flagged_hard", d.isFlaggedHard ? 1 : 0);
                    db.insert("sentence_stats", null, sv);
                }
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return loadChunks(mediaHash);
    }

    public synchronized List<ChunkItem> loadChunks(String mediaHash) {
        SQLiteDatabase db = getReadableDatabase();
        List<ChunkItem> out = new ArrayList<>();
        Cursor c = db.rawQuery(
                "SELECT c.id, c.scene_index, c.chunk_index, c.start_time_ms, c.end_time_ms, c.en_text, c.cn_text, c.is_merged, " +
                "COALESCE(s.play_count,0), COALESCE(s.is_flagged_hard,0) " +
                "FROM subtitle_chunks c LEFT JOIN sentence_stats s ON s.chunk_id = c.id " +
                "WHERE c.media_hash = ? ORDER BY c.chunk_index ASC",
                new String[]{mediaHash});
        while (c.moveToNext()) {
            ChunkItem it = new ChunkItem();
            it.id = c.getLong(0);
            it.sceneIndex = c.getInt(1);
            it.chunkIndex = c.getInt(2);
            it.startMs = c.getLong(3);
            it.endMs = c.getLong(4);
            it.enText = c.getString(5);
            it.cnText = c.isNull(6) ? null : c.getString(6);
            it.isMerged = c.getInt(7) != 0;
            it.playCount = c.getInt(8);
            it.isFlaggedHard = c.getInt(9) != 0;
            out.add(it);
        }
        c.close();
        return out;
    }

    public synchronized void incrementPlayCount(long chunkId) {
        SQLiteDatabase db = getWritableDatabase();
        long now = System.currentTimeMillis() / 1000L;
        db.execSQL("UPDATE sentence_stats SET play_count = play_count + 1, " +
                "is_flagged_hard = CASE WHEN play_count + 1 > 3 THEN 1 ELSE is_flagged_hard END, " +
                "last_practiced_at = ? WHERE chunk_id = ?", new Object[]{now, chunkId});
    }

    public synchronized boolean toggleWeakFlag(long chunkId) {
        SQLiteDatabase db = getWritableDatabase();
        Cursor c = db.rawQuery("SELECT is_flagged_hard FROM sentence_stats WHERE chunk_id = ?", new String[]{String.valueOf(chunkId)});
        int cur = 0;
        if (c.moveToFirst()) cur = c.getInt(0);
        c.close();
        int next = cur != 0 ? 0 : 1;
        db.execSQL("UPDATE sentence_stats SET is_flagged_hard = ? WHERE chunk_id = ?", new Object[]{next, chunkId});
        return next == 1;
    }
}
