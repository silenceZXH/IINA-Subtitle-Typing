import AppKit
import AVFoundation
import Foundation
import SQLite3
import UniformTypeIdentifiers
import WebKit

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

// MARK: - 64-bit FNV-1a 媒体指纹（与 Rust / Node / Android / C# 严格一致：8字节长度 + 头64KB + 尾64KB）
func computeFileMediaHash(path: String) throws -> (hash: String, fileSize: UInt64) {
    let url = URL(fileURLWithPath: path)
    let attrs = try FileManager.default.attributesOfItem(atPath: path)
    let fileSize = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
    let fh = try FileHandle(forReadingFrom: url)
    defer { try? fh.close() }

    var hash: UInt64 = 0xcbf29ce484222325
    let prime: UInt64 = 0x100000001b3

    var len = fileSize
    for _ in 0..<8 {
        hash ^= (len & 0xff)
        hash = hash &* prime
        len >>= 8
    }

    let window = 64 * 1024
    let headData = fh.readData(ofLength: min(window, Int(min(fileSize, UInt64(window)))))
    for b in headData {
        hash ^= UInt64(b)
        hash = hash &* prime
    }

    if fileSize > UInt64(window) {
        try fh.seek(toOffset: fileSize - UInt64(window))
        let tailData = fh.readData(ofLength: window)
        for b in tailData {
            hash ^= UInt64(b)
            hash = hash &* prime
        }
    }

    return (String(format: "%016llx", hash), fileSize)
}

func fnv1a64Hex(_ data: Data) -> String {
    var hash: UInt64 = 0xcbf29ce484222325
    let prime: UInt64 = 0x100000001b3
    var len = UInt64(data.count)
    for _ in 0..<8 {
        hash ^= (len & 0xff)
        hash = hash &* prime
        len >>= 8
    }
    for b in data {
        hash ^= UInt64(b)
        hash = hash &* prime
    }
    return String(format: "%016llx", hash)
}

// MARK: - 原生 SQLite 持久化层（4张核心表 + 2个索引）
final class NativeSqliteStore {
    private var db: OpaquePointer?
    private let lock = NSLock()

    init(path: String) throws {
        let dir = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        if sqlite3_open(path, &db) != SQLITE_OK {
            throw NSError(domain: "LS100DB", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法打开 SQLite 数据库"])
        }
        try exec("""
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -16000;
            CREATE TABLE IF NOT EXISTS media_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                media_hash TEXT NOT NULL UNIQUE,
                file_name TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                duration_ms INTEGER NOT NULL,
                timeline_offset_ms REAL DEFAULT 0.0,
                current_stage INTEGER DEFAULT 4,
                last_played_chunk_id INTEGER,
                local_path TEXT,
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
        """)
        try? exec("ALTER TABLE media_records ADD COLUMN local_path TEXT;")
    }

    deinit {
        if let db = db { sqlite3_close(db) }
    }

    func exec(_ sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error"
            sqlite3_free(errMsg)
            throw NSError(domain: "LS100DB", code: 2, userInfo: [NSLocalizedDescriptionKey: msg])
        }
    }

