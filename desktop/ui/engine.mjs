/**
 * 100LS 跨端核心算法同构模块 (ES Module)
 * 与 desktop/src-tauri/src/{hash,subtitle,chunker,export}.rs 及 Android TV 端 1:1 语义对齐
 */

export const DEFAULT_CHUNKER_CONFIG = {
  mergeGapMs: 2200,
  shortUtteranceMs: 800,
  maxChunkDurationMs: 18000,
  maxSentencesPerChunk: 4,
  sceneGapMs: 5000,
  leadInMs: 400,
  tailOutMs: 600,
};

// 64-bit FNV-1a (使用 BigInt 精确模拟 Rust u64 wrapping_mul)
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

export function fnv1a64Hex(uint8Chunks, totalFileSize) {
  let hash = FNV_OFFSET;
  let sizeVal = BigInt(totalFileSize);
  for (let i = 0; i < 8; i++) {
    hash ^= sizeVal & 0xffn;
    hash = (hash * FNV_PRIME) & MASK_64;
    sizeVal >>= 8n;
  }
  for (const buf of uint8Chunks) {
    for (let i = 0; i < buf.length; i++) {
      hash ^= BigInt(buf[i]);
      hash = (hash * FNV_PRIME) & MASK_64;
    }
  }
  return hash.toString(16).padStart(16, "0");
}

export function computeStringHash(str) {
  const bytes = new TextEncoder().encode(str);
  return fnv1a64Hex([bytes], bytes.length);
}

export function parseTimestampMs(raw) {
  if (!raw) return null;
  const cleaned = raw.trim().replace(",", ".");
  const parts = cleaned.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some(Number.isNaN)) return null;
  let sec = 0;
  for (const p of parts) sec = sec * 60 + p;
  return Math.round(sec * 1000);
}

export function cleanDialogueLine(line) {
  if (!line) return "";
  let s = line
    .replace(/\\h/g, " ")
    .replace(/\{[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/[\[【(（]\s*(?:music|applause|laughter|sighs?|groans?|cheering|gasps?|音效|音乐|掌声|笑声|叹气)[^\]】)）]*[\]】)）]/gi, "")
    .replace(/[♪♫♬]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (/^[\[【(（][^\]】)）]{1,32}[\]】)）]$/.test(s)) return "";
  if (!/[a-zA-Z0-9\u4e00-\u9fff]/.test(s)) return "";
  return s;
}

export function splitBilingualLines(rawLines) {
  const enParts = [];
  const cnParts = [];

  for (const raw of rawLines) {
    const subLines = String(raw).replace(/\\[Nn]/g, "\n").split("\n");
    for (const sub of subLines) {
      const cleaned = cleanDialogueLine(sub);
      if (!cleaned) continue;
      const hasCjk = /[\u4e00-\u9fff]/.test(cleaned);
      const hasLatin = /[a-zA-Z]/.test(cleaned);
      if (hasCjk && !hasLatin) {
        cnParts.push(cleaned);
      } else if (hasCjk && hasLatin) {
        const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
        const latinCount = (cleaned.match(/[a-zA-Z]/g) || []).length;
        if (cjkCount * 2 >= latinCount) cnParts.push(cleaned);
        else enParts.push(cleaned);
      } else {
        enParts.push(cleaned);
      }
    }
  }

  if (enParts.length === 0 && cnParts.length === 0) return null;
  if (enParts.length === 0) {
    const fallback = cnParts.join(" ");
    return { enText: fallback, cnText: fallback };
  }
  return {
    enText: enParts.join(" "),
    cnText: cnParts.length > 0 ? cnParts.join(" ") : null,
  };
}

export function parseSubtitleText(raw, extHint = "srt") {
  const content = String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  if (!content.trim()) return [];

  const lower = extHint.toLowerCase();
  const cues =
    lower.endsWith("ass") || lower.endsWith("ssa") || /\[Events\]/i.test(content)
      ? parseAss(content)
      : parseSrtOrVtt(content);

  cues.sort((a, b) => a.startMs - b.startMs);
  return cues;
}

function parseSrtOrVtt(content) {
  const body = content.replace(/^WEBVTT[^\n]*\n+/i, "");
  const blocks = body.split(/\n\s*\n/);
  const timeRe =
    /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})/;
  const result = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    let timeIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].includes("-->")) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx === -1) continue;
    const m = lines[timeIdx].match(timeRe);
    if (!m) continue;
    const startMs = parseTimestampMs(m[1]);
    const endMs = parseTimestampMs(m[2]);
    if (startMs == null || endMs == null || endMs <= startMs) continue;
    const split = splitBilingualLines(lines.slice(timeIdx + 1));
    if (split) {
      result.push({ startMs, endMs, enText: split.enText, cnText: split.cnText });
    }
  }
  return result;
}

