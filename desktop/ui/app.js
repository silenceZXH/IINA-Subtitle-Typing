import {
  computeStringHash,
  parseSubtitleText,
  buildDialogueChunks,
  tokenizeComparable,
  normalizeComparable,
  evaluateTyping,
  build100lsJson,
  buildAnkiCsv,
  buildMarkdownNotes,
} from "./engine.mjs";

// ============ 内置高频影视口语词典（离线毫秒级查词 + 支持自定义补充） ============
const MINI_DICT = {
  nothing: { p: "ˈnʌθɪŋ", d: "pron. 没有什么；无关紧要的事" },
  tell: { p: "tel", d: "v. 讲述，告诉；辨别" },
  guy: { p: "ɡaɪ", d: "n. 家伙，伙计，男人" },
  work: { p: "wɜːrk", d: "v./n. 工作，共事；运转" },
  going: { p: "ˈɡoʊɪŋ", d: "v. 去，约会 (go out with: 与…约会)" },
  gotta: { p: "ˈɡɑːtə", d: "口语缩略 (= have got to) 必定，不得不" },
  something: { p: "ˈsʌmθɪŋ", d: "pron. 某事，某种问题" },
  wrong: { p: "rɔːŋ", d: "adj. 不对劲的，有毛病的" },
  nervous: { p: "ˈnɜːrvəs", d: "adj. 紧张不安的" },
  grab: { p: "ɡræb", d: "v. 随便吃点/喝点；抓取" },
  coffee: { p: "ˈkɔːfi", d: "n. 咖啡" },
  breathe: { p: "briːð", d: "v. 呼吸，喘口气" },
  actually: { p: "ˈæktʃuəli", d: "adv. 实际上，说真的" },
  figure: { p: "ˈfɪɡjər", d: "v. 弄明白 (figure out: 想出，搞懂)" },
  reflex: { p: "ˈriːfleks", d: "n. 条件反射，本能反应" },
  shadowing: { p: "ˈʃædoʊɪŋ", d: "n. 影子跟读训练法" },
  muscle: { p: "ˈmʌsl", d: "n. 肌肉 (muscle memory: 肌肉记忆)" },
  memory: { p: "ˈmeməri", d: "n. 记忆力，回忆" },
  fluency: { p: "ˈfluːənsi", d: "n. 流利度，顺畅表达" },
  subtitle: { p: "ˈsʌbtaɪtl", d: "n. 字幕，对白台词" },
};

const DEMO_SRT = `1
00:00:00,500 --> 00:00:01,200
[Music]

2
00:00:01,500 --> 00:00:02,100
<i>Hey!</i>
嘿！

3
00:00:02,500 --> 00:00:05,300
There's nothing to tell! He's just some guy I work with!
没什么好说的！他不过是个跟我一起共事的普通家伙！

4
00:00:06,000 --> 00:00:09,600
C'mon, you're going out with the guy! There's gotta be something wrong with him!
得了吧，你都要跟他约会了！这人肯定有哪儿不对劲！

5
00:00:15,200 --> 00:00:18,400
Take a deep breath, grab some coffee, and actually listen to the rhythm.
深吸一口气，喝杯咖啡，真正去倾听语言的节奏。

6
00:00:19,100 --> 00:00:23,200
Language fluency isn't about memorizing rules; it's muscle memory and reflex!
语言的流利从来不是死记硬背语法规则，而是肌肉记忆与听觉条件反射！
`;

// ============ Tauri / Local Node SQLite / Browser 自动桥接层 ============
const tauriInvoke = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke;

async function apiLoadSubtitle({ fileName, subtitleRaw, extHint, fileSize }) {
  if (tauriInvoke) {
    const res = await tauriInvoke("load_subtitle_payload", {
      fileName,
      subtitleRaw,
      extHint,
    });
    return normalizeRustSession(res);
  }
  try {
    const r = await fetch("/api/load-subtitle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName, subtitleRaw, extHint, fileSize }),
    });
    if (r.ok) return await r.json();
  } catch (_) {}

  // 纯浏览器离线回退
  const mediaHash = computeStringHash(`${fileName}:${subtitleRaw}`);
  const cues = parseSubtitleText(subtitleRaw, extHint);
  const rawChunks = buildDialogueChunks(cues);
  return {
    sourceTag: `memory:${extHint}`,
    media: {
      mediaHash,
      fileName,
      fileSize: fileSize || subtitleRaw.length,
      durationMs: rawChunks.at(-1)?.endTimeMs || 0,
      timelineOffsetMs: 0,
      currentStage: 4,
      lastPlayedChunkId: null,
    },
    chunks: rawChunks.map((c, i) => ({
      id: i + 1,
      mediaHash,
      ...c,
      playCount: 0,
      backspaceCount: 0,
      isMastered: false,
      isFlaggedHard: false,
      vocabulary: [],
    })),
  };
}