    func getSession(mediaHash: String, sourceTag: String) -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }

        var stmt: OpaquePointer?
        let mSql = "SELECT media_hash, file_name, file_size, duration_ms, timeline_offset_ms, current_stage, last_played_chunk_id, local_path FROM media_records WHERE media_hash = ?1"
        guard sqlite3_prepare_v2(db, mSql, -1, &stmt, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }

        let hash = String(cString: sqlite3_column_text(stmt, 0))
        let fileName = String(cString: sqlite3_column_text(stmt, 1))
        let fileSize = sqlite3_column_int64(stmt, 2)
        let durationMs = sqlite3_column_int64(stmt, 3)
        let offsetMs = sqlite3_column_double(stmt, 4)
        let stage = sqlite3_column_int(stmt, 5)
        let lastChunk: Any = sqlite3_column_type(stmt, 6) == SQLITE_NULL ? NSNull() : sqlite3_column_int64(stmt, 6)
        let localPath: Any = sqlite3_column_type(stmt, 7) == SQLITE_NULL ? NSNull() : String(cString: sqlite3_column_text(stmt, 7))

        var cStmt: OpaquePointer?
        let cSql = """
            SELECT c.id, c.scene_index, c.chunk_index, c.start_time_ms, c.end_time_ms, c.en_text, c.cn_text, c.is_merged,
                   COALESCE(s.play_count,0), COALESCE(s.backspace_count,0), COALESCE(s.is_mastered,0), COALESCE(s.is_flagged_hard,0)
            FROM subtitle_chunks c
            LEFT JOIN sentence_stats s ON s.chunk_id = c.id
            WHERE c.media_hash = ?1 ORDER BY c.chunk_index ASC
        """
        guard sqlite3_prepare_v2(db, cSql, -1, &cStmt, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_finalize(cStmt) }
        sqlite3_bind_text(cStmt, 1, mediaHash, -1, SQLITE_TRANSIENT)

        var vocabByChunk: [Int64: [[String: Any]]] = [:]
        var vStmt: OpaquePointer?
        let vSql = """
            SELECT v.id, v.chunk_id, v.word, v.phonetic, v.definition, v.context_sentence
            FROM vocabulary_notes v
            JOIN subtitle_chunks c ON c.id = v.chunk_id
            WHERE c.media_hash = ?1
            ORDER BY v.id ASC
        """
        if sqlite3_prepare_v2(db, vSql, -1, &vStmt, nil) == SQLITE_OK {
            sqlite3_bind_text(vStmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
            while sqlite3_step(vStmt) == SQLITE_ROW {
                let cid = sqlite3_column_int64(vStmt, 1)
                vocabByChunk[cid, default: []].append([
                    "id": sqlite3_column_int64(vStmt, 0),
                    "chunk_id": cid,
                    "word": String(cString: sqlite3_column_text(vStmt, 2)),
                    "phonetic": sqlite3_column_type(vStmt, 3) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(vStmt, 3)),
                    "definition": sqlite3_column_type(vStmt, 4) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(vStmt, 4)),
                    "context_sentence": sqlite3_column_type(vStmt, 5) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(vStmt, 5)),
                ])
            }
            sqlite3_finalize(vStmt)
        }

        var chunks: [[String: Any]] = []
        while sqlite3_step(cStmt) == SQLITE_ROW {
            let cid = sqlite3_column_int64(cStmt, 0)
            let startMs = sqlite3_column_int64(cStmt, 3)
            let endMs = sqlite3_column_int64(cStmt, 4)
            let cnVal: Any = sqlite3_column_type(cStmt, 6) == SQLITE_NULL ? NSNull() : String(cString: sqlite3_column_text(cStmt, 6))
            chunks.append([
                "id": cid,
                "media_hash": hash,
                "scene_index": sqlite3_column_int(cStmt, 1),
                "chunk_index": sqlite3_column_int(cStmt, 2),
                "start_time_ms": startMs,
                "end_time_ms": endMs,
                "play_start_ms": max(0, startMs - 400),
                "play_end_ms": endMs + 600,
                "en_text": String(cString: sqlite3_column_text(cStmt, 5)),
                "cn_text": cnVal,
                "is_merged": sqlite3_column_int(cStmt, 7) != 0,
                "play_count": sqlite3_column_int(cStmt, 8),
                "backspace_count": sqlite3_column_int(cStmt, 9),
                "is_mastered": sqlite3_column_int(cStmt, 10) != 0,
                "is_flagged_hard": sqlite3_column_int(cStmt, 11) != 0,
                "vocabulary": vocabByChunk[cid] ?? [],
            ])
        }
        if chunks.isEmpty { return nil }

        return [
            "source_tag": sourceTag,
            "mpv_available": false,
            "media": [
                "media_hash": hash,
                "file_name": fileName,
                "file_size": fileSize,
                "duration_ms": durationMs,
                "timeline_offset_ms": offsetMs,
                "current_stage": stage,
                "last_played_chunk_id": lastChunk,
                "local_path": localPath,
                "updated_at": Int64(Date().timeIntervalSince1970),
            ],
            "chunks": chunks,
        ]
    }

    func upsertParsedChunks(mediaHash: String, fileName: String, fileSize: Int64, durationOverrideMs: Int64? = nil, chunks: [[String: Any]]) throws {
        lock.lock()
        defer { lock.unlock() }

        let now = Int64(Date().timeIntervalSince1970)
        let tailMs = (chunks.last?["endTimeMs"] as? NSNumber)?.int64Value ?? 0
        let duration = max(durationOverrideMs ?? 0, tailMs)
        try exec("BEGIN;")
        do {
            var mStmt: OpaquePointer?
            let mSql = """
                INSERT INTO media_records (media_hash, file_name, file_size, duration_ms, created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?5)
                ON CONFLICT(media_hash) DO UPDATE SET file_name = excluded.file_name, duration_ms = MAX(media_records.duration_ms, excluded.duration_ms), updated_at = excluded.updated_at;
            """
            sqlite3_prepare_v2(db, mSql, -1, &mStmt, nil)
            sqlite3_bind_text(mStmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
            sqlite3_bind_text(mStmt, 2, fileName, -1, SQLITE_TRANSIENT)
            sqlite3_bind_int64(mStmt, 3, fileSize)
            sqlite3_bind_int64(mStmt, 4, duration)
            sqlite3_bind_int64(mStmt, 5, now)
            sqlite3_step(mStmt)
            sqlite3_finalize(mStmt)

            var cntStmt: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT COUNT(1) FROM subtitle_chunks WHERE media_hash = ?1", -1, &cntStmt, nil)
            sqlite3_bind_text(cntStmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
            var existing: Int64 = 0
            if sqlite3_step(cntStmt) == SQLITE_ROW { existing = sqlite3_column_int64(cntStmt, 0) }
            sqlite3_finalize(cntStmt)

            if existing == 0 {
                var cStmt: OpaquePointer?
                var sStmt: OpaquePointer?
                var vStmt: OpaquePointer?
                sqlite3_prepare_v2(db, """
                    INSERT INTO subtitle_chunks (media_hash, scene_index, chunk_index, start_time_ms, end_time_ms, en_text, cn_text, is_merged)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                """, -1, &cStmt, nil)
                sqlite3_prepare_v2(db, "INSERT INTO sentence_stats (chunk_id, is_flagged_hard) VALUES (?1, ?2)", -1, &sStmt, nil)
                sqlite3_prepare_v2(db, """
                    INSERT INTO vocabulary_notes (chunk_id, word, phonetic, definition, context_sentence, created_at)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                """, -1, &vStmt, nil)
                defer {
                    sqlite3_finalize(cStmt)
                    sqlite3_finalize(sStmt)
                    sqlite3_finalize(vStmt)
                }

                for c in chunks {
                    let sc = (c["sceneIndex"] as? NSNumber)?.int32Value ?? 1
                    let ci = (c["chunkIndex"] as? NSNumber)?.int32Value ?? 1
                    let st = (c["startTimeMs"] as? NSNumber)?.int64Value ?? 0
                    let et = (c["endTimeMs"] as? NSNumber)?.int64Value ?? 0
                    let en = (c["enText"] as? String) ?? ""
                    let cn = c["cnText"] as? String
                    let merged = ((c["isMerged"] as? Bool) ?? false) ? 1 : 0

                    sqlite3_reset(cStmt)
                    sqlite3_clear_bindings(cStmt)
                    sqlite3_bind_text(cStmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
                    sqlite3_bind_int(cStmt, 2, sc)
                    sqlite3_bind_int(cStmt, 3, ci)
                    sqlite3_bind_int64(cStmt, 4, st)
                    sqlite3_bind_int64(cStmt, 5, et)
                    sqlite3_bind_text(cStmt, 6, en, -1, SQLITE_TRANSIENT)
                    if let cn = cn {
                        sqlite3_bind_text(cStmt, 7, cn, -1, SQLITE_TRANSIENT)
                    } else {
                        sqlite3_bind_null(cStmt, 7)
                    }
                    sqlite3_bind_int(cStmt, 8, Int32(merged))
                    sqlite3_step(cStmt)

                    let rowId = sqlite3_last_insert_rowid(db)
                    let isHard = ((c["isFlaggedHard"] as? Bool) ?? false) ? 1 : 0
                    sqlite3_reset(sStmt)
                    sqlite3_clear_bindings(sStmt)
                    sqlite3_bind_int64(sStmt, 1, rowId)
                    sqlite3_bind_int(sStmt, 2, Int32(isHard))
                    sqlite3_step(sStmt)

                    if let vocabList = c["vocabulary"] as? [[String: Any]] {
                        for v in vocabList {
                            guard let word = v["word"] as? String, !word.isEmpty else { continue }
                            sqlite3_reset(vStmt)
                            sqlite3_clear_bindings(vStmt)
                            sqlite3_bind_int64(vStmt, 1, rowId)
                            sqlite3_bind_text(vStmt, 2, word, -1, SQLITE_TRANSIENT)
                            if let p = v["phonetic"] as? String { sqlite3_bind_text(vStmt, 3, p, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(vStmt, 3) }
                            if let d = v["definition"] as? String { sqlite3_bind_text(vStmt, 4, d, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(vStmt, 4) }
                            sqlite3_bind_text(vStmt, 5, en, -1, SQLITE_TRANSIENT)
                            sqlite3_bind_int64(vStmt, 6, now)
                            sqlite3_step(vStmt)
                        }
                    }
                }
            }
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    func recordPractice(chunkId: Int64, addPlay: Int32, backspaces: Int32, mastered: Bool, forceHard: Bool?) {
        lock.lock()
        defer { lock.unlock() }

        let now = Int64(Date().timeIntervalSince1970)
        var qStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "SELECT play_count, backspace_count, is_mastered, is_flagged_hard FROM sentence_stats WHERE chunk_id = ?1", -1, &qStmt, nil)
        sqlite3_bind_int64(qStmt, 1, chunkId)
        var curPlay: Int32 = 0, curBack: Int32 = 0, curMast: Int32 = 0, curHard: Int32 = 0
        if sqlite3_step(qStmt) == SQLITE_ROW {
            curPlay = sqlite3_column_int(qStmt, 0)
            curBack = sqlite3_column_int(qStmt, 1)
            curMast = sqlite3_column_int(qStmt, 2)
            curHard = sqlite3_column_int(qStmt, 3)
        }
        sqlite3_finalize(qStmt)

        let nextPlay = curPlay + addPlay
        let nextBack = max(curBack, backspaces)
        let nextMast: Int32 = (mastered || curMast == 1) ? 1 : 0
        var nextHard = curHard
        if let f = forceHard {
            nextHard = f ? 1 : 0
        } else if backspaces >= 2 || nextPlay > 3 {
            nextHard = 1
        }

        var uStmt: OpaquePointer?
        sqlite3_prepare_v2(db, """
            INSERT INTO sentence_stats (chunk_id, play_count, backspace_count, is_mastered, is_flagged_hard, last_practiced_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(chunk_id) DO UPDATE SET
                play_count = excluded.play_count,
                backspace_count = excluded.backspace_count,
                is_mastered = excluded.is_mastered,
                is_flagged_hard = excluded.is_flagged_hard,
                last_practiced_at = excluded.last_practiced_at
        """, -1, &uStmt, nil)
        sqlite3_bind_int64(uStmt, 1, chunkId)
        sqlite3_bind_int(uStmt, 2, nextPlay)
        sqlite3_bind_int(uStmt, 3, nextBack)
        sqlite3_bind_int(uStmt, 4, nextMast)
        sqlite3_bind_int(uStmt, 5, nextHard)
        sqlite3_bind_int64(uStmt, 6, now)
        sqlite3_step(uStmt)
        sqlite3_finalize(uStmt)
    }

    func saveProgress(mediaHash: String, stage: Int32, lastChunkId: Int64?, offsetMs: Double) {
        lock.lock()
        defer { lock.unlock() }

        let now = Int64(Date().timeIntervalSince1970)
        var stmt: OpaquePointer?
        sqlite3_prepare_v2(db, """
            UPDATE media_records SET current_stage = ?2, last_played_chunk_id = COALESCE(?3, last_played_chunk_id),
            timeline_offset_ms = ?4, updated_at = ?5 WHERE media_hash = ?1
        """, -1, &stmt, nil)
        sqlite3_bind_text(stmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
        sqlite3_bind_int(stmt, 2, stage)
        if let cid = lastChunkId { sqlite3_bind_int64(stmt, 3, cid) } else { sqlite3_bind_null(stmt, 3) }
        sqlite3_bind_double(stmt, 4, offsetMs)
        sqlite3_bind_int64(stmt, 5, now)
        sqlite3_step(stmt)
        sqlite3_finalize(stmt)
    }

    func addVocab(chunkId: Int64, word: String, phonetic: String?, definition: String?, context: String?) -> Int64 {
        lock.lock()
        defer { lock.unlock() }

        var checkStmt: OpaquePointer?
        var existingId: Int64?
        if sqlite3_prepare_v2(db, "SELECT id FROM vocabulary_notes WHERE chunk_id = ?1 AND LOWER(word) = LOWER(?2) LIMIT 1", -1, &checkStmt, nil) == SQLITE_OK {
            sqlite3_bind_int64(checkStmt, 1, chunkId)
            sqlite3_bind_text(checkStmt, 2, word, -1, SQLITE_TRANSIENT)
            if sqlite3_step(checkStmt) == SQLITE_ROW {
                existingId = sqlite3_column_int64(checkStmt, 0)
            }
        }
        sqlite3_finalize(checkStmt)

        if let eid = existingId {
            var upd: OpaquePointer?
            sqlite3_prepare_v2(db, """
                UPDATE vocabulary_notes
                SET phonetic = COALESCE(?1, phonetic),
                    definition = COALESCE(?2, definition),
                    context_sentence = COALESCE(?3, context_sentence)
                WHERE id = ?4
            """, -1, &upd, nil)
            if let p = phonetic { sqlite3_bind_text(upd, 1, p, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(upd, 1) }
            if let d = definition { sqlite3_bind_text(upd, 2, d, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(upd, 2) }
            if let c = context { sqlite3_bind_text(upd, 3, c, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(upd, 3) }
            sqlite3_bind_int64(upd, 4, eid)
            sqlite3_step(upd)
            sqlite3_finalize(upd)
            return eid
        }

        let now = Int64(Date().timeIntervalSince1970)
        var stmt: OpaquePointer?
        sqlite3_prepare_v2(db, """
            INSERT INTO vocabulary_notes (chunk_id, word, phonetic, definition, context_sentence, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        """, -1, &stmt, nil)
        sqlite3_bind_int64(stmt, 1, chunkId)
        sqlite3_bind_text(stmt, 2, word, -1, SQLITE_TRANSIENT)
        if let p = phonetic { sqlite3_bind_text(stmt, 3, p, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(stmt, 3) }
        if let d = definition { sqlite3_bind_text(stmt, 4, d, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(stmt, 4) }
        if let c = context { sqlite3_bind_text(stmt, 5, c, -1, SQLITE_TRANSIENT) } else { sqlite3_bind_null(stmt, 5) }
        sqlite3_bind_int64(stmt, 6, now)
        sqlite3_step(stmt)
        sqlite3_finalize(stmt)
        return sqlite3_last_insert_rowid(db)
    }

    func deleteVocab(id: Int64?, chunkId: Int64?, word: String?) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        if let vid = id, vid > 0 {
            var stmt: OpaquePointer?
            sqlite3_prepare_v2(db, "DELETE FROM vocabulary_notes WHERE id = ?1", -1, &stmt, nil)
            sqlite3_bind_int64(stmt, 1, vid)
            sqlite3_step(stmt)
            sqlite3_finalize(stmt)
            if sqlite3_changes(db) > 0 { return true }
        }
        if let cid = chunkId, let w = word, !w.isEmpty {
            var stmt: OpaquePointer?
            sqlite3_prepare_v2(db, "DELETE FROM vocabulary_notes WHERE chunk_id = ?1 AND LOWER(word) = LOWER(?2)", -1, &stmt, nil)
            sqlite3_bind_int64(stmt, 1, cid)
            sqlite3_bind_text(stmt, 2, w, -1, SQLITE_TRANSIENT)
            sqlite3_step(stmt)
            sqlite3_finalize(stmt)
            return sqlite3_changes(db) > 0
        }
        return false
    }

    func saveLocalPath(mediaHash: String, path: String) {
        lock.lock()
        defer { lock.unlock() }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "UPDATE media_records SET local_path = ?1 WHERE media_hash = ?2", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, path, -1, SQLITE_TRANSIENT)
            sqlite3_bind_text(stmt, 2, mediaHash, -1, SQLITE_TRANSIENT)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    func listAllVocab() -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        var stmt: OpaquePointer?
        let sql = """
            SELECT v.id, v.chunk_id, c.media_hash, m.file_name, v.word, v.phonetic, v.definition,
                   COALESCE(v.context_sentence, c.en_text), v.created_at
            FROM vocabulary_notes v
            JOIN subtitle_chunks c ON c.id = v.chunk_id
            JOIN media_records m ON m.media_hash = c.media_hash
            ORDER BY v.created_at DESC, v.id DESC
            LIMIT 500
        """
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        var list: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            list.append([
                "id": sqlite3_column_int64(stmt, 0),
                "chunkId": sqlite3_column_int64(stmt, 1),
                "mediaHash": String(cString: sqlite3_column_text(stmt, 2)),
                "fileName": String(cString: sqlite3_column_text(stmt, 3)),
                "word": String(cString: sqlite3_column_text(stmt, 4)),
                "phonetic": sqlite3_column_type(stmt, 5) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(stmt, 5)),
                "definition": sqlite3_column_type(stmt, 6) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(stmt, 6)),
                "contextSentence": sqlite3_column_type(stmt, 7) == SQLITE_NULL ? "" : String(cString: sqlite3_column_text(stmt, 7)),
                "createdAt": sqlite3_column_int64(stmt, 8),
            ])
        }
        return list
    }

    func listRecentSessions() -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        var stmt: OpaquePointer?
        let sql = """
            SELECT m.media_hash, m.file_name, m.current_stage, m.updated_at, m.local_path,
                   (SELECT COUNT(1) FROM subtitle_chunks c WHERE c.media_hash = m.media_hash) AS total_chunks,
                   (SELECT COUNT(1) FROM subtitle_chunks c JOIN sentence_stats s ON s.chunk_id = c.id WHERE c.media_hash = m.media_hash AND s.is_mastered = 1) AS mastered_count,
                   (SELECT COUNT(1) FROM subtitle_chunks c JOIN sentence_stats s ON s.chunk_id = c.id WHERE c.media_hash = m.media_hash AND s.is_flagged_hard = 1) AS weak_count,
                   (SELECT COUNT(1) FROM vocabulary_notes v JOIN subtitle_chunks c ON c.id = v.chunk_id WHERE c.media_hash = m.media_hash) AS vocab_count
            FROM media_records m
            WHERE (SELECT COUNT(1) FROM subtitle_chunks c WHERE c.media_hash = m.media_hash) > 0
            ORDER BY m.updated_at DESC
            LIMIT 30
        """
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        var list: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let localPath: Any = sqlite3_column_type(stmt, 4) == SQLITE_NULL ? NSNull() : String(cString: sqlite3_column_text(stmt, 4))
            list.append([
                "mediaHash": String(cString: sqlite3_column_text(stmt, 0)),
                "fileName": String(cString: sqlite3_column_text(stmt, 1)),
                "currentStage": sqlite3_column_int(stmt, 2),
                "updatedAt": sqlite3_column_int64(stmt, 3),
                "localPath": localPath,
                "totalChunks": sqlite3_column_int(stmt, 5),
                "masteredCount": sqlite3_column_int(stmt, 6),
                "weakCount": sqlite3_column_int(stmt, 7),
                "vocabCount": sqlite3_column_int(stmt, 8),
            ])
        }
        return list
    }

    func deleteSession(mediaHash: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "DELETE FROM media_records WHERE media_hash = ?1", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, mediaHash, -1, SQLITE_TRANSIENT)
            sqlite3_step(stmt)
            let changed = sqlite3_changes(db) > 0
            sqlite3_finalize(stmt)
            return changed
        }
        sqlite3_finalize(stmt)
        return false
    }
}

// MARK: - 自定义本地资源协议 ls100://app/*
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    private let uiRoot: URL

    init(uiRoot: URL) {
        self.uiRoot = uiRoot
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else { return }
        var relPath = url.path
        if relPath.isEmpty || relPath == "/" { relPath = "/index.html" }
        let fileURL = uiRoot.appendingPathComponent(String(relPath.dropFirst()))

        guard let data = try? Data(contentsOf: fileURL) else {
            urlSchemeTask.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist))
            return
        }
        let mime: String
        switch fileURL.pathExtension.lowercased() {
        case "html": mime = "text/html; charset=utf-8"
        case "css": mime = "text/css; charset=utf-8"
        case "js", "mjs": mime = "application/javascript; charset=utf-8"
        case "json": mime = "application/json; charset=utf-8"
        case "svg": mime = "image/svg+xml"
        case "png": mime = "image/png"
        case "ico": mime = "image/x-icon"
        default: mime = "application/octet-stream"
        }
        let resp = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": mime, "Access-Control-Allow-Origin": "*"]
        )!
        urlSchemeTask.didReceive(resp)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

