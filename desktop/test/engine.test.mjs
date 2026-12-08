import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseSubtitleText,
  buildDialogueChunks,
  evaluateTyping,
  build100lsJson,
  buildAnkiCsv,
  buildMarkdownNotes,
} from "../ui/engine.mjs";
import { createSqliteStore, computeFileMediaHashSync } from "../local-server.mjs";

test("SubtitleSourcePipeline: cleans SFX/HTML/ASS tags and separates bilingual EN/CN", () => {
  const rawSrt = `
1
00:00:01,000 --> 00:00:02,000
[Music]

2
00:00:03,000 --> 00:00:03,600
<i>Hey!</i>
嘿！

3
00:00:04,200 --> 00:00:06,500
There's nothing to tell!
没什么好说的！

4
00:00:07,100 --> 00:00:09,600
He's just some guy I work with!
他只是个同事！

5
00:00:16,000 --> 00:00:19,000
C'mon, you're going out with the guy!
得了吧，你都要和他约会了！
`;
  const cues = parseSubtitleText(rawSrt, "srt");
  assert.equal(cues.length, 4, "[Music] non-dialogue cue should be filtered");
  assert.equal(cues[0].enText, "Hey!");
  assert.equal(cues[0].cnText, "嘿！");

  const chunks = buildDialogueChunks(cues);
  assert.equal(chunks.length, 2, "First 3 rapid lines merge into Chunk 1; 6.4s silence starts Scene 2 Chunk 2");
  assert.equal(chunks[0].isMerged, true);
  assert.equal(chunks[0].sceneIndex, 1);
  assert.equal(chunks[0].playStartMs, 2600); // 3000 - 400ms lead_in
  assert.equal(chunks[1].sceneIndex, 2);
});

test("SubtitleSourcePipeline: parses ASS Dialogue lines containing commas in text", () => {
  const rawAss = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:12.50,0:00:15.80,Default,,0,0,0,,{\\an8}Wait, hold on, let me think!\\N等等，让我先想一想！
`;
  const cues = parseSubtitleText(rawAss, "ass");
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startMs, 12500);
  assert.equal(cues[0].enText, "Wait, hold on, let me think!");
  assert.equal(cues[0].cnText, "等等，让我先想一想！");
});

test("Stage 4 Typing Engine: case-insensitive, punctuation-exempt, Levenshtein scoring", () => {
  const target = "C'mon, you're going out with the guy!";
  const exact = evaluateTyping(target, "cmon youre going out with the guy");
  assert.equal(exact.isExactMatch, true);
  assert.equal(exact.distance, 0);
  assert.equal(exact.similarity, 1);

  const partial = evaluateTyping(target, "cmon youre going out");
  assert.equal(partial.isExactMatch, false);
  assert.ok(partial.similarity > 0.5 && partial.similarity < 1);
});

test("Local-First SQLite Store: hash, WeakPoint auto-flag (backspaces >= 2), vocab & .100ls.json export", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "100ls-test-"));
  const sampleFile = path.join(tmpDir, "Friends.S01E01.mkv");
  fs.writeFileSync(sampleFile, Buffer.alloc(150 * 1024, 0x42));

  const { mediaHash, fileSize } = computeFileMediaHashSync(sampleFile);
  assert.equal(mediaHash.length, 16);
  assert.equal(fileSize, 150 * 1024);

  const dbPath = path.join(tmpDir, "test.sqlite3");
  const store = createSqliteStore(dbPath);

  const cues = parseSubtitleText(
    `1\n00:00:12,500 --> 00:00:15,800\nThere's nothing to tell!\n没什么好说的！\n`,
    "srt"
  );
  const chunks = buildDialogueChunks(cues);
  const session1 = store.upsertSession({
    mediaHash,
    fileName: "Friends.S01E01.mkv",
    fileSize,
    durationMs: 15800,
    chunks,
  });
  assert.equal(session1.chunks.length, 1);
  const chunkId = session1.chunks[0].id;

  // Backspace = 3 (>= 2) 自动标记为薄弱句
  store.recordPractice({ chunkId, addPlay: 2, backspaces: 3, mastered: true });
  store.addVocab({
    chunkId,
    word: "nothing",
    phonetic: "ˈnʌθɪŋ",
    definition: "没有什么",
    contextSentence: "There's nothing to tell!",
  });

  const hydrated = store.getSession(mediaHash);
  assert.equal(hydrated.chunks[0].isFlaggedHard, true);
  assert.equal(hydrated.chunks[0].isMastered, true);
  assert.equal(hydrated.chunks[0].vocabulary.length, 1);

  const jsonPkg = JSON.parse(build100lsJson(hydrated.media, hydrated.chunks));
  assert.equal(jsonPkg.schema_version, "1.0.0");
  assert.equal(jsonPkg.meta.media_hash, mediaHash);
  assert.equal(jsonPkg.scenes[0].chunks[0].is_flagged_hard, true);
  assert.equal(jsonPkg.scenes[0].chunks[0].vocabulary[0].word, "nothing");

  const csv = buildAnkiCsv(hydrated.media, hydrated.chunks, true);
  assert.ok(csv.includes("There's nothing to tell!"));
  const md = buildMarkdownNotes(hydrated.media, hydrated.chunks);
  assert.ok(md.includes("🔥 **[薄弱句]**"));

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