function parseAss(content) {
  let cols = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
  const result = [];

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (/^Format\s*:/i.test(line)) {
      cols = line
        .replace(/^Format\s*:/i, "")
        .split(",")
        .map((c) => c.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(line)) continue;
    const payload = line.replace(/^Dialogue\s*:/i, "").trim();
    const startIdx = cols.indexOf("start");
    const endIdx = cols.indexOf("end");
    const textIdx = cols.indexOf("text");
    if (startIdx === -1 || endIdx === -1 || textIdx === -1) continue;

    const parts = [];
    let cursor = 0;
    for (let i = 0; i < cols.length - 1; i++) {
      const comma = payload.indexOf(",", cursor);
      if (comma === -1) break;
      parts.push(payload.slice(cursor, comma));
      cursor = comma + 1;
    }
    parts.push(payload.slice(cursor));
    if (parts.length < cols.length) continue;

    const startMs = parseTimestampMs(parts[startIdx]);
    const endMs = parseTimestampMs(parts[endIdx]);
    if (startMs == null || endMs == null || endMs <= startMs) continue;
    const split = splitBilingualLines([parts[textIdx]]);
    if (split) {
      result.push({ startMs, endMs, enText: split.enText, cnText: split.cnText });
    }
  }
  return result;
}

export function buildDialogueChunks(cues, cfg = DEFAULT_CHUNKER_CONFIG) {
  if (!cues || cues.length === 0) return [];
  const chunks = [];
  let currentScene = 1;
  let chunkCounter = 0;

  let idx = 0;
  while (idx < cues.length) {
    if (idx > 0 && cues[idx].startMs - cues[idx - 1].endMs >= cfg.sceneGapMs) {
      currentScene += 1;
    }

    const first = cues[idx];
    let groupStart = Math.max(0, first.startMs);
    let groupEnd = first.endMs;
    const enList = [first.enText];
    const cnList = first.cnText ? [first.cnText] : [];
    let count = 1;

    while (idx + 1 < cues.length) {
      const prev = cues[idx];
      const next = cues[idx + 1];
      const gap = next.startMs - prev.endMs;

      if (gap >= cfg.sceneGapMs) break;

      const prevDuration = prev.endMs - prev.startMs;
      const isShort = prevDuration < cfg.shortUtteranceMs;
      const withinGap = gap <= cfg.mergeGapMs;
      if (!isShort && !withinGap) break;

      const projectedDuration = next.endMs - groupStart;
      if (projectedDuration > cfg.maxChunkDurationMs || count + 1 > cfg.maxSentencesPerChunk) {
        break;
      }

      if (count >= 2 && !isShort && /[.?!"]$/.test(prev.enText.trim()) && gap > 1100) {
        break;
      }

      idx += 1;
      groupEnd = Math.max(groupEnd, next.endMs);
      enList.push(next.enText);
      if (next.cnText) cnList.push(next.cnText);
      count += 1;
    }

    chunkCounter += 1;
    const prevChunkEnd = chunks.length > 0 ? chunks[chunks.length - 1].endTimeMs : 0;
    const nextCueStart = idx + 1 < cues.length ? cues[idx + 1].startMs : Number.MAX_SAFE_INTEGER;

    const playStartMs = Math.max(0, Math.min(groupStart, prevChunkEnd), groupStart - cfg.leadInMs);
    const playEndMs = Math.min(Math.max(groupEnd, nextCueStart), groupEnd + cfg.tailOutMs);

    chunks.push({
      sceneIndex: currentScene,
      chunkIndex: chunkCounter,
      startTimeMs: groupStart,
      endTimeMs: groupEnd,
      playStartMs,
      playEndMs,
      enText: enList.join(" "),
      cnText: cnList.length > 0 ? cnList.join(" ") : null,
      isMerged: count > 1,
      sentenceCount: count,
    });

    idx += 1;
  }

  return chunks;
}

// ============ Stage 4 听写比对：逐字符游标对齐 + Levenshtein 动态相似度 ============
export function tokenizeComparable(str) {
  const tokens = [];
  let prevSpace = true;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (/[a-zA-Z0-9\u4e00-\u9fff]/.test(ch)) {
      tokens.push({ char: ch.toLowerCase(), rawIndex: i });
      prevSpace = false;
    } else if (/\s/.test(ch) && !prevSpace) {
      tokens.push({ char: " ", rawIndex: i });
      prevSpace = true;
    }
  }
  if (tokens.length > 0 && tokens[tokens.length - 1].char === " ") {
    tokens.pop();
  }
  return tokens;
}

export function normalizeComparable(str) {
  return tokenizeComparable(str)
    .map((t) => t.char)
    .join("");
}