// MARK: - 原生 AVPlayer 视频图层宿主视图（支持 MKV 转封装 MP4 流式播放、DDP5.1 音频与 .spectral 倍速保调）
final class NativePlayerHostView: NSView {
    let player = AVPlayer()
    private let playerLayer = AVPlayerLayer()
    private var boundaryObserver: Any?
    private var periodicObserver: Any?
    private var rangeToken: Int = 0
    var onPlayerEvent: ((String, Double, Double) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedRed: 4/255, green: 6/255, blue: 9/255, alpha: 1).cgColor
        playerLayer.player = player
        playerLayer.videoGravity = .resizeAspect
        layer?.addSublayer(playerLayer)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        playerLayer.frame = bounds
        CATransaction.commit()
    }

    private func clearObservers() {
        if let ob = boundaryObserver {
            player.removeTimeObserver(ob)
            boundaryObserver = nil
        }
        if let ob = periodicObserver {
            player.removeTimeObserver(ob)
            periodicObserver = nil
        }
    }

    func load(path: String) {
        clearObservers()
        let item = AVPlayerItem(url: URL(fileURLWithPath: path))
        item.audioTimePitchAlgorithm = .spectral
        player.replaceCurrentItem(with: item)
    }

    func unload() {
        clearObservers()
        player.pause()
        player.replaceCurrentItem(with: nil)
    }

    func playRange(startMs: Double, rawEndMs: Double? = nil, postRollEndMs: Double? = nil, speed: Double) {
        clearObservers()
        rangeToken += 1
        let token = rangeToken
        let target = CMTime(seconds: max(0, startMs / 1000.0), preferredTimescale: 1000)
        player.currentItem?.audioTimePitchAlgorithm = .spectral
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            guard let self = self, self.rangeToken == token else { return }
            if let postMs = postRollEndMs, postMs > startMs {
                let rawMs = rawEndMs ?? postMs
                var times: [NSValue] = []
                if rawMs > startMs && rawMs < postMs {
                    times.append(NSValue(time: CMTime(seconds: rawMs / 1000.0, preferredTimescale: 1000)))
                }
                times.append(NSValue(time: CMTime(seconds: postMs / 1000.0, preferredTimescale: 1000)))
                self.boundaryObserver = self.player.addBoundaryTimeObserver(forTimes: times, queue: .main) { [weak self] in
                    guard let self = self, self.rangeToken == token else { return }
                    let info = self.currentTimeInfo()
                    if info.currentMs >= postMs - 30 {
                        self.clearObservers()
                        self.player.pause()
                        self.onPlayerEvent?("ended", info.currentMs, info.durationMs)
                    } else if info.currentMs >= rawMs - 30 {
                        self.onPlayerEvent?("post_roll", info.currentMs, info.durationMs)
                    }
                }
                self.periodicObserver = self.player.addPeriodicTimeObserver(
                    forInterval: CMTime(seconds: 0.25, preferredTimescale: 1000),
                    queue: .main
                ) { [weak self] _ in
                    guard let self = self, self.rangeToken == token else { return }
                    let info = self.currentTimeInfo()
                    self.onPlayerEvent?("time", info.currentMs, info.durationMs)
                }
            }
            self.player.rate = Float(max(0.5, min(1.5, speed)))
        }
    }

    func pause() {
        rangeToken += 1
        clearObservers()
        player.pause()
    }

    func setSpeed(_ speed: Double) {
        player.currentItem?.audioTimePitchAlgorithm = .spectral
        if player.rate > 0 {
            player.rate = Float(max(0.5, min(1.5, speed)))
        }
    }

    func currentTimeInfo() -> (currentMs: Double, durationMs: Double) {
        let cur = CMTimeGetSeconds(player.currentTime())
        let dur = player.currentItem.map { CMTimeGetSeconds($0.duration) } ?? 0
        return (
            cur.isFinite ? cur * 1000.0 : 0,
            dur.isFinite ? dur * 1000.0 : 0
        )
    }
}

