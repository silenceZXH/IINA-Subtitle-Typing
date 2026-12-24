import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  fnv1a64Hex,
  computeStringHash,
  parseSubtitleText,
  buildDialogueChunks,
  build100lsJson,
  buildAnkiCsv,
  buildMarkdownNotes,
} from "./ui/engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "ui");
const CORE_DIR = path.join(__dirname, "core");

export function createSqliteStore(dbFilePath) {
  fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
  const db = new DatabaseSync(dbFilePath);
  db.exec(`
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
  `);

  return {
    db,
    close() {
      db.close();
    },
    getSession(mediaHash) {
      const mRow = db
        .prepare(
          `SELECT media_hash, file_name, file_size, duration_ms, timeline_offset_ms, current_stage, last_played_chunk_id, updated_at
           FROM media_records WHERE media_hash = ?`
        )
        .get(mediaHash);
      if (!mRow) return null;

      const cRows = db
        .prepare(
          `SELECT c.id, c.media_hash, c.scene_index, c.chunk_index, c.start_time_ms, c.end_time_ms,
                  c.en_text, c.cn_text, c.is_merged,
                  COALESCE(s.play_count, 0) AS play_count,
                  COALESCE(s.backspace_count, 0) AS backspace_count,
                  COALESCE(s.is_mastered, 0) AS is_mastered,
                  COALESCE(s.is_flagged_hard, 0) AS is_flagged_hard
           FROM subtitle_chunks c
           LEFT JOIN sentence_stats s ON s.chunk_id = c.id
           WHERE c.media_hash = ?
           ORDER BY c.chunk_index ASC`
        )
        .all(mediaHash);

      const vRows = db
        .prepare(
          `SELECT v.id, v.chunk_id, v.word, v.phonetic, v.definition, v.context_sentence
           FROM vocabulary_notes v
           JOIN subtitle_chunks c ON c.id = v.chunk_id
           WHERE c.media_hash = ?
           ORDER BY v.id ASC`
        )
        .all(mediaHash);
      const vocabByChunk = new Map();
      for (const v of vRows) {
        const cid = Number(v.chunk_id);
        let arr = vocabByChunk.get(cid);
        if (!arr) { arr = []; vocabByChunk.set(cid, arr); }
        arr.push({
          id: Number(v.id),
          chunkId: cid,
          word: v.word,
          phonetic: v.phonetic,
          definition: v.definition,
          contextSentence: v.context_sentence,
        });
      }

      const chunks = cRows.map((r) => ({
        id: Number(r.id),
        mediaHash: r.media_hash,
        sceneIndex: Number(r.scene_index),
        chunkIndex: Number(r.chunk_index),
        startTimeMs: Number(r.start_time_ms),
        endTimeMs: Number(r.end_time_ms),
        playStartMs: Math.max(0, Number(r.start_time_ms) - 400),
        playEndMs: Number(r.end_time_ms) + 600,
        enText: r.en_text,
        cnText: r.cn_text,
        isMerged: Boolean(r.is_merged),
        playCount: Number(r.play_count),
        backspaceCount: Number(r.backspace_count),
        isMastered: Boolean(r.is_mastered),
        isFlaggedHard: Boolean(r.is_flagged_hard),
        vocabulary: vocabByChunk.get(Number(r.id)) || [],
      }));

      return {
        media: {
          mediaHash: mRow.media_hash,
          fileName: mRow.file_name,
          fileSize: Number(mRow.file_size),
          durationMs: Number(mRow.duration_ms),
          timelineOffsetMs: Number(mRow.timeline_offset_ms),
          currentStage: Number(mRow.current_stage),
          lastPlayedChunkId: mRow.last_played_chunk_id ? Number(mRow.last_played_chunk_id) : null,
          updatedAt: Number(mRow.updated_at),
        },
        chunks,
      };
    },
    upsertSession({ mediaHash, fileName, fileSize, durationMs, chunks }) {
      const now = Math.floor(Date.now() / 1000);
      db.exec("BEGIN");
      try {
        db.prepare(
          `INSERT INTO media_records (media_hash, file_name, file_size, duration_ms, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(media_hash) DO UPDATE SET file_name = excluded.file_name, updated_at = excluded.updated_at`
        ).run(mediaHash, fileName, fileSize, durationMs, now, now);

        const countRow = db
          .prepare(`SELECT COUNT(1) AS cnt FROM subtitle_chunks WHERE media_hash = ?`)
          .get(mediaHash);

        if (!countRow || Number(countRow.cnt) === 0) {
          const insChunk = db.prepare(
            `INSERT INTO subtitle_chunks (media_hash, scene_index, chunk_index, start_time_ms, end_time_ms, en_text, cn_text, is_merged)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          );
          const insStat = db.prepare(
            `INSERT INTO sentence_stats (chunk_id, play_count, backspace_count, is_mastered, is_flagged_hard)
             VALUES (?, 0, 0, 0, ?)`
          );
          const insVocab = db.prepare(
            `INSERT INTO vocabulary_notes (chunk_id, word, phonetic, definition, context_sentence, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          );
          for (const c of chunks) {
            const res = insChunk.run(
              mediaHash,
              c.sceneIndex,
              c.chunkIndex,
              c.startTimeMs,
              c.endTimeMs,
              c.enText,
              c.cnText ?? null,
              c.isMerged ? 1 : 0
            );
            const chunkId = Number(res.lastInsertRowid);
            insStat.run(chunkId, c.isFlaggedHard ? 1 : 0);
            if (Array.isArray(c.vocabulary)) {
              for (const v of c.vocabulary) {
                insVocab.run(chunkId, v.word, v.phonetic || null, v.definition || null, c.enText, now);
              }
            }
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return this.getSession(mediaHash);
    },
    recordPractice({ chunkId, addPlay = 0, backspaces = 0, mastered = false, forceFlagHard = null }) {
      const now = Math.floor(Date.now() / 1000);
      const cur = db
        .prepare(`SELECT play_count, backspace_count, is_mastered, is_flagged_hard FROM sentence_stats WHERE chunk_id = ?`)
        .get(chunkId);
      const nextPlay = (cur ? Number(cur.play_count) : 0) + addPlay;
      const nextBack = Math.max(cur ? Number(cur.backspace_count) : 0, backspaces);
      const nextMastered = mastered || (cur && Number(cur.is_mastered) === 1) ? 1 : 0;
      let nextHard = cur ? Number(cur.is_flagged_hard) : 0;
      if (forceFlagHard !== null && forceFlagHard !== undefined) {
        nextHard = forceFlagHard ? 1 : 0;
      } else if (backspaces >= 2 || nextPlay > 3) {
        nextHard = 1;
      }

      db.prepare(
        `INSERT INTO sentence_stats (chunk_id, play_count, backspace_count, is_mastered, is_flagged_hard, last_practiced_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chunk_id) DO UPDATE SET
           play_count = excluded.play_count,
           backspace_count = excluded.backspace_count,
           is_mastered = excluded.is_mastered,
           is_flagged_hard = excluded.is_flagged_hard,
           last_practiced_at = excluded.last_practiced_at`
      ).run(chunkId, nextPlay, nextBack, nextMastered, nextHard, now);
    },
    saveProgress({ mediaHash, stage, lastChunkId, timelineOffsetMs }) {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        `UPDATE media_records
         SET current_stage = ?,
             last_played_chunk_id = COALESCE(?, last_played_chunk_id),
             timeline_offset_ms = ?,
             updated_at = ?
         WHERE media_hash = ?`
      ).run(stage, lastChunkId ?? null, timelineOffsetMs ?? 0, now, mediaHash);
    },
    addVocab({ chunkId, word, phonetic, definition, contextSentence }) {
      const now = Math.floor(Date.now() / 1000);
      const existing = db
        .prepare("SELECT id FROM vocabulary_notes WHERE chunk_id = ? AND LOWER(word) = LOWER(?) LIMIT 1")
        .get(chunkId, word);
      if (existing) {
        db.prepare(
          `UPDATE vocabulary_notes
           SET phonetic = COALESCE(?, phonetic),
               definition = COALESCE(?, definition),
               context_sentence = COALESCE(?, context_sentence)
           WHERE id = ?`
        ).run(phonetic || null, definition || null, contextSentence || null, existing.id);
        return Number(existing.id);
      }
      const res = db
        .prepare(
          `INSERT INTO vocabulary_notes (chunk_id, word, phonetic, definition, context_sentence, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(chunkId, word, phonetic || null, definition || null, contextSentence || null, now);
      return Number(res.lastInsertRowid);
    },
    deleteVocab({ id, chunkId, word }) {
      if (id) {
        const res = db.prepare("DELETE FROM vocabulary_notes WHERE id = ?").run(id);
        if (res.changes > 0) return true;
      }
      if (chunkId && word) {
        const res = db
          .prepare("DELETE FROM vocabulary_notes WHERE chunk_id = ? AND LOWER(word) = LOWER(?)")
          .run(chunkId, word);
        return res.changes > 0;
      }
      return false;
    },
    listAllVocab() {
      const rows = db
        .prepare(
          `SELECT v.id, v.chunk_id, c.media_hash, m.file_name, v.word, v.phonetic, v.definition,
                  COALESCE(v.context_sentence, c.en_text) AS context_sentence, v.created_at
           FROM vocabulary_notes v
           JOIN subtitle_chunks c ON c.id = v.chunk_id
           JOIN media_records m ON m.media_hash = c.media_hash
           ORDER BY v.created_at DESC, v.id DESC
           LIMIT 500`
        )
        .all();
      return rows.map((r) => ({
        id: Number(r.id),
        chunkId: Number(r.chunk_id),
        mediaHash: r.media_hash,
        fileName: r.file_name,
        word: r.word,
        phonetic: r.phonetic || "",
        definition: r.definition || "",
        contextSentence: r.context_sentence || "",
        createdAt: Number(r.created_at),
      }));
    },
    listRecentSessions() {
      const rows = db
        .prepare(
          `SELECT m.media_hash, m.file_name, m.current_stage, m.updated_at,
                  (SELECT COUNT(1) FROM subtitle_chunks c WHERE c.media_hash = m.media_hash) AS total_chunks,
                  (SELECT COUNT(1) FROM subtitle_chunks c JOIN sentence_stats s ON s.chunk_id = c.id WHERE c.media_hash = m.media_hash AND s.is_mastered = 1) AS mastered_count,
                  (SELECT COUNT(1) FROM subtitle_chunks c JOIN sentence_stats s ON s.chunk_id = c.id WHERE c.media_hash = m.media_hash AND s.is_flagged_hard = 1) AS weak_count,
                  (SELECT COUNT(1) FROM vocabulary_notes v JOIN subtitle_chunks c ON c.id = v.chunk_id WHERE c.media_hash = m.media_hash) AS vocab_count
           FROM media_records m
           WHERE (SELECT COUNT(1) FROM subtitle_chunks c WHERE c.media_hash = m.media_hash) > 0
           ORDER BY m.updated_at DESC
           LIMIT 30`
        )
        .all();
      return rows.map((r) => ({
        mediaHash: r.media_hash,
        fileName: r.file_name,
        currentStage: Number(r.current_stage),
        updatedAt: Number(r.updated_at),
        totalChunks: Number(r.total_chunks),
        masteredCount: Number(r.mastered_count),
        weakCount: Number(r.weak_count),
        vocabCount: Number(r.vocab_count),
      }));
    },
    deleteSession(mediaHash) {
      const res = db.prepare("DELETE FROM media_records WHERE media_hash = ?").run(mediaHash);
      return res.changes > 0;
    },
  };
}

export function computeFileMediaHashSync(filePath) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const fd = fs.openSync(filePath, "r");
  try {
    const windowSize = 64 * 1024;
    const headLen = Math.min(size, windowSize);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);

    const buffers = [headBuf];
    if (size > windowSize) {
      const tailBuf = Buffer.alloc(windowSize);
      const bytesRead = fs.readSync(fd, tailBuf, 0, windowSize, Math.max(0, size - windowSize));
      buffers.push(tailBuf.subarray(0, bytesRead));
    }
    return { mediaHash: fnv1a64Hex(buffers, size), fileSize: size };
  } finally {
    fs.closeSync(fd);
  }
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function startLocalStudioServer({ port = 10015, dbPath } = {}) {
  const resolvedDb = dbPath || path.join(os.homedir(), ".100ls", "100ls_local.sqlite3");
  const store = createSqliteStore(resolvedDb);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);

    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = body ? JSON.parse(body) : {};

      try {
        if (url.pathname === "/api/load-subtitle") {
          const mediaHash =
            payload.mediaHash || computeStringHash(`${payload.fileName}:${payload.subtitleRaw}`);
          const existing = store.getSession(mediaHash);
          if (existing && existing.chunks.length > 0) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ sourceTag: "sqlite:cache", ...existing }));
            return;
          }
          const cues = parseSubtitleText(payload.subtitleRaw, payload.extHint || "srt");
          const chunks = buildDialogueChunks(cues);
          const durationMs = chunks.length ? chunks[chunks.length - 1].endTimeMs : 0;
          const session = store.upsertSession({
            mediaHash,
            fileName: payload.fileName || "Untitled.mp4",
            fileSize: payload.fileSize || payload.subtitleRaw.length,
            durationMs,
            chunks,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sourceTag: `parsed:${payload.extHint || "srt"}`, ...session }));
          return;
        }

        if (url.pathname === "/api/import-100ls") {
          const pkg = typeof payload.packageJson === "string" ? JSON.parse(payload.packageJson) : payload.packageJson;
          const flatChunks = [];
          for (const sc of pkg.scenes || []) {
            for (const ch of sc.chunks || []) {
              flatChunks.push({
                sceneIndex: sc.scene_index,
                chunkIndex: ch.chunk_index,
                startTimeMs: ch.start_ms,
                endTimeMs: ch.end_ms,
                enText: ch.en,
                cnText: ch.cn || null,
                isMerged: false,
                isFlaggedHard: !!ch.is_flagged_hard,
                vocabulary: ch.vocabulary || [],
              });
            }
          }
          const durationMs = flatChunks.length ? flatChunks[flatChunks.length - 1].endTimeMs : 0;
          const session = store.upsertSession({
            mediaHash: pkg.meta.media_hash,
            fileName: pkg.meta.file_name,
            fileSize: flatChunks.length,
            durationMs,
            chunks: flatChunks,
          });
          store.saveProgress({
            mediaHash: pkg.meta.media_hash,
            stage: pkg.training_state?.current_stage || 4,
            lastChunkId: null,
            timelineOffsetMs: pkg.meta.timeline_offset_ms || 0,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sourceTag: "import:100ls.json", ...store.getSession(pkg.meta.media_hash) }));
          return;
        }

        if (url.pathname === "/api/record-practice") {
          store.recordPractice(payload);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/api/save-progress") {
          store.saveProgress(payload);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/api/add-vocab") {
          const id = store.addVocab(payload);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, id }));
          return;
        }

        if (url.pathname === "/api/delete-vocab") {
          const ok = store.deleteVocab(payload);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
          return;
        }

        if (url.pathname === "/api/lookup-word") {
          const word = String(payload.word || "").trim();
          let definition = "";
          let phonetic = "";
          if (word) {
            await Promise.all([
              (async () => {
                try {
                  const yd = await fetch(
                    `https://dict.youdao.com/suggest?num=1&doctype=json&q=${encodeURIComponent(word)}`,
                    { signal: AbortSignal.timeout(2500) }
                  );
                  if (yd.ok) {
                    const j = await yd.json();
                    definition = j?.data?.entries?.[0]?.explain || "";
                  }
                } catch (_) {}
              })(),
              (async () => {
                try {
                  const dr = await fetch(
                    `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
                    { signal: AbortSignal.timeout(2500) }
                  );
                  if (dr.ok) {
                    const arr = await dr.json();
                    const first = Array.isArray(arr) ? arr[0] : null;
                    const p = first?.phonetic || first?.phonetics?.find((x) => x.text)?.text || "";
                    phonetic = p.replace(/^\/|\/$/g, "");
                  }
                } catch (_) {}
              })(),
            ]);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ word, phonetic, definition }));
          return;
        }

        if (url.pathname === "/api/all-vocab") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(store.listAllVocab()));
          return;
        }

        if (url.pathname === "/api/recent-sessions") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(store.listRecentSessions()));
          return;
        }

        if (url.pathname === "/api/get-session") {
          const session = store.getSession(payload.mediaHash);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sourceTag: "sqlite:history", ...session }));
          return;
        }

        if (url.pathname === "/api/delete-session") {
          const ok = store.deleteSession(payload.mediaHash);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
          return;
        }

        if (url.pathname === "/api/export") {
          const session = store.getSession(payload.mediaHash);
          if (!session) throw new Error("未找到该视频的训练记录");
          let content = "";
          if (payload.format === "100ls.json") content = build100lsJson(session.media, session.chunks);
          else if (payload.format === "anki.csv") content = buildAnkiCsv(session.media, session.chunks, false);
          else if (payload.format === "anki-weak.csv") content = buildAnkiCsv(session.media, session.chunks, true);
          else if (payload.format === "notes.md") content = buildMarkdownNotes(session.media, session.chunks);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ content }));
          return;
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err.message || err) }));
        return;
      }
    }

    // 静态文件服务 (/core/engine.mjs 与 /ui/*)
    let filePath;
    if (url.pathname.startsWith("/core/")) {
      filePath = path.join(CORE_DIR, path.basename(url.pathname));
    } else {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      filePath = path.join(UI_DIR, rel);
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME_MAP[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    } else {
      res.writeHead(404);
      res.end("Not Found");
    }
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, store, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 10015);
  startLocalStudioServer({ port }).then(({ url }) => {
    console.log(`\n🚀 100LS Desktop Studio 已启动（本地 SQLite 持久化已连接）: ${url}\n`);
  });
}