function normalizeRustSession(res) {
  return {
    sourceTag: res.source_tag,
    media: {
      mediaHash: res.media.media_hash,
      fileName: res.media.file_name,
      fileSize: res.media.file_size,
      durationMs: res.media.duration_ms,
      timelineOffsetMs: res.media.timeline_offset_ms,
      currentStage: res.media.current_stage,
      lastPlayedChunkId: res.media.last_played_chunk_id,
    },
    chunks: res.chunks.map((c) => ({
      id: c.id,
      mediaHash: c.media_hash,
      sceneIndex: c.scene_index,
      chunkIndex: c.chunk_index,
      startTimeMs: c.start_time_ms,
      endTimeMs: c.end_time_ms,
      playStartMs: c.play_start_ms,
      playEndMs: c.play_end_ms,
      enText: c.en_text,
      cnText: c.cn_text,
      isMerged: c.is_merged,
      playCount: c.play_count,
      backspaceCount: c.backspace_count,
      isMastered: c.is_mastered,
      isFlaggedHard: c.is_flagged_hard,
      vocabulary: (c.vocabulary || []).map((v) => ({
        id: v.id,
        chunkId: v.chunk_id,
        word: v.word,
        phonetic: v.phonetic,
        definition: v.definition,
      })),
    })),
  };
}

async function apiRecordPractice(params) {
  if (tauriInvoke) {
    return tauriInvoke("record_chunk_practice", {
      chunkId: params.chunkId,
      addPlay: params.addPlay || 0,
      backspaces: params.backspaces || 0,
      mastered: !!params.mastered,
      forceFlagHard: params.forceFlagHard ?? null,
    });
  }
  try {
    await fetch("/api/record-practice", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (_) {}
}

async function apiSaveProgress(params) {
  if (tauriInvoke) {
    return tauriInvoke("save_training_progress", {
      mediaHash: params.mediaHash,
      stage: params.stage,
      lastChunkId: params.lastChunkId,
      timelineOffsetMs: params.timelineOffsetMs,
    });
  }
  try {
    await fetch("/api/save-progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (_) {}
}

async function apiAddVocab(params) {
  if (tauriInvoke) {
    return tauriInvoke("add_vocab_note", {
      chunkId: params.chunkId,
      word: params.word,
      phonetic: params.phonetic || null,
      definition: params.definition || null,
      contextSentence: params.contextSentence || null,
    });
  }
  try {
    const r = await fetch("/api/add-vocab", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    if (r.ok) {
      const d = await r.json();
      return d.id;
    }
  } catch (_) {}
  return Date.now();
}

// ============ 全局应用状态与精准区间循环状态机 ============
const state = {
  media: null,
  chunks: [],
  activeIdx: 0,
  stage: 4, // 1..5
  sidebarFilter: "all", // all | weak | vocab
  loopState: "IDLE", // IDLE | PLAYING | POST_ROLL | PAUSED | SEEKING
  hasVideoSource: false,
  speed: 1.0,
  abPauseDurationMs: 1200,
  stage5ShadowPauseMs: 1500,
  stage1WeakRepeatDone: 0,
  currentBackspaces: 0,
  loopTimer: null,
  pauseTimeout: null,
  selectedWord: null,
};

const els = {
  mediaTitle: document.getElementById("media-title"),
  mediaHash: document.getElementById("media-hash"),
  sourceBadge: document.getElementById("source-badge"),
  loopStateBadge: document.getElementById("loop-state-badge"),
  stageBar: document.getElementById("stage-bar"),
  filePicker: document.getElementById("file-picker"),
  demoBtn: document.getElementById("demo-btn"),
  chunkList: document.getElementById("chunk-list"),
  countAll: document.getElementById("count-all"),
  countWeak: document.getElementById("count-weak"),
  countVocab: document.getElementById("count-vocab"),
  video: document.getElementById("video-player"),
  synthBackdrop: document.getElementById("synth-backdrop"),
  waveBars: document.getElementById("wave-bars"),
  blindCurtain: document.getElementById("blind-curtain"),
  shadowPrompt: document.getElementById("shadow-prompt"),
  dropZone: document.getElementById("drop-zone"),
  playBtn: document.getElementById("play-btn"),
  prevBtn: document.getElementById("prev-btn"),
  nextBtn: document.getElementById("next-btn"),
  replayBtn: document.getElementById("replay-btn"),
  timeReadout: document.getElementById("time-readout"),
  speedSelect: document.getElementById("speed-select"),
  offsetMinus: document.getElementById("offset-minus"),
  offsetPlus: document.getElementById("offset-plus"),
  offsetVal: document.getElementById("offset-val"),
  flagHardBtn: document.getElementById("flag-hard-btn"),
  chunkIndicator: document.getElementById("chunk-indicator"),
  metricPlays: document.getElementById("metric-plays"),
  metricBackspaces: document.getElementById("metric-backspaces"),
  metricSim: document.getElementById("metric-sim"),
  subtitleDisplay: document.getElementById("subtitle-display"),
  cnSubDisplay: document.getElementById("cn-sub-display"),
  typingZone: document.getElementById("typing-zone"),
  typingInput: document.getElementById("typing-input"),
  typingHint: document.getElementById("typing-hint"),
  vocabPopover: document.getElementById("vocab-popover"),
  popWord: document.getElementById("pop-word"),
  popPhonetic: document.getElementById("pop-phonetic"),
  popDefInput: document.getElementById("pop-def-input"),
  popSpeakBtn: document.getElementById("pop-speak-btn"),
  popSaveBtn: document.getElementById("pop-save-btn"),
  popCloseBtn: document.getElementById("pop-close-btn"),
  exportJsonBtn: document.getElementById("export-json-btn"),
  exportAnkiBtn: document.getElementById("export-anki-btn"),
  exportMdBtn: document.getElementById("export-md-btn"),
};

function setLoopState(next) {
  state.loopState = next;
  els.loopStateBadge.textContent = `STATE: ${next}`;
  els.playBtn.textContent = next === "PLAYING" || next === "POST_ROLL" ? "⏸" : "▶";
  els.waveBars.classList.toggle("playing", next === "PLAYING" || next === "POST_ROLL");
}

function playSuccessChime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.06, now + idx * 0.055);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.055 + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + idx * 0.055);
      osc.stop(now + idx * 0.055 + 0.2);
    });
  } catch (_) {}
}