// MARK: - App 主控制器与 WKScriptMessageHandler 桥接
final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var containerView: NSView!
    var webView: WKWebView!
    var playerHost: NativePlayerHostView!
    let store: NativeSqliteStore
    let uiRoot: URL
    let cacheDir: URL
    let selfTestMkvPath: String?
    private var navLoaded = false

    init(store: NativeSqliteStore, uiRoot: URL, cacheDir: URL, selfTestMkvPath: String?) {
        self.store = store
        self.uiRoot = uiRoot
        self.cacheDir = cacheDir
        self.selfTestMkvPath = selfTestMkvPath
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(BundleSchemeHandler(uiRoot: uiRoot), forURLScheme: "ls100")
        config.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")

        let bridgeJs = """
        (function() {
          window.__LS100_MAC__ = true;
          let seq = 1;
          const pending = new Map();
          window.__ls100Resolve = function(id, ok, payload) {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (ok) entry.resolve(payload);
            else entry.reject(new Error(String(payload)));
          };
          window.__TAURI_INTERNALS__ = {
            invoke: async function(cmd, args) {
              if (cmd === 'load_subtitle_payload') {
                const mod = await import('ls100://app/engine.mjs');
                const cues = mod.parseSubtitleText(args.subtitleRaw, args.extHint || 'srt');
                const chunks = mod.buildDialogueChunks(cues);
                args = Object.assign({}, args, { precomputedChunks: chunks });
              }
              return new Promise((resolve, reject) => {
                const id = seq++;
                pending.set(id, { resolve, reject });
                window.webkit.messageHandlers.ls100.postMessage({ id, cmd, args: args || {} });
              });
            }
          };
        })();
        """
        let userScript = WKUserScript(source: bridgeJs, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        config.userContentController.addUserScript(userScript)
        config.userContentController.add(self, name: "ls100")

        let bounds = NSRect(x: 0, y: 0, width: 1360, height: 860)
        containerView = NSView(frame: bounds)
        containerView.autoresizingMask = [.width, .height]

        webView = WKWebView(frame: bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.uiDelegate = self
        webView.navigationDelegate = self
        containerView.addSubview(webView)

        playerHost = NativePlayerHostView(frame: .zero)
        playerHost.isHidden = true
        playerHost.onPlayerEvent = { [weak self] type, curMs, durMs in
            guard let self = self else { return }
            let js = "window.__ls100PlayerEvent && window.__ls100PlayerEvent({type:'\(type)',currentMs:\(Int(curMs)),durationMs:\(Int(durMs))});"
            self.webView.evaluateJavaScript(js, completionHandler: nil)
        }
        containerView.addSubview(playerHost, positioned: .above, relativeTo: webView)

        window = NSWindow(
            contentRect: bounds,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.appearance = NSAppearance(named: .darkAqua)
        window.title = "100LS Studio — 英语精听与循环跟读工作台"
        window.minSize = NSSize(width: 1024, height: 680)
        window.contentView = containerView
        window.center()

        if selfTestMkvPath == nil {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }

        webView.load(URLRequest(url: URL(string: "ls100://app/index.html")!))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 100LS Studio", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let reqId = (body["id"] as? NSNumber)?.intValue,
              let cmd = body["cmd"] as? String,
              let args = body["args"] as? [String: Any] else { return }

        switch cmd {
        case "open_native_media_dialog":
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = true
            panel.canChooseDirectories = false
            panel.canChooseFiles = true
            panel.message = "选择视频文件（.mkv/.mp4/.mov）、外挂字幕（.srt/.ass/.vtt）或 .100ls.json 同步包"
            if panel.runModal() == .OK {
                replyToJs(id: reqId, ok: true, payload: panel.urls.map(\.path))
            } else {
                replyToJs(id: reqId, ok: true, payload: [String]())
            }

        case "import_native_media":
            let paths = (args["paths"] as? [String]) ?? []
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let result = try self.handleNativeMediaImport(paths: paths)
                    DispatchQueue.main.async { self.replyToJs(id: reqId, ok: true, payload: result) }
                } catch {
                    DispatchQueue.main.async { self.replyToJs(id: reqId, ok: false, payload: error.localizedDescription) }
                }
            }

        case "commit_native_chunks":
            do {
                let hash = (args["mediaHash"] as? String) ?? ""
                let fileName = (args["fileName"] as? String) ?? "Video.mkv"
                let fileSize = (args["fileSize"] as? NSNumber)?.int64Value ?? 0
                let durationMs = (args["durationMs"] as? NSNumber)?.int64Value ?? 0
                let sourceTag = (args["sourceTag"] as? String) ?? "embedded:avhelper"
                let chunks = (args["chunks"] as? [[String: Any]]) ?? []
                let localPath = args["localPath"] as? String
                try store.upsertParsedChunks(mediaHash: hash, fileName: fileName, fileSize: fileSize, durationOverrideMs: durationMs, chunks: chunks)
                if let lp = localPath, !lp.isEmpty {
                    store.saveLocalPath(mediaHash: hash, path: lp)
                }
                if let stage = (args["stage"] as? NSNumber)?.int32Value {
                    let offsetMs = (args["timelineOffsetMs"] as? NSNumber)?.doubleValue ?? 0.0
                    store.saveProgress(mediaHash: hash, stage: stage, lastChunkId: nil, offsetMs: offsetMs)
                }
                guard let session = store.getSession(mediaHash: hash, sourceTag: sourceTag) else {
                    throw NSError(domain: "LS100", code: 10, userInfo: [NSLocalizedDescriptionKey: "保存分幕会话失败"])
                }
                replyToJs(id: reqId, ok: true, payload: session)
            } catch {
                replyToJs(id: reqId, ok: false, payload: error.localizedDescription)
            }

        case "native_player_load":
            let path = (args["path"] as? String) ?? ""
            playerHost.load(path: path)
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_unload":
            playerHost.unload()
            playerHost.isHidden = true
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_layout":
            let x = (args["x"] as? NSNumber)?.doubleValue ?? 0
            let yTop = (args["y"] as? NSNumber)?.doubleValue ?? 0
            let w = (args["width"] as? NSNumber)?.doubleValue ?? 0
            let h = (args["height"] as? NSNumber)?.doubleValue ?? 0
            let visible = (args["visible"] as? Bool) ?? false
            let viewH = Double(containerView.bounds.height)
            let cocoaY = viewH - yTop - h
            playerHost.frame = NSRect(x: x, y: cocoaY, width: max(0, w), height: max(0, h))
            playerHost.isHidden = !visible || w <= 0 || h <= 0
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_play_range":
            let startMs = (args["startMs"] as? NSNumber)?.doubleValue ?? 0
            let rawEndMs = (args["rawEndMs"] as? NSNumber)?.doubleValue
            let postRollEndMs = (args["postRollEndMs"] as? NSNumber)?.doubleValue
            let speed = (args["speed"] as? NSNumber)?.doubleValue ?? 1.0
            playerHost.playRange(startMs: startMs, rawEndMs: rawEndMs, postRollEndMs: postRollEndMs, speed: speed)
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_pause":
            playerHost.pause()
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_set_speed":
            let speed = (args["speed"] as? NSNumber)?.doubleValue ?? 1.0
            playerHost.setSpeed(speed)
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "native_player_time":
            let info = playerHost.currentTimeInfo()
            replyToJs(id: reqId, ok: true, payload: ["currentMs": info.currentMs, "durationMs": info.durationMs])

        case "save_export_file":
            let defaultName = (args["defaultName"] as? String) ?? "export.txt"
            let content = (args["content"] as? String) ?? ""
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            if panel.runModal() == .OK, let dest = panel.url {
                do {
                    try content.write(to: dest, atomically: true, encoding: .utf8)
                    replyToJs(id: reqId, ok: true, payload: ["saved": true, "path": dest.path])
                } catch {
                    replyToJs(id: reqId, ok: false, payload: error.localizedDescription)
                }
            } else {
                replyToJs(id: reqId, ok: true, payload: ["saved": false])
            }

        case "load_subtitle_payload":
            do {
                let fileName = (args["fileName"] as? String) ?? "Untitled.mp4"
                let subRaw = (args["subtitleRaw"] as? String) ?? ""
                let extHint = (args["extHint"] as? String) ?? "srt"
                let fileSize = (args["fileSize"] as? NSNumber)?.int64Value ?? Int64(subRaw.utf8.count)
                let hash = (args["mediaHashOverride"] as? String) ?? fnv1a64Hex(Data("\(fileName):\(subRaw)".utf8))
                if let cached = store.getSession(mediaHash: hash, sourceTag: "sqlite:cache") {
                    replyToJs(id: reqId, ok: true, payload: cached)
                } else {
                    let preChunks = (args["precomputedChunks"] as? [[String: Any]]) ?? []
                    if preChunks.isEmpty {
                        throw NSError(domain: "LS100", code: 3, userInfo: [NSLocalizedDescriptionKey: "未解析出有效对白"])
                    }
                    try store.upsertParsedChunks(mediaHash: hash, fileName: fileName, fileSize: fileSize, chunks: preChunks)
                    guard let fresh = store.getSession(mediaHash: hash, sourceTag: "native:\(extHint)") else {
                        throw NSError(domain: "LS100", code: 3, userInfo: [NSLocalizedDescriptionKey: "未解析出有效对白"])
                    }
                    replyToJs(id: reqId, ok: true, payload: fresh)
                }
            } catch {
                replyToJs(id: reqId, ok: false, payload: error.localizedDescription)
            }

        case "record_chunk_practice":
            let chunkId = (args["chunkId"] as? NSNumber)?.int64Value ?? 0
            let addPlay = (args["addPlay"] as? NSNumber)?.int32Value ?? 0
            let backspaces = (args["backspaces"] as? NSNumber)?.int32Value ?? 0
            let mastered = (args["mastered"] as? Bool) ?? false
            let forceHard = args["forceFlagHard"] as? Bool
            store.recordPractice(chunkId: chunkId, addPlay: addPlay, backspaces: backspaces, mastered: mastered, forceHard: forceHard)
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "save_training_progress":
            let hash = (args["mediaHash"] as? String) ?? ""
            let stage = (args["stage"] as? NSNumber)?.int32Value ?? 4
            let lastId = (args["lastChunkId"] as? NSNumber)?.int64Value
            let offset = (args["timelineOffsetMs"] as? NSNumber)?.doubleValue ?? 0.0
            store.saveProgress(mediaHash: hash, stage: stage, lastChunkId: lastId, offsetMs: offset)
            replyToJs(id: reqId, ok: true, payload: ["ok": true])

        case "add_vocab_note":
            let chunkId = (args["chunkId"] as? NSNumber)?.int64Value ?? 0
            let word = (args["word"] as? String) ?? ""
            let id = store.addVocab(
                chunkId: chunkId,
                word: word,
                phonetic: args["phonetic"] as? String,
                definition: args["definition"] as? String,
                context: args["contextSentence"] as? String
            )
            replyToJs(id: reqId, ok: true, payload: id)

        case "delete_vocab_note":
            let id = (args["id"] as? NSNumber)?.int64Value
            let chunkId = (args["chunkId"] as? NSNumber)?.int64Value
            let word = args["word"] as? String
            let ok = store.deleteVocab(id: id, chunkId: chunkId, word: word)
            replyToJs(id: reqId, ok: true, payload: ["ok": ok])

        case "lookup_word":
            let rawWord = ((args["word"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.global(qos: .userInitiated).async {
                let res = self.lookupWordTranslation(word: rawWord)
                DispatchQueue.main.async { self.replyToJs(id: reqId, ok: true, payload: res) }
            }

        case "list_all_vocab":
            replyToJs(id: reqId, ok: true, payload: store.listAllVocab())

        case "list_recent_sessions":
            replyToJs(id: reqId, ok: true, payload: store.listRecentSessions())

        case "get_session":
            let hash = (args["mediaHash"] as? String) ?? ""
            if let session = store.getSession(mediaHash: hash, sourceTag: "sqlite:history") {
                var playablePath = ""
                if let media = session["media"] as? [String: Any],
                   let lp = media["local_path"] as? String,
                   !lp.isEmpty {
                    let cachedMp4 = cacheDir.appendingPathComponent("\(hash).mp4").path
                    if FileManager.default.fileExists(atPath: cachedMp4) {
                        playablePath = cachedMp4
                    } else if FileManager.default.fileExists(atPath: lp) {
                        let ext = URL(fileURLWithPath: lp).pathExtension.lowercased()
                        if ["mp4", "mov", "m4v", "mp3", "m4a", "wav"].contains(ext) {
                            playablePath = lp
                        }
                    }
                }
                replyToJs(id: reqId, ok: true, payload: ["session": session, "playablePath": playablePath])
            } else {
                replyToJs(id: reqId, ok: false, payload: "未找到该历史会话记录")
            }

        case "delete_session":
            let hash = (args["mediaHash"] as? String) ?? ""
            replyToJs(id: reqId, ok: true, payload: ["ok": store.deleteSession(mediaHash: hash)])

        default:
            replyToJs(id: reqId, ok: true, payload: ["ok": true])
        }
    }

    private func lookupWordTranslation(word: String) -> [String: Any] {
        guard !word.isEmpty,
              let q = word.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else {
            return ["word": word, "phonetic": "", "definition": ""]
        }

        var phonetic = ""
        var definition = ""
        let group = DispatchGroup()

        // 1. 查询有道简明英汉释义
        if let ydUrl = URL(string: "https://dict.youdao.com/suggest?num=1&doctype=json&q=\(q)") {
            group.enter()
            var req = URLRequest(url: ydUrl, timeoutInterval: 2.5)
            req.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
            URLSession.shared.dataTask(with: req) { data, _, _ in
                defer { group.leave() }
                guard let data = data,
                      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let d = root["data"] as? [String: Any],
                      let entries = d["entries"] as? [[String: Any]],
                      let first = entries.first,
                      let explain = first["explain"] as? String else { return }
                definition = explain.trimmingCharacters(in: .whitespacesAndNewlines)
            }.resume()
        }

        // 2. 查询 IPA 国际音标
        if let ipaUrl = URL(string: "https://api.dictionaryapi.dev/api/v2/entries/en/\(q)") {
            group.enter()
            let req = URLRequest(url: ipaUrl, timeoutInterval: 2.5)
            URLSession.shared.dataTask(with: req) { data, _, _ in
                defer { group.leave() }
                guard let data = data,
                      let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]],
                      let first = arr.first else { return }
                if let p = first["phonetic"] as? String, !p.isEmpty {
                    phonetic = p.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                } else if let phonetics = first["phonetics"] as? [[String: Any]] {
                    for item in phonetics {
                        if let t = item["text"] as? String, !t.isEmpty {
                            phonetic = t.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                            break
                        }
                    }
                }
            }.resume()
        }

        _ = group.wait(timeout: .now() + 3.0)
        return ["word": word, "phonetic": phonetic, "definition": definition]
    }

    private func findAvHelperBinary() -> String? {
        if let macOSDir = Bundle.main.executableURL?.deletingLastPathComponent() {
            let bundled = macOSDir.appendingPathComponent("ls100-avhelper").path
            if FileManager.default.isExecutableFile(atPath: bundled) { return bundled }
        }
        let devHelper = "/tmp/ls100-avhelper"
        if FileManager.default.isExecutableFile(atPath: devHelper) { return devHelper }
        return nil
    }

    private func readTextFileAutoEncoding(path: String) -> String? {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)), !data.isEmpty else { return nil }
        if let utf8 = String(data: data, encoding: .utf8) { return utf8 }
        if let utf16 = String(data: data, encoding: .utf16) { return utf16 }
        if let utf16le = String(data: data, encoding: .utf16LittleEndian) { return utf16le }
        if let utf16be = String(data: data, encoding: .utf16BigEndian) { return utf16be }
        let gbEnc = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)))
        if let gb = String(data: data, encoding: gbEnc) { return gb }
        return String(data: data, encoding: .isoLatin1)
    }

    private func handleNativeMediaImport(paths: [String]) throws -> [String: Any] {
        var videoPath: String?
        var subPath: String?
        var pkgPath: String?
        for p in paths {
            let lower = p.lowercased()
            let ext = URL(fileURLWithPath: p).pathExtension.lowercased()
            if lower.hasSuffix(".100ls.json") || ext == "json" {
                pkgPath = p
            } else if ["mp4", "mkv", "mov", "webm", "m4v", "avi", "ts", "mp3", "m4a", "wav"].contains(ext) {
                videoPath = p
            } else if ["srt", "ass", "ssa", "vtt"].contains(ext) {
                subPath = p
            }
        }

        if let pPath = pkgPath {
            guard let rawJson = readTextFileAutoEncoding(path: pPath) else {
                throw NSError(domain: "LS100", code: 19, userInfo: [NSLocalizedDescriptionKey: "无法读取 .100ls.json 文件"])
            }
            return [
                "needsPackageImport": true,
                "packageJson": rawJson,
                "fileName": URL(fileURLWithPath: pPath).lastPathComponent,
            ]
        }

        if videoPath == nil, let sPath = subPath {
            guard let rawSub = readTextFileAutoEncoding(path: sPath), !rawSub.isEmpty else {
                throw NSError(domain: "LS100", code: 23, userInfo: [NSLocalizedDescriptionKey: "无法读取字幕文件内容（请确认编码为 UTF-8/UTF-16/GBK）"])
            }
            let fileName = URL(fileURLWithPath: sPath).lastPathComponent
            let subExt = URL(fileURLWithPath: sPath).pathExtension.lowercased()
            let fileSize = Int64(rawSub.utf8.count)
            let mediaHash = fnv1a64Hex(Data("\(fileName):\(rawSub)".utf8))
            if let cachedSession = store.getSession(mediaHash: mediaHash, sourceTag: "sqlite:cache") {
                return [
                    "session": cachedSession,
                    "playablePath": "",
                    "fileName": fileName,
                ]
            }
            return [
                "needsSubtitleOnly": true,
                "embeddedTsv": "",
                "externalSubRaw": rawSub,
                "externalExt": subExt,
                "mediaHash": mediaHash,
                "fileName": fileName,
                "fileSize": fileSize,
                "durationMs": 0,
                "playablePath": "",
                "sourceTag": "external:\(subExt)",
            ]
        }

        guard let vPath = videoPath else {
            throw NSError(domain: "LS100", code: 20, userInfo: [NSLocalizedDescriptionKey: "未选中支持的视频、字幕或 .100ls.json 文件"])
        }

        let (mediaHash, fileSize) = try computeFileMediaHash(path: vPath)
        store.saveLocalPath(mediaHash: mediaHash, path: vPath)
        let fileName = URL(fileURLWithPath: vPath).lastPathComponent
        let vExt = URL(fileURLWithPath: vPath).pathExtension.lowercased()

        // 若是 MKV/WebM/AVI 等非 AVFoundation 原生容器，或无外挂字幕需要抽取内嵌轨，则调用 ls100-avhelper
        try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        let cachedMp4 = cacheDir.appendingPathComponent("\(mediaHash).mp4").path
        let cachedTsv = cacheDir.appendingPathComponent("\(mediaHash).tsv").path

        let needsRemux = !["mp4", "mov", "m4v", "mp3", "m4a", "wav"].contains(vExt)
        var playablePath = vPath
        var durationMs: Int64 = 0

        if needsRemux {
            playablePath = cachedMp4
        }

        let needRunHelper = (needsRemux && !FileManager.default.fileExists(atPath: cachedMp4)) ||
                            (subPath == nil && !FileManager.default.fileExists(atPath: cachedTsv))

        if needRunHelper {
            guard let helper = findAvHelperBinary() else {
                throw NSError(domain: "LS100", code: 21, userInfo: [NSLocalizedDescriptionKey: "缺少媒体解析助手 ls100-avhelper"])
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: helper)
            let outMp4Arg = (needsRemux && !FileManager.default.fileExists(atPath: cachedMp4)) ? cachedMp4 : "NONE"
            proc.arguments = [vPath, outMp4Arg, cachedTsv]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe
            try proc.run()
            proc.waitUntilExit()
            let outStr = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            if proc.terminationStatus != 0 {
                throw NSError(domain: "LS100", code: 22, userInfo: [NSLocalizedDescriptionKey: "媒体解封装失败: \(outStr)"])
            }
            if let range = outStr.range(of: #"duration_ms=(\d+)"#, options: .regularExpression) {
                let numStr = outStr[range].replacingOccurrences(of: "duration_ms=", with: "")
                durationMs = Int64(numStr) ?? 0
            }
        }

        if let cachedSession = store.getSession(mediaHash: mediaHash, sourceTag: "sqlite:cache") {
            return [
                "session": cachedSession,
                "playablePath": playablePath,
                "fileName": fileName,
            ]
        }

        // 若用户未显式选字幕，先探测同目录同名外挂字幕
        if subPath == nil {
            let baseNoExt = (vPath as NSString).deletingPathExtension
            for ext in ["srt", "ass", "ssa", "vtt"] {
                let cand = "\(baseNoExt).\(ext)"
                if FileManager.default.fileExists(atPath: cand) {
                    subPath = cand
                    break
                }
            }
        }

        if let sPath = subPath, let rawSub = readTextFileAutoEncoding(path: sPath), !rawSub.isEmpty {
            let subExt = URL(fileURLWithPath: sPath).pathExtension.lowercased()
            return [
                "needsSubtitleOnly": true,
                "embeddedTsv": "",
                "externalSubRaw": rawSub,
                "externalExt": subExt,
                "mediaHash": mediaHash,
                "fileName": fileName,
                "fileSize": fileSize,
                "durationMs": durationMs,
                "playablePath": playablePath,
                "localPath": vPath,
                "sourceTag": "external:\(subExt)",
            ]
        }

        let tsvRaw = readTextFileAutoEncoding(path: cachedTsv) ?? ""
        return [
            "needsSubtitleOnly": true,
            "embeddedTsv": tsvRaw,
            "mediaHash": mediaHash,
            "fileName": fileName,
            "fileSize": fileSize,
            "durationMs": durationMs,
            "playablePath": playablePath,
            "localPath": vPath,
            "sourceTag": "embedded:avhelper",
        ]
    }

    private func replyToJs(id: Int, ok: Bool, payload: Any) {
        let jsonStr: String
        if JSONSerialization.isValidJSONObject(payload),
           let data = try? JSONSerialization.data(withJSONObject: payload),
           let s = String(data: data, encoding: .utf8) {
            jsonStr = s
        } else if let n = payload as? NSNumber {
            jsonStr = n.stringValue
        } else {
            let escaped = "\(payload)".replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
            jsonStr = "\"\(escaped)\""
        }
        webView.evaluateJavaScript("window.__ls100Resolve(\(id), \(ok ? "true" : "false"), \(jsonStr));", completionHandler: nil)
    }

    // MARK: - 真实 WKWebView + MKV 端到端验收 (--self-test-mkv <path>)
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !navLoaded, let mkvPath = selfTestMkvPath else { return }
        navLoaded = true

        let escaped = mkvPath.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            webView.evaluateJavaScript("window.__ls100Debug.importNativePaths([\"\(escaped)\"]); true;") { _, err in
                if let err = err {
                    fputs("E2E_JS_CALL_ERR: \(err)\n", stderr)
                    exit(1)
                }
            }
            // 轮询等待 MKV 转封装 + 字幕抽取 + AVPlayer 真正推进播放时间
            var ticks = 0
            Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { timer in
                ticks += 1
                if ticks > 90 {
                    timer.invalidate()
                    fputs("E2E_TIMEOUT: MKV import or playback did not complete\n", stderr)
                    exit(1)
                }
                webView.evaluateJavaScript("JSON.stringify(window.__ls100Debug.getState())") { val, _ in
                    guard let s = val as? String,
                          let data = s.data(using: .utf8),
                          let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
                    let cnt = (dict["chunkCount"] as? Int) ?? 0
                    let active = (dict["nativeVideoActive"] as? Bool) ?? false
                    let timeInfo = self.playerHost.currentTimeInfo()
                    if cnt > 0 && active && timeInfo.durationMs > 0 {
                        timer.invalidate()
                        print("MACOS_MKV_E2E_OK: file=\(dict["fileName"] ?? "") hash=\(dict["mediaHash"] ?? "") chunks=\(cnt) duration_ms=\(Int(timeInfo.durationMs)) current_ms=\(Int(timeInfo.currentMs))")
                        exit(0)
                    }
                }
            }
        }
    }
}