export function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function evaluateTyping(targetText, typedText) {
  const targetNorm = normalizeComparable(targetText);
  const typedNorm = normalizeComparable(typedText);
  const dist = levenshteinDistance(targetNorm, typedNorm);
  const maxLen = Math.max(1, targetNorm.length);
  const similarity = Math.max(0, (maxLen - dist) / maxLen);
  return {
    isExactMatch: targetNorm.length > 0 && targetNorm === typedNorm,
    distance: dist,
    similarity,
    targetNorm,
    typedNorm,
  };
}

// ============ 结构化导出（.100ls.json / Anki CSV / Markdown 笔记） ============
export function build100lsJson(media, chunks) {
  const sceneMap = new Map();
  let lastChunkIndex = 1;
  for (const c of chunks) {
    if (media.lastPlayedChunkId && c.id === media.lastPlayedChunkId) {
      lastChunkIndex = c.chunkIndex;
    }
    if (!sceneMap.has(c.sceneIndex)) sceneMap.set(c.sceneIndex, []);
    sceneMap.get(c.sceneIndex).push({
      chunk_index: c.chunkIndex,
      start_ms: c.startTimeMs,
      end_ms: c.endTimeMs,
      en: c.enText,
      cn: c.cnText || "",
      is_flagged_hard: !!c.isFlaggedHard,
      backspace_count: c.backspaceCount || 0,
      vocabulary: (c.vocabulary || []).map((v) => ({
        word: v.word,
        phonetic: v.phonetic || "",
        definition: v.definition || "",
      })),
    });
  }

  const scenes = Array.from(sceneMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sceneIndex, items]) => ({
      scene_index: sceneIndex,
      title: `Scene ${sceneIndex}`,
      chunks: items,
    }));

  return JSON.stringify(
    {
      schema_version: "1.0.0",
      meta: {
        media_hash: media.mediaHash,
        file_name: media.fileName,
        timeline_offset_ms: media.timelineOffsetMs || 0,
        total_scenes: scenes.length,
        total_chunks: chunks.length,
      },
      training_state: {
        current_stage: media.currentStage || 4,
        last_chunk_index: lastChunkIndex,
      },
      scenes,
    },
    null,
    2
  );
}

function formatMmSs(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function csvCell(val) {
  return `"${String(val ?? "").replace(/"/g, '""')}"`;
}

export function buildAnkiCsv(media, chunks, onlyWeak = false) {
  const rows = ["Front_English,Back_Chinese,Timestamp_Clip,Scene_Tag,Vocab_Notes"];
  for (const c of chunks) {
    if (onlyWeak && !c.isFlaggedHard && (!c.vocabulary || c.vocabulary.length === 0)) continue;
    const clip = `${media.fileName}#t=${formatMmSs(c.startTimeMs)}-${formatMmSs(c.endTimeMs)}`;
    const tag = `100LS::Scene_${c.sceneIndex}${c.isFlaggedHard ? " WeakPoint" : ""}`;
    const vocab = (c.vocabulary || [])
      .map((v) => `${v.word} /${v.phonetic || "-"}/ ${v.definition || ""}`.trim())
      .join(" | ");
    rows.push([csvCell(c.enText), csvCell(c.cnText || ""), csvCell(clip), csvCell(tag), csvCell(vocab)].join(","));
  }
  return rows.join("\n");
}

export function buildMarkdownNotes(media, chunks) {
  const weakCount = chunks.filter((c) => c.isFlaggedHard).length;
  const masteredCount = chunks.filter((c) => c.isMastered).length;
  const lines = [
    `# 100LS 精听与跟读笔记 — ${media.fileName}`,
    "",
    `- **媒体指纹**：\`${media.mediaHash}\``,
    `- **训练统计**：共 ${chunks.length} 个对话块 | 已攻克 ${masteredCount} 块 | 薄弱句集训营 ${weakCount} 块`,
    `- **当前阶段**：Stage ${media.currentStage || 4}`,
    "",
    "---",
    "",
  ];

  let curScene = -1;
  const selected = chunks.filter((c) => c.isFlaggedHard || (c.vocabulary && c.vocabulary.length > 0));
  const list = selected.length > 0 ? selected : chunks.slice(0, 10);

  for (const c of list) {
    if (c.sceneIndex !== curScene) {
      curScene = c.sceneIndex;
      lines.push(`## Scene ${curScene}`, "");
    }
    const flag = c.isFlaggedHard ? "🔥 **[薄弱句]** " : "";
    lines.push(`### ${flag}#${c.chunkIndex} (${formatMmSs(c.startTimeMs)} ~ ${formatMmSs(c.endTimeMs)})`, "");
    lines.push(`> **EN**: ${c.enText}`);
    if (c.cnText) lines.push(`> **CN**: ${c.cnText}`);
    lines.push("");
    if (c.vocabulary && c.vocabulary.length > 0) {
      lines.push("**生词标注**：");
      for (const v of c.vocabulary) {
        lines.push(`- **${v.word}** \`/${v.phonetic || "-"}/\` — ${v.definition || ""}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}