function speakEnglishSentence(text, onEnd) {
  if (!("speechSynthesis" in window)) {
    setTimeout(() => onEnd && onEnd(), 1600);
    return;
  }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = "en-US";
  utter.rate = Math.min(1.5, Math.max(0.5, state.speed));
  utter.onend = () => onEnd && onEnd();
  utter.onerror = () => onEnd && onEnd();
  window.speechSynthesis.speak(utter);
}

// ============ 加载与渲染会话 ============
function mountSession(session) {
  stopLoopTimers();
  state.media = session.media;
  state.chunks = session.chunks;
  state.stage = session.media.currentStage || 4;
  state.activeIdx = 0;
  if (session.media.lastPlayedChunkId) {
    const found = state.chunks.findIndex((c) => c.id === session.media.lastPlayedChunkId);
    if (found >= 0) state.activeIdx = found;
  }

  els.mediaTitle.textContent = state.media.fileName;
  els.mediaHash.textContent = `HASH: ${state.media.mediaHash.slice(0, 12)}`;
  els.sourceBadge.textContent = session.sourceTag.toUpperCase();
  els.offsetVal.textContent = `${Math.round(state.media.timelineOffsetMs || 0)}ms`;

  syncStageButtons();
  renderSidebar();
  activateChunk(state.activeIdx, true);
}

function syncStageButtons() {
  document.querySelectorAll(".stage-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.stage) === state.stage);
  });
  els.blindCurtain.classList.toggle("hidden", state.stage !== 1);
  els.typingZone.classList.toggle("hidden", state.stage !== 4);
  els.vocabPopover.classList.add("hidden");
  if (state.stage !== 5) els.shadowPrompt.classList.add("hidden");
}

function updateCounts() {
  els.countAll.textContent = state.chunks.length;
  els.countWeak.textContent = state.chunks.filter((c) => c.isFlaggedHard).length;
  const vocabTotal = state.chunks.reduce((acc, c) => acc + (c.vocabulary?.length || 0), 0);
  els.countVocab.textContent = vocabTotal;
}

