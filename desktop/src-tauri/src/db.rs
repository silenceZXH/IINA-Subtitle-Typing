use crate::chunker::DialogueChunk;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaRecord {
    pub media_hash: String,
    pub file_name: String,
    pub file_size: i64,
    pub duration_ms: i64,
    pub timeline_offset_ms: f64,
    pub current_stage: i32,
    pub last_played_chunk_id: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabItem {
    pub id: i64,
    pub chunk_id: i64,
    pub word: String,
    pub phonetic: Option<String>,
    pub definition: Option<String>,
    pub context_sentence: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HydratedChunk {
    pub id: i64,
    pub media_hash: String,
    pub scene_index: i32,
    pub chunk_index: i32,
    pub start_time_ms: i64,
    pub end_time_ms: i64,
    pub play_start_ms: i64,
    pub play_end_ms: i64,
    pub en_text: String,
    pub cn_text: Option<String>,
    pub is_merged: bool,
    pub play_count: i32,
    pub backspace_count: i32,
    pub is_mastered: bool,
    pub is_flagged_hard: bool,
    pub vocabulary: Vec<VocabItem>,
}

fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub struct LocalStore {
    conn: Connection,
}

impl LocalStore {
    pub fn open(db_path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(db_path)?;
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;")?;
        let store = Self { conn };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> rusqlite::Result<()> {
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS media_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                media_hash TEXT NOT NULL UNIQUE,
                file_name TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                duration_ms INTEGER NOT NULL,
                timeline_offset_ms REAL DEFAULT 0.0,
                current_stage INTEGER DEFAULT 4,
                last_played_chunk_id INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS subtitle_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                media_hash TEXT NOT NULL,
                scene_index INTEGER NOT NULL,
                chunk_index INTEGER NOT NULL,
                start_time_ms INTEGER NOT NULL,
                end_time_ms INTEGER NOT NULL,
                en_text TEXT NOT NULL,
                cn_text TEXT,
                is_merged INTEGER DEFAULT 0,
                FOREIGN KEY(media_hash) REFERENCES media_records(media_hash) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS sentence_stats (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chunk_id INTEGER NOT NULL UNIQUE,
                play_count INTEGER DEFAULT 0,
                backspace_count INTEGER DEFAULT 0,
                is_mastered INTEGER DEFAULT 0,
                is_flagged_hard INTEGER DEFAULT 0,
                last_practiced_at INTEGER,
                FOREIGN KEY(chunk_id) REFERENCES subtitle_chunks(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS vocabulary_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chunk_id INTEGER NOT NULL,
                word TEXT NOT NULL,
                phonetic TEXT,
                definition TEXT,
                context_sentence TEXT,
                created_at INTEGER NOT NULL,
                FOREIGN KEY(chunk_id) REFERENCES subtitle_chunks(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_chunks_media ON subtitle_chunks(media_hash, scene_index);
            CREATE INDEX IF NOT EXISTS idx_stats_weak ON sentence_stats(is_flagged_hard, is_mastered);
            "#,
        )
    }

    pub fn get_media(&self, media_hash: &str) -> rusqlite::Result<Option<MediaRecord>> {
        self.conn
            .query_row(
                "SELECT media_hash, file_name, file_size, duration_ms, timeline_offset_ms, current_stage, last_played_chunk_id, updated_at
                 FROM media_records WHERE media_hash = ?1",
                params![media_hash],
                |row| {
                    Ok(MediaRecord {
                        media_hash: row.get(0)?,
                        file_name: row.get(1)?,
                        file_size: row.get(2)?,
                        duration_ms: row.get(3)?,
                        timeline_offset_ms: row.get(4)?,
                        current_stage: row.get(5)?,
                        last_played_chunk_id: row.get(6)?,
                        updated_at: row.get(7)?,
                    })
                },
            )
            .optional()
    }

    pub fn upsert_media_and_chunks(
        &mut self,
        media_hash: &str,
        file_name: &str,
        file_size: i64,
        duration_ms: i64,
        chunks: &[DialogueChunk],
    ) -> rusqlite::Result<()> {
        let now = now_ts();
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO media_records (media_hash, file_name, file_size, duration_ms, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(media_hash) DO UPDATE SET file_name = excluded.file_name, updated_at = excluded.updated_at",
            params![media_hash, file_name, file_size, duration_ms, now],
        )?;

        let existing_count: i64 = tx.query_row(
            "SELECT COUNT(1) FROM subtitle_chunks WHERE media_hash = ?1",
            params![media_hash],
            |r| r.get(0),
        )?;

        if existing_count == 0 {
            for c in chunks {
                tx.execute(
                    "INSERT INTO subtitle_chunks (media_hash, scene_index, chunk_index, start_time_ms, end_time_ms, en_text, cn_text, is_merged)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        media_hash,
                        c.scene_index,
                        c.chunk_index,
                        c.start_time_ms,
                        c.end_time_ms,
                        c.en_text,
                        c.cn_text,
                        if c.is_merged { 1 } else { 0 }
                    ],
                )?;
                let chunk_id = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO sentence_stats (chunk_id, play_count, backspace_count, is_mastered, is_flagged_hard)
                     VALUES (?1, 0, 0, 0, 0)",
                    params![chunk_id],
                )?;
            }
        }
        tx.commit()
    }

    pub fn list_chunks(&self, media_hash: &str) -> rusqlite::Result<Vec<HydratedChunk>> {
        let mut stmt = self.conn.prepare(
            "SELECT c.id, c.media_hash, c.scene_index, c.chunk_index, c.start_time_ms, c.end_time_ms,
                    c.en_text, c.cn_text, c.is_merged,
                    COALESCE(s.play_count, 0), COALESCE(s.backspace_count, 0),
                    COALESCE(s.is_mastered, 0), COALESCE(s.is_flagged_hard, 0)
             FROM subtitle_chunks c
             LEFT JOIN sentence_stats s ON s.chunk_id = c.id
             WHERE c.media_hash = ?1
             ORDER BY c.chunk_index ASC",
        )?;

        let rows = stmt
            .query_map(params![media_hash], |row| {
                let start_ms: i64 = row.get(4)?;
                let end_ms: i64 = row.get(5)?;
                Ok(HydratedChunk {
                    id: row.get(0)?,
                    media_hash: row.get(1)?,
                    scene_index: row.get(2)?,
                    chunk_index: row.get(3)?,
                    start_time_ms: start_ms,
                    end_time_ms: end_ms,
                    play_start_ms: (start_ms - 400).max(0),
                    play_end_ms: end_ms + 600,
                    en_text: row.get(6)?,
                    cn_text: row.get(7)?,
                    is_merged: row.get::<_, i32>(8)? != 0,
                    play_count: row.get(9)?,
                    backspace_count: row.get(10)?,
                    is_mastered: row.get::<_, i32>(11)? != 0,
                    is_flagged_hard: row.get::<_, i32>(12)? != 0,
                    vocabulary: Vec::new(),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut hydrated = rows;
        for chunk in &mut hydrated {
            let mut v_stmt = self.conn.prepare(
                "SELECT id, chunk_id, word, phonetic, definition, context_sentence
                 FROM vocabulary_notes WHERE chunk_id = ?1 ORDER BY id ASC",
            )?;
            chunk.vocabulary = v_stmt
                .query_map(params![chunk.id], |r| {
                    Ok(VocabItem {
                        id: r.get(0)?,
                        chunk_id: r.get(1)?,
                        word: r.get(2)?,
                        phonetic: r.get(3)?,
                        definition: r.get(4)?,
                        context_sentence: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        }
        Ok(hydrated)
    }

    pub fn update_chunk_practice(
        &self,
        chunk_id: i64,
        add_play: i32,
        backspaces: i32,
        mastered: bool,
        force_flag_hard: Option<bool>,
    ) -> rusqlite::Result<()> {
        let now = now_ts();
        // 规则：单句 Backspace >= 2 次或手动重复播放 > 3 次自动打入薄弱句集训营
        self.conn.execute(
            "INSERT INTO sentence_stats (chunk_id, play_count, backspace_count, is_mastered, is_flagged_hard, last_practiced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(chunk_id) DO UPDATE SET
                play_count = sentence_stats.play_count + ?2,
                backspace_count = MAX(sentence_stats.backspace_count, ?3),
                is_mastered = CASE WHEN ?4 = 1 THEN 1 ELSE sentence_stats.is_mastered END,
                is_flagged_hard = CASE
                    WHEN ?7 IS NOT NULL THEN ?5
                    WHEN ?3 >= 2 OR (sentence_stats.play_count + ?2) > 3 THEN 1
                    ELSE sentence_stats.is_flagged_hard
                END,
                last_practiced_at = ?6",
            params![
                chunk_id,
                add_play,
                backspaces,
                if mastered { 1 } else { 0 },
                if force_flag_hard.unwrap_or(backspaces >= 2) { 1 } else { 0 },
                now,
                force_flag_hard.map(|b| if b { 1 } else { 0 })
            ],
        )?;
        Ok(())
    }

    pub fn update_training_progress(
        &self,
        media_hash: &str,
        stage: i32,
        last_chunk_id: Option<i64>,
        timeline_offset_ms: f64,
    ) -> rusqlite::Result<()> {
        self.conn.execute(
            "UPDATE media_records
             SET current_stage = ?2, last_played_chunk_id = COALESCE(?3, last_played_chunk_id),
                 timeline_offset_ms = ?4, updated_at = ?5
             WHERE media_hash = ?1",
            params![media_hash, stage, last_chunk_id, timeline_offset_ms, now_ts()],
        )?;
        Ok(())
    }

    pub fn add_vocabulary(
        &self,
        chunk_id: i64,
        word: &str,
        phonetic: Option<&str>,
        definition: Option<&str>,
        context_sentence: Option<&str>,
    ) -> rusqlite::Result<i64> {
        self.conn.execute(
            "INSERT INTO vocabulary_notes (chunk_id, word, phonetic, definition, context_sentence, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![chunk_id, word, phonetic, definition, context_sentence, now_ts()],
        )?;
        Ok(self.conn.last_insert_rowid())
    }
}