// MARK: - Main Entry
let args = CommandLine.arguments
var mkvTestPath: String? = nil
if let idx = args.firstIndex(of: "--self-test-mkv"), idx + 1 < args.count {
    mkvTestPath = args[idx + 1]
}
let isSelfTest = args.contains("--self-test") || mkvTestPath != nil

let dbPath: String
let cacheDir: URL
if let idx = args.firstIndex(of: "--db"), idx + 1 < args.count {
    dbPath = args[idx + 1]
    cacheDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("100ls_test_cache")
} else if isSelfTest {
    dbPath = NSTemporaryDirectory() + "100ls_selftest_\(ProcessInfo.processInfo.processIdentifier).sqlite3"
    cacheDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("100ls_selftest_cache")
} else {
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
    dbPath = appSupport.appendingPathComponent("100LS/100ls_local.sqlite3").path
    cacheDir = appSupport.appendingPathComponent("100LS/cache")
}

let bundleRes = Bundle.main.resourceURL?.appendingPathComponent("ui")
let fallbackUi = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("desktop/ui")
let uiDir = (bundleRes != nil && FileManager.default.fileExists(atPath: bundleRes!.appendingPathComponent("index.html").path))
    ? bundleRes!
    : fallbackUi

let store = try! NativeSqliteStore(path: dbPath)

if args.contains("--self-test") && mkvTestPath == nil {
    let requiredFiles = ["index.html", "styles.css", "app.js", "engine.mjs"]
    for f in requiredFiles {
        let p = uiDir.appendingPathComponent(f).path
        guard FileManager.default.fileExists(atPath: p) else {
            fputs("SELF_TEST_FAIL: missing bundled UI resource \(p)\n", stderr)
            exit(1)
        }
    }
    print("MACOS_NATIVE_BUNDLE_OK: UI resources verified")
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(isSelfTest ? .prohibited : .regular)
let delegate = AppDelegate(store: store, uiRoot: uiDir, cacheDir: cacheDir, selfTestMkvPath: mkvTestPath)
app.delegate = delegate
app.run()