function renderSidebar() {
  updateCounts();
  els.chunkList.innerHTML = "";

  const filtered = state.chunks.filter((c) => {
    if (state.sidebarFilter === "weak") return c.isFlaggedHard;
    if (state.sidebarFilter === "vocab") return c.vocabulary && c.vocabulary.length > 0;
    return true;
  });

  if (filtered.length === 0) {
    const div = document.createElement("div");
    div.className = "empty-hint";
    div.textContent =
      state.sidebarFilter === "weak"
        ? "暂无薄弱句（Stage 4 退格 ≥ 2 次或点击 🔥 标记薄弱会自动收入集训营）"
        : state.sidebarFilter === "vocab"
        ? "暂无收藏生词（切到 S3 原声查词，点击句子任意单词即可收藏）"
        : "尚未载入字幕数据";
    els.chunkList.appendChild(div);
    return;
  }

  let lastScene = -1;
  for (const chunk of filtered) {
    if (chunk.sceneIndex !== lastScene) {
      lastScene = chunk.sceneIndex;
      const sc = document.createElement("div");
      sc.className = "scene-divider";
      sc.textContent = `Scene ${lastScene}`;
      els.chunkList.appendChild(sc);
    }

    const realIdx = state.chunks.findIndex((x) => x.id === chunk.id);
    const card = document.createElement("div");
    card.className = `chunk-card${realIdx === state.activeIdx ? " active" : ""}`;
    card.onclick = () => activateChunk(realIdx, true);

    const tags = [];
    if (chunk.isMerged) tags.push('<span class="tag-merged">合并块</span>');
    if (chunk.isFlaggedHard) tags.push('<span class="tag-weak">🔥薄弱</span>');
    if (chunk.isMastered) tags.push('<span class="tag-mastered">✓已攻克</span>');

    card.innerHTML = `
      <div class="chunk-card-top">
        <span>#${chunk.chunkIndex} · ${formatSec(chunk.startTimeMs)}s</span>
        <span class="chunk-tags">${tags.join(" ")}</span>
      </div>
      <div class="chunk-en">${escapeHtml(chunk.enText)}</div>
      ${chunk.cnText ? `<div class="chunk-cn">${escapeHtml(chunk.cnText)}</div>` : ""}
    `;
    els.chunkList.appendChild(card);
  }
}

function formatSec(ms) {
  const s = Math.max(0, ms / 1000);
  const mins = Math.floor(s / 60);
  const secs = (s % 60).toFixed(1).padStart(4, "0");
  return `${String(mins).padStart(2, "0")}:${secs}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ============ 核心：精准区间循环状态机（兼容五阶段差异化行为） ============
function stopLoopTimers() {
  if (state.loopTimer) {
    clearInterval(state.loopTimer);
    state.loopTimer = null;
  }
  if (state.pauseTimeout) {
    clearTimeout(state.pauseTimeout);
    state.pauseTimeout = null;
  }
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  els.shadowPrompt.classList.add("hidden");
}

function currentChunk() {
  return state.chunks[state.activeIdx] || null;
}

function activateChunk(index, autoPlay = true) {
  if (!state.chunks.length) return;
  const bounded = Math.max(0, Math.min(index, state.chunks.length - 1));
  stopLoopTimers();

  state.activeIdx = bounded;
  state.currentBackspaces = 0;
  state.stage1WeakRepeatDone = 0;

  const chunk = currentChunk();
  els.typingInput.value = "";
  els.chunkIndicator.textContent = `Scene ${chunk.sceneIndex} · Chunk ${chunk.chunkIndex} / ${state.chunks.length}${chunk.isMerged ? " [智能合并对话块]" : ""}`;
  els.metricPlays.textContent = chunk.playCount;
  els.metricBackspaces.textContent = chunk.backspaceCount;
  els.metricSim.textContent = state.stage === 4 ? "0%" : "100%";
  els.flagHardBtn.classList.toggle("active", !!chunk.isFlaggedHard);

  renderStageSubtitles();
  renderSidebar();

  if (state.stage === 4) {
    setTimeout(() => els.typingInput.focus(), 20);
  }

  if (state.media) {
    state.media.lastPlayedChunkId = chunk.id;
    apiSaveProgress({
      mediaHash: state.media.mediaHash,
      stage: state.stage,
      lastChunkId: chunk.id,
      timelineOffsetMs: state.media.timelineOffsetMs || 0,
    });
  }

  if (autoPlay) {
    playActiveChunkFromStart();
  } else {
    setLoopState("PAUSED");
  }
}

function playActiveChunkFromStart() {
  const chunk = currentChunk();
  if (!chunk) return;
  stopLoopTimers();

  setLoopState("SEEKING");
  chunk.playCount += 1;
  if (chunk.playCount > 3 && !chunk.isFlaggedHard) {
    chunk.isFlaggedHard = true;
    els.flagHardBtn.classList.add("active");
    renderSidebar();
  }
  els.metricPlays.textContent = chunk.playCount;
  apiRecordPractice({ chunkId: chunk.id, addPlay: 1, backspaces: state.currentBackspaces, mastered: false });

  const offset = state.media?.timelineOffsetMs || 0;
  const startMs = Math.max(0, chunk.playStartMs + offset);
  const rawEndMs = Math.max(startMs + 300, chunk.endTimeMs + offset);
  const postRollEndMs = Math.max(rawEndMs, chunk.playEndMs + offset);

  if (state.hasVideoSource) {
    els.video.playbackRate = state.speed;
    els.video.preservesPitch = true;
    els.video.webkitPreservesPitch = true;
    els.video.currentTime = startMs / 1000;
    els.video.play().catch(() => {});
    setLoopState("PLAYING");

    state.loopTimer = setInterval(() => {
      const nowMs = els.video.currentTime * 1000;
      els.timeReadout.textContent = `${formatSec(nowMs)} / ${formatSec(state.media?.durationMs || postRollEndMs)}`;

      if (nowMs >= rawEndMs && nowMs < postRollEndMs && state.loopState === "PLAYING") {
        setLoopState("POST_ROLL");
      }
      if (nowMs >= postRollEndMs) {
        clearInterval(state.loopTimer);
        state.loopTimer = null;
        els.video.pause();
        onChunkPlaybackReachedEnd();
      }
    }, 40);
  } else {
    // 无本地视频源时：驱动内置原声语音合成 + 虚拟时钟演示状态机
    setLoopState("PLAYING");
    els.timeReadout.textContent = `${formatSec(chunk.startTimeMs)} / ${formatSec(state.media?.durationMs || chunk.endTimeMs)}`;
    speakEnglishSentence(chunk.enText, () => {
      setLoopState("POST_ROLL");
      state.pauseTimeout = setTimeout(() => {
        onChunkPlaybackReachedEnd();
      }, 280);
    });
  }
}

function onChunkPlaybackReachedEnd() {
  const chunk = currentChunk();
  if (!chunk) return;
  setLoopState("PAUSED");

  if (state.stage === 4) {
    // Stage 4：播放到达句尾自动暂停，播放器静止，光标强制聚焦在输入框
    els.typingInput.focus();
    return;
  }

  if (state.stage === 1) {
    // Stage 1：遇到薄弱句自动 A-B 循环 2 次后继续下一句
    if (chunk.isFlaggedHard && state.stage1WeakRepeatDone < 1) {
      state.stage1WeakRepeatDone += 1;
      state.pauseTimeout = setTimeout(() => playActiveChunkFromStart(), state.abPauseDurationMs);
    } else {
      state.pauseTimeout = setTimeout(() => advanceNextChunk(), 450);
    }
    return;
  }

  if (state.stage === 5) {
    // Stage 5：每个 Dialogue Chunk 播放完毕停顿 1.5s 供大声影子跟读
    els.shadowPrompt.classList.remove("hidden");
    state.pauseTimeout = setTimeout(() => {
      els.shadowPrompt.classList.add("hidden");
      advanceNextChunk();
    }, state.stage5ShadowPauseMs);
    return;
  }

  // Stage 2 & Stage 3：停顿 abPauseDuration (1.2s) 后顺滑推进或循环
  state.pauseTimeout = setTimeout(() => {
    if (state.stage === 3) {
      // 原声对照查词模式：默认单段循环方便查词精读
      playActiveChunkFromStart();
    } else {
      advanceNextChunk();
    }
  }, state.abPauseDurationMs);
}

function advanceNextChunk() {
  if (state.activeIdx + 1 < state.chunks.length) {
    activateChunk(state.activeIdx + 1, true);
  } else {
    setLoopState("IDLE");
  }
}

// ============ 五阶段差异化字幕渲染 ============
function renderStageSubtitles() {
  const chunk = currentChunk();
  if (!chunk) return;

  els.subtitleDisplay.innerHTML = "";
  els.cnSubDisplay.classList.add("hidden");

  if (state.stage === 1 || state.stage === 5) {
    els.subtitleDisplay.innerHTML =
      state.stage === 1
        ? '<span style="color:var(--text-dim);font-size:15px;">[Stage 1 盲听中：字幕已完全屏蔽]</span>'
        : '<span style="color:var(--text-dim);font-size:15px;">[Stage 5 脱稿验收：无字幕开口影子跟读]</span>';
    return;
  }

  if (state.stage === 2) {
    // Stage 2：仅渲染中文字幕，英文完全屏蔽
    els.subtitleDisplay.innerHTML = `<span style="font-family:var(--sans);font-size:22px;color:#f8fafc;">${escapeHtml(
      chunk.cnText || "（当前片段无对应中文译文）"
    )}</span>`;
    return;
  }

  if (state.stage === 3) {
    // Stage 3：仅渲染英文字幕，每个单词可点击即时查词与收藏
    const parts = chunk.enText.split(/(\s+)/);
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        els.subtitleDisplay.appendChild(document.createTextNode(" "));
        continue;
      }
      const cleanWord = part.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "");
      if (!cleanWord) {
        els.subtitleDisplay.appendChild(document.createTextNode(part));
        continue;
      }
      const span = document.createElement("span");
      span.className = "word-token";
      span.textContent = part;
      span.onclick = () => openWordPopover(cleanWord, chunk);
      els.subtitleDisplay.appendChild(span);
    }
    return;
  }

  // Stage 4：逐字符实时红绿比对 + 灰色占位下划线
  renderStage4TypingDiff(els.typingInput.value);
  if (chunk.cnText) {
    els.cnSubDisplay.textContent = `语义参考：${chunk.cnText}`;
    els.cnSubDisplay.classList.remove("hidden");
  }
}

function renderStage4TypingDiff(rawTyped) {
  const chunk = currentChunk();
  if (!chunk) return;
  els.subtitleDisplay.innerHTML = "";

  const targetTokens = tokenizeComparable(chunk.enText);
  const indexMap = new Map();
  targetTokens.forEach((t, i) => indexMap.set(t.rawIndex, i));

  const typedNorm = normalizeComparable(rawTyped);

  for (let i = 0; i < chunk.enText.length; i++) {
    const ch = chunk.enText[i];
    const span = document.createElement("span");
    if (indexMap.has(i)) {
      const tokIdx = indexMap.get(i);
      const expected = targetTokens[tokIdx].char;
      let cls = "char ";
      if (tokIdx < typedNorm.length) {
        cls += typedNorm[tokIdx] === expected ? "correct" : "wrong";
      } else {
        cls += "pending";
      }
      span.className = cls;
      span.textContent = ch === " " ? "\u00A0" : ch;
    } else {
      span.className = "char skip";
      span.textContent = ch;
    }
    els.subtitleDisplay.appendChild(span);
  }

  const evalRes = evaluateTyping(chunk.enText, rawTyped);
  els.metricSim.textContent = `${Math.round(evalRes.similarity * 100)}%`;
}

// ============ Stage 3 即时查词与生词本收藏 ============
function openWordPopover(word, chunk) {
  const key = word.toLowerCase().replace(/'s$/i, "");
  const entry = MINI_DICT[key] || MINI_DICT[word.toLowerCase()];
  state.selectedWord = {
    word,
    phonetic: entry ? entry.p : "美式原声",
    chunk,
  };
  els.popWord.textContent = word;
  els.popPhonetic.textContent = `/${state.selectedWord.phonetic}/`;
  els.popDefInput.value = entry ? entry.d : "";
  els.vocabPopover.classList.remove("hidden");
  els.popDefInput.focus();
}

els.popSpeakBtn.onclick = () => {
  if (state.selectedWord) speakEnglishSentence(state.selectedWord.word);
};

els.popCloseBtn.onclick = () => {
  els.vocabPopover.classList.add("hidden");
};

els.popSaveBtn.onclick = async () => {
  if (!state.selectedWord) return;
  const { word, phonetic, chunk } = state.selectedWord;
  const definition = els.popDefInput.value.trim() || "重点关注词汇";
  const id = await apiAddVocab({
    chunkId: chunk.id,
    word,
    phonetic,
    definition,
    contextSentence: chunk.enText,
  });
  chunk.vocabulary = chunk.vocabulary || [];
  chunk.vocabulary.push({ id, chunkId: chunk.id, word, phonetic, definition });
  els.vocabPopover.classList.add("hidden");
  renderSidebar();
};

// ============ Stage 4 键盘听写死磕事件 ============
els.typingInput.addEventListener("input", () => {
  if (state.stage !== 4) return;
  renderStage4TypingDiff(els.typingInput.value);
});

els.typingInput.addEventListener("keydown", async (e) => {
  const chunk = currentChunk();
  if (!chunk || state.stage !== 4) return;

  if (e.key === "Backspace") {
    state.currentBackspaces += 1;
    chunk.backspaceCount = Math.max(chunk.backspaceCount, state.currentBackspaces);
    els.metricBackspaces.textContent = chunk.backspaceCount;

    // 规则：单句 Backspace 修正次数 >= 2 次自动打上 WeakPoint 薄弱标记
    if (state.currentBackspaces >= 2 && !chunk.isFlaggedHard) {
      chunk.isFlaggedHard = true;
      els.flagHardBtn.classList.add("active");
      renderSidebar();
      apiRecordPractice({
        chunkId: chunk.id,
        addPlay: 0,
        backspaces: state.currentBackspaces,
        mastered: false,
      });
    }
  } else if (e.key === "Tab") {
    e.preventDefault();
    playActiveChunkFromStart();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (e.shiftKey) {
      advanceNextChunk();
      return;
    }
    const res = evaluateTyping(chunk.enText, els.typingInput.value);
    if (!res.isExactMatch) {
      els.typingInput.classList.remove("shake");
      void els.typingInput.offsetWidth;
      els.typingInput.classList.add("shake");
      return;
    }
    chunk.isMastered = true;
    playSuccessChime();
    await apiRecordPractice({
      chunkId: chunk.id,
      addPlay: 0,
      backspaces: state.currentBackspaces,
      mastered: true,
    });
    advanceNextChunk();
  }
});

// ============ 顶部与控制栏事件绑定 ============
els.stageBar.addEventListener("click", (e) => {
  const btn = e.target.closest(".stage-pill");
  if (!btn) return;
  state.stage = Number(btn.dataset.stage);
  syncStageButtons();
  renderStageSubtitles();
  if (state.media) {
    state.media.currentStage = state.stage;
    apiSaveProgress({
      mediaHash: state.media.mediaHash,
      stage: state.stage,
      lastChunkId: currentChunk()?.id ?? null,
      timelineOffsetMs: state.media.timelineOffsetMs || 0,
    });
  }
  if (state.chunks.length) activateChunk(state.activeIdx, true);
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.sidebarFilter = btn.dataset.filter;
    renderSidebar();
  };
});

els.playBtn.onclick = () => {
  if (!state.chunks.length) return;
  if (state.loopState === "PLAYING" || state.loopState === "POST_ROLL") {
    stopLoopTimers();
    if (state.hasVideoSource) els.video.pause();
    setLoopState("PAUSED");
  } else {
    playActiveChunkFromStart();
  }
};

els.replayBtn.onclick = () => playActiveChunkFromStart();
els.prevBtn.onclick = () => activateChunk(state.activeIdx - 1, true);
els.nextBtn.onclick = () => activateChunk(state.activeIdx + 1, true);

els.speedSelect.onchange = () => {
  state.speed = Number(els.speedSelect.value);
  if (state.hasVideoSource) {
    els.video.playbackRate = state.speed;
    els.video.preservesPitch = true;
  }
};

function adjustOffset(deltaMs) {
  if (!state.media) return;
  state.media.timelineOffsetMs = (state.media.timelineOffsetMs || 0) + deltaMs;
  els.offsetVal.textContent = `${Math.round(state.media.timelineOffsetMs)}ms`;
  apiSaveProgress({
    mediaHash: state.media.mediaHash,
    stage: state.stage,
    lastChunkId: currentChunk()?.id ?? null,
    timelineOffsetMs: state.media.timelineOffsetMs,
  });
}

els.offsetMinus.onclick = () => adjustOffset(-100);
els.offsetPlus.onclick = () => adjustOffset(100);

els.flagHardBtn.onclick = async () => {
  const chunk = currentChunk();
  if (!chunk) return;
  chunk.isFlaggedHard = !chunk.isFlaggedHard;
  els.flagHardBtn.classList.toggle("active", chunk.isFlaggedHard);
  renderSidebar();
  await apiRecordPractice({
    chunkId: chunk.id,
    addPlay: 0,
    backspaces: chunk.backspaceCount,
    mastered: chunk.isMastered,
    forceFlagHard: chunk.isFlaggedHard,
  });
};

// 全局键盘流快捷键
window.addEventListener("keydown", (e) => {
  const inInput = document.activeElement === els.typingInput || document.activeElement === els.popDefInput;
  if ((e.metaKey || e.ctrlKey) && e.key === "ArrowLeft") {
    e.preventDefault();
    activateChunk(state.activeIdx - 1, true);
  } else if ((e.metaKey || e.ctrlKey) && e.key === "ArrowRight") {
    e.preventDefault();
    activateChunk(state.activeIdx + 1, true);
  } else if (e.altKey && e.key.toLowerCase() === "w") {
    e.preventDefault();
    els.flagHardBtn.click();
  } else if (!inInput && /^[1-5]$/.test(e.key)) {
    const btn = document.querySelector(`.stage-pill[data-stage="${e.key}"]`);
    if (btn) btn.click();
  } else if (!inInput && e.key === "Tab") {
    e.preventDefault();
    playActiveChunkFromStart();
  }
});

// ============ 文件拖入与选择器（支持视频 + 字幕 + .100ls.json） ============
async function handleFilesSelected(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  let videoFile = null;
  let subFile = null;
  let pkgFile = null;

  for (const f of files) {
    const lower = f.name.toLowerCase();
    if (lower.endsWith(".100ls.json") || lower.endsWith(".json")) pkgFile = f;
    else if (/\.(srt|ass|ssa|vtt)$/.test(lower)) subFile = f;
    else if (/\.(mp4|mkv|webm|mov|mp3|wav|m4a)$/.test(lower)) videoFile = f;
  }

  if (videoFile) {
    els.video.src = URL.createObjectURL(videoFile);
    state.hasVideoSource = true;
    els.synthBackdrop.classList.add("hidden");
  }

  if (pkgFile) {
    const rawJson = await pkgFile.text();
    try {
      const r = await fetch("/api/import-100ls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageJson: rawJson }),
      });
      if (r.ok) {
        mountSession(await r.json());
        return;
      }
    } catch (_) {}

    const pkg = JSON.parse(rawJson);
    const flat = [];
    let idCounter = 1;
    for (const sc of pkg.scenes || []) {
      for (const ch of sc.chunks || []) {
        flat.push({
          id: idCounter++,
          mediaHash: pkg.meta.media_hash,
          sceneIndex: sc.scene_index,
          chunkIndex: ch.chunk_index,
          startTimeMs: ch.start_ms,
          endTimeMs: ch.end_ms,
          playStartMs: Math.max(0, ch.start_ms - 400),
          playEndMs: ch.end_ms + 600,
          enText: ch.en,
          cnText: ch.cn,
          isMerged: false,
          playCount: 0,
          backspaceCount: ch.backspace_count || 0,
          isMastered: false,
          isFlaggedHard: !!ch.is_flagged_hard,
          vocabulary: ch.vocabulary || [],
        });
      }
    }
    mountSession({
      sourceTag: "import:100ls.json",
      media: {
        mediaHash: pkg.meta.media_hash,
        fileName: pkg.meta.file_name,
        fileSize: rawJson.length,
        durationMs: flat.at(-1)?.endTimeMs || 0,
        timelineOffsetMs: pkg.meta.timeline_offset_ms || 0,
        currentStage: pkg.training_state?.current_stage || 4,
        lastPlayedChunkId: null,
      },
      chunks: flat,
    });
    return;
  }

  if (subFile) {
    const rawSub = await subFile.text();
    const ext = subFile.name.split(".").pop() || "srt";
    const session = await apiLoadSubtitle({
      fileName: videoFile ? videoFile.name : subFile.name,
      subtitleRaw: rawSub,
      extHint: ext,
      fileSize: videoFile ? videoFile.size : subFile.size,
    });
    mountSession(session);
  }
}

els.filePicker.onchange = (e) => handleFilesSelected(e.target.files);

els.dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  els.dropZone.classList.add("dragover");
});
els.dropZone.addEventListener("dragleave", () => els.dropZone.classList.remove("dragover"));
els.dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  els.dropZone.classList.remove("dragover");
  handleFilesSelected(e.dataTransfer.files);
});

els.demoBtn.onclick = async () => {
  state.hasVideoSource = false;
  els.video.removeAttribute("src");
  els.synthBackdrop.classList.remove("hidden");
  const session = await apiLoadSubtitle({
    fileName: "Friends.S01E01.100LS-Demo.mkv",
    subtitleRaw: DEMO_SRT,
    extHint: "srt",
    fileSize: DEMO_SRT.length,
  });
  mountSession(session);
};

// ============ 导出下载 (.100ls.json / Anki CSV / Markdown) ============
function downloadTextFile(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

els.exportJsonBtn.onclick = () => {
  if (!state.media) return;
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}.100ls.json`, build100lsJson(state.media, state.chunks), "application/json;charset=utf-8");
};

els.exportAnkiBtn.onclick = () => {
  if (!state.media) return;
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}_anki.csv`, "\uFEFF" + buildAnkiCsv(state.media, state.chunks, false), "text/csv;charset=utf-8");
};

els.exportMdBtn.onclick = () => {
  if (!state.media) return;
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}_100LS精听笔记.md`, buildMarkdownNotes(state.media, state.chunks), "text/markdown;charset=utf-8");
};
